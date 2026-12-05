import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';

vi.hoisted(() => {
  process.env.DATABASE_PATH = `${process.env.TMPDIR ?? '/tmp'}/sis-entity-names-test/sis.db`;
  process.env.LOG_LEVEL = 'silent';
});

let db: BetterSQLite3Database<typeof schema>;
vi.mock('../db/connection.js', () => ({ getDb: () => db }));

import { BASE_TABLES } from '../db/base-schema.js';
import { applyLegacyDdl } from '../db/legacy-ddl.js';
import { renameEntity } from './entity-names.js';
import { upsertTrack, reassignTrackRefs } from './ingestion/upsert.js';
import { importListenEvents } from './history-import.js';
import { deduplicateTracks } from './ingestion/dedup.js';
import { initReadWorker } from '../db/read-pool.js';
import type { SpotifyTrack } from '../types/spotify.js';

const nameOf = (table: 'tracks' | 'albums', id: string) =>
  db.get(sql`SELECT name, original_name FROM ${sql.raw(table)} WHERE spotify_id = ${id}`) as { name: string; original_name: string | null };

// la forma mínima de un play de spotify que recorre upsertTrack
const spotifyTrack = (over: Partial<SpotifyTrack> & { albumName?: string } = {}): SpotifyTrack => ({
  id: 'real1', name: 'Take My Breath', duration_ms: 220_000, track_number: 1, disc_number: 1,
  explicit: false, popularity: 50, is_local: false,
  artists: [{ id: 'artist1', name: 'The Weeknd' }],
  album: { id: 'album1', name: over.albumName ?? 'Dawn FM', images: [], artists: [{ id: 'artist1', name: 'The Weeknd' }], release_date: '2022-01-07', total_tracks: 16, album_type: 'album' },
  ...over,
} as unknown as SpotifyTrack);

beforeEach(async () => {
  const sqlite = new Database(':memory:');
  sqlite.exec(BASE_TABLES);
  applyLegacyDdl(sqlite);
  db = drizzle(sqlite, { schema });
  // el dedup busca en el pool: en modo directo (.ts) ata la conexión que hay al iniciarlo
  await initReadWorker();
});

describe('renameEntity', () => {
  it('guarda el original y vuelve a él con null o con el mismo nombre', () => {
    upsertTrack(spotifyTrack());
    expect(renameEntity('track', 'real1', 'Breath')).toEqual({ name: 'Breath', originalName: 'Take My Breath' });
    // un segundo rename no pisa el original con el primero
    expect(renameEntity('track', 'real1', 'Breath 2')).toEqual({ name: 'Breath 2', originalName: 'Take My Breath' });
    expect(renameEntity('track', 'real1', 'Take My Breath')).toEqual({ name: 'Take My Breath', originalName: null });
    renameEntity('album', 'album1', 'Dawn');
    expect(renameEntity('album', 'album1', null)).toEqual({ name: 'Dawn FM', originalName: null });
    expect(renameEntity('track', 'missing', 'x')).toBeNull();
  });

  it('sobrevive al upsert de spotify, que sólo mueve el original', () => {
    upsertTrack(spotifyTrack());
    renameEntity('track', 'real1', 'Breath');
    renameEntity('album', 'album1', 'Dawn');
    upsertTrack(spotifyTrack({ name: 'Take My Breath - Single Version', albumName: 'Dawn FM (Alternate)' }));
    expect(nameOf('tracks', 'real1')).toEqual({ name: 'Breath', original_name: 'Take My Breath - Single Version' });
    expect(nameOf('albums', 'album1')).toEqual({ name: 'Dawn', original_name: 'Dawn FM (Alternate)' });
  });

  it('un archivo local renombrado sigue resolviendo a su fila por el nombre de la fuente', () => {
    const local = () => spotifyTrack({
      id: '', name: 'track01', is_local: true, popularity: 0,
      artists: [{ id: '', name: 'Bootleg Band' }] as SpotifyTrack['artists'],
      album: { id: '', name: 'Live 2003', images: [], artists: [], release_date: '', total_tracks: 0, album_type: 'album' } as unknown as SpotifyTrack['album'],
    });
    const first = local();
    upsertTrack(first);
    renameEntity('track', first.id, 'Intro');
    renameEntity('album', first.album.id, 'Live at the Roxy 2003');
    const again = local();
    upsertTrack(again);
    expect(again.id).toBe(first.id);
    expect(again.album.id).toBe(first.album.id);
    expect(nameOf('tracks', first.id).name).toBe('Intro');
    expect(nameOf('albums', first.album.id).name).toBe('Live at the Roxy 2003');
  });

  it('un scrobble con el nombre de la fuente cae en el tema renombrado', () => {
    db.run(sql`INSERT INTO users (id, spotify_id) VALUES (1, 'u1')`);
    const play = (playedAt: string) => ({ playedAt, trackName: 'trk 3', artistName: 'Imported Artist', albumName: 'Leaks' });
    importListenEvents([play('2026-01-01T00:00:00.000Z')], 1, 'listenbrainz');
    const { spotify_id: id } = db.get(sql`SELECT spotify_id FROM tracks`) as { spotify_id: string };
    renameEntity('track', id, 'Real Title');
    importListenEvents([play('2026-01-02T00:00:00.000Z')], 1, 'listenbrainz');
    expect(db.all(sql`SELECT spotify_id FROM tracks`)).toHaveLength(1);
    expect((db.get(sql`SELECT COUNT(*) AS c FROM listening_history WHERE track_id = ${id}`) as { c: number }).c).toBe(2);
  });

  it('el rename del origen se hereda al fundirse en un destino sin rename', () => {
    upsertTrack(spotifyTrack());
    upsertTrack(spotifyTrack({ id: 'real2', name: 'Take My Breath (dup)' }));
    renameEntity('track', 'real2', 'My Name');
    reassignTrackRefs(db, 'real2', 'real1');
    expect(nameOf('tracks', 'real1')).toEqual({ name: 'My Name', original_name: 'Take My Breath' });
  });

  it('renombrar un tema como otro no hace que el dedup los funda', async () => {
    upsertTrack(spotifyTrack());
    upsertTrack(spotifyTrack({ id: 'real2', name: 'Other Song' }));
    renameEntity('track', 'real2', 'Take My Breath');
    await deduplicateTracks();
    expect(db.all(sql`SELECT spotify_id FROM tracks`)).toHaveLength(2);
  });
});
