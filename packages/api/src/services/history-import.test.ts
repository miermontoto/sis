import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { applyLegacyDdl } from '../db/legacy-ddl.js';
import { planCrossTrackDuplicates, planDuplicatePlays } from '../db/queries/sweeps.js';
import { importHistory } from './history-import.js';
import { insertPlay } from './ingestion/upsert.js';
import { addCompletedPlay } from './play-measure.js';
import type { SpotifyPlayHistoryItem } from '../types/spotify.js';

vi.hoisted(() => {
  process.env.DATABASE_PATH = `${process.env.TMPDIR ?? '/tmp'}/sis-history-import-test/sis.db`;
  process.env.LOG_LEVEL = 'silent';
});

let db: BetterSQLite3Database<typeof schema>;
vi.mock('../db/connection.js', () => ({ getDb: () => db }));

const USER = 1;
const PLAYED_AT = '2026-01-01T12:00:00.000Z';
// por encima de INDEX_BUILD_THRESHOLD el dedup va por el índice en memoria
const MASSIVE = 250;
const DAY_S = 86_400;

const scrobble = (name: string, artist: string, uts: number) =>
  ({ name, artist: { '#text': artist }, album: { '#text': '' }, date: { uts: String(uts) } });

beforeEach(() => {
  const sqlite = new Database(':memory:');
  applyLegacyDdl(sqlite);
  db = drizzle(sqlite, { schema });
  db.run(sql`INSERT INTO users (id, spotify_id) VALUES (${USER}, 'listener')`);
  db.run(sql`INSERT INTO artists (spotify_id, name, updated_at) VALUES ('artist1', 'ÁLVARO DÍAZ', ${PLAYED_AT})`);
  db.run(sql`INSERT INTO tracks (spotify_id, name, duration_ms, updated_at) VALUES ('track1', 'CUIDAO POR AHÍ', 180000, ${PLAYED_AT})`);
  db.run(sql`INSERT INTO track_artists (track_id, artist_id, position) VALUES ('track1', 'artist1', 0)`);
  db.run(sql`INSERT INTO listening_history (track_id, played_at, user_id, source) VALUES ('track1', ${PLAYED_AT}, ${USER}, 'spotify')`);
});

describe('importHistory con mayúsculas acentuadas', () => {
  it('un import masivo reconoce el play y el artista que ya estaban', () => {
    const uts = Date.parse(PLAYED_AT) / 1000;
    const filler = Array.from({ length: MASSIVE }, (_, i) => scrobble(`Song ${i}`, 'Artist', uts - (i + 2) * DAY_S));
    const result = importHistory([
      scrobble('CUIDAO POR AHÍ', 'ÁLVARO DÍAZ', uts - 180),
      scrobble('CUIDAO POR AHÍ', 'ÁLVARO DÍAZ', uts - DAY_S),
      ...filler,
    ], USER, 'lastfm');

    expect(result).toMatchObject({ duplicates: 1, imported: MASSIVE + 1 });
    expect(db.all(sql`SELECT DISTINCT track_id FROM listening_history WHERE track_id NOT IN (SELECT track_id FROM track_artists WHERE artist_id != 'artist1')`)).toEqual([{ track_id: 'track1' }]);
    expect(db.all(sql`SELECT spotify_id FROM artists WHERE name LIKE '%LVARO%'`)).toEqual([{ spotify_id: 'artist1' }]);
  });
});

describe('importHistory con scrobbles pegados a otro play', () => {
  it('el que arranca en el segundo en que acaba el anterior entra, y repetir el import no lo duplica', () => {
    const uts = Date.parse(PLAYED_AT) / 1000;
    const feed = [scrobble('After', 'Artist', uts + 180), scrobble('Next Song', 'Artist', uts), scrobble('CUIDAO POR AHÍ', 'ÁLVARO DÍAZ', uts - 180)];
    expect(importHistory(feed, USER, 'lastfm')).toMatchObject({ imported: 2, duplicates: 1 });
    expect(db.all(sql`SELECT played_at FROM listening_history ORDER BY played_at`))
      .toEqual([{ played_at: PLAYED_AT }, { played_at: '2026-01-01T12:00:00.001Z' }, { played_at: '2026-01-01T12:03:00.000Z' }]);
    expect(importHistory(feed, USER, 'lastfm')).toMatchObject({ imported: 0, duplicates: 3 });
  });
});

