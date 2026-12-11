import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import * as schema from '../schema.js';
import { BASE_TABLES } from '../base-schema.js';
import { applyLegacyDdl } from '../legacy-ddl.js';
import { getMergeSuggestions } from './merge.js';

const USER = 1;
const NOW = '2026-12-11T00:00:00.000Z';

// la forma de GTA VI: el disco acreditado sólo al estudio, sus temas a los intérpretes, y
// los singles a "intérprete, estudio" (el estudio nunca lidera un tema)
const STUDIO = 'studio';
const SINGER = 'singer';
const ALBUM = 'deluxe';
const STANDARD = 'standard';
const SINGLE = 'single';

let db: BetterSQLite3Database<typeof schema>;
// played_at es único por usuario: cada play su instante
let playSeq = 0;

const artist = (id: string) => db.run(sql`INSERT INTO artists (spotify_id, name, updated_at) VALUES (${id}, ${id}, ${NOW})`);
const album = (id: string, artistIds: string[], type: string) =>
  db.run(sql`INSERT INTO albums (spotify_id, name, album_type, artist_ids, updated_at) VALUES (${id}, ${id}, ${type}, ${JSON.stringify(artistIds)}, ${NOW})`);
const track = (id: string, albumId: string, artistIds: string[], plays: number) => {
  db.run(sql`INSERT INTO tracks (spotify_id, name, album_id, duration_ms, updated_at) VALUES (${id}, ${id}, ${albumId}, 180000, ${NOW})`);
  artistIds.forEach((a, position) => db.run(sql`INSERT INTO track_artists (track_id, artist_id, position) VALUES (${id}, ${a}, ${position})`));
  Array.from({ length: plays }, () =>
    db.run(sql`INSERT INTO listening_history (track_id, played_at, user_id) VALUES (${id}, ${new Date(Date.UTC(2026, 11, 1) + ++playSeq * 60_000).toISOString()}, ${USER})`));
};
const ids = (parent: string | null, target: string | null) =>
  getMergeSuggestions(db, 'album', USER, parent, target).map(r => r.id).sort();

beforeEach(() => {
  const sqlite = new Database(':memory:');
  sqlite.exec(BASE_TABLES);
  applyLegacyDdl(sqlite);
  db = drizzle(sqlite, { schema });
  db.run(sql`INSERT INTO users (id, spotify_id) VALUES (${USER}, 'u1')`);
  [STUDIO, SINGER].forEach(artist);
  album(ALBUM, [STUDIO], 'album');
  album(STANDARD, [STUDIO], 'album');
  album(SINGLE, [SINGER, STUDIO], 'single');
  track('album-x', ALBUM, [SINGER], 1);
  track('standard-x', STANDARD, [SINGER], 1);
  track('single-x', SINGLE, [SINGER, STUDIO], 2);
});

describe('getMergeSuggestions (album)', () => {
  it('desde el álbum, entran los singles y ediciones que lo acreditan en cualquier posición', () => {
    expect(ids(STUDIO, ALBUM)).toEqual([ALBUM, SINGLE, STANDARD].sort());
  });

  it('desde el single, entra el álbum por el intérprete que lidera su tema', () => {
    expect(ids(SINGER, SINGLE)).toEqual([ALBUM, SINGLE, STANDARD].sort());
  });

  it('un álbum que ya es source de un merge del usuario no es candidato', () => {
    db.run(sql`INSERT INTO merge_rules (entity_type, source_id, target_id, created_at, user_id) VALUES ('album', ${SINGLE}, ${ALBUM}, ${NOW}, ${USER})`);
    expect(ids(STUDIO, ALBUM)).toEqual([ALBUM, STANDARD].sort());
  });
});