describe('un tema en bucle', () => {
  const uts = Date.parse(PLAYED_AT) / 1000;
  const loop = scrobble('CUIDAO POR AHÍ', 'ÁLVARO DÍAZ', uts);
  const times = () => (db.all(sql`SELECT played_at AS at, source FROM listening_history ORDER BY played_at`) as { at: string; source: string }[]);

  it('la repetición entra y el barrido nocturno no la toma por duplicada', () => {
    expect(importHistory([loop, scrobble('After', 'Artist', uts + 180)], USER, 'lastfm').imported).toBe(2);
    expect(planDuplicatePlays(db)).toEqual([]);
  });

  it('dos marcas de fin pegadas siguen siendo un duplicado', () => {
    db.run(sql`INSERT INTO listening_history (track_id, played_at, user_id, source) VALUES ('track1', '2026-01-01T12:00:10.000Z', ${USER}, 'spotify')`);
    expect(planDuplicatePlays(db)).toHaveLength(1);
  });

  it('el play de spotify que llega después del scrobble de la repetición no se pierde', () => {
    db.run(sql`DELETE FROM listening_history`);
    importHistory([loop], USER, 'lastfm');
    const item = {
      played_at: '2026-01-01T12:00:01.500Z', context: null,
      track: { id: 'track1', name: 'CUIDAO POR AHÍ', duration_ms: 180_000, artists: [{ id: 'artist1', name: 'ÁLVARO DÍAZ' }], album: { id: 'album1', name: 'Album', images: [], artists: [] } },
    } as unknown as SpotifyPlayHistoryItem;
    expect(insertPlay(item, USER)).toBe(true);
    expect(times().map(t => t.source)).toEqual(['lastfm', 'spotify']);
    // la marca del scrobble es el arranque de otra vuelta: no recorta ésta
    expect(db.get(sql`SELECT duration_played_ms AS ms FROM listening_history WHERE source = 'spotify'`)).toEqual({ ms: null });
  });
});

describe('un play a medias que sólo trae last.fm', () => {
  it('cuenta lo que midió el poller, y el siguiente del mismo tema no hereda esa medición', () => {
    const start = Date.now() - 30 * 60_000, uts = Math.floor(start / 1000);
    addCompletedPlay(USER, {
      trackId: 'track1', durationMs: 180_000, lastProgressMs: 60_000, lastSeenAt: start + 60_000, isPlaying: true,
      progressMs: 110_000, endedAt: start + 110_000, replayCandidate: false,
    });
    importHistory([scrobble('CUIDAO POR AHÍ', 'ÁLVARO DÍAZ', uts), scrobble('CUIDAO POR AHÍ', 'ÁLVARO DÍAZ', uts + 600)], USER, 'lastfm');
    expect(db.all(sql`SELECT duration_played_ms AS ms FROM listening_history WHERE source = 'lastfm' ORDER BY played_at`))
      .toEqual([{ ms: 110_000 }, { ms: null }]);
  });
});

describe('otra versión del mismo tema (cleanCrossTrackDuplicates)', () => {
  const play = (track: string, at: string, source: string, ms: number | null) =>
    db.run(sql`INSERT INTO listening_history (track_id, played_at, user_id, source, duration_played_ms) VALUES (${track}, ${at}, ${USER}, ${source}, ${ms})`);

  beforeEach(() => {
    db.run(sql`DELETE FROM listening_history`);
    db.run(sql`INSERT INTO tracks (spotify_id, name, duration_ms, updated_at) VALUES ('import:og', 'CUIDAO POR AHÍ (OG)', 180000, ${PLAYED_AT})`);
    db.run(sql`INSERT INTO track_artists (track_id, artist_id, position) VALUES ('import:og', 'artist1', 0)`);
    play('track1', PLAYED_AT, 'spotify', 180_000);
  });

  it('la que arranca al acabar la otra es una escucha más', () => {
    play('import:og', '2026-01-01T12:00:01.000Z', 'lastfm', null);
    expect(planCrossTrackDuplicates(db)).toEqual([]);
  });

  it('la que arranca a la vez que la otra es la misma', () => {
    play('import:og', '2026-01-01T11:57:00.000Z', 'lastfm', null);
    expect(planCrossTrackDuplicates(db)).toHaveLength(1);
  });
});
