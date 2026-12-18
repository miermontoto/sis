import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { applyLegacyDdl } from '../db/legacy-ddl.js';
import { LASTFM_SYNC_MAX_PAGES } from '../constants.js';
import { getRecentTracks } from './lastfm-client.js';
import { getLastfmAccount, syncRecentScrobbles } from './lastfm-sync.js';

vi.hoisted(() => {
  process.env.DATABASE_PATH = `${process.env.TMPDIR ?? '/tmp'}/sis-lastfm-sync-test/sis.db`;
  process.env.LOG_LEVEL = 'silent';
});

let db: BetterSQLite3Database<typeof schema>;
vi.mock('../db/connection.js', () => ({ getDb: () => db }));
vi.mock('./token-manager.js', () => ({ getStoredTokens: () => ({}) }));
vi.mock('./lastfm-client.js', () => ({ getRecentTracks: vi.fn() }));

const USER = 1;
const CURSOR = Date.parse('2026-01-01T00:00:00.000Z') / 1000;
const SPACING_S = 3600;
const PAGES = LASTFM_SYNC_MAX_PAGES + 3;

// un scrobble por página, de nuevo a viejo como last.fm
const feed = Array.from({ length: PAGES }, (_, i) => ({
  name: `Song ${i}`, artist: { '#text': 'Artist' }, album: { '#text': 'Album' },
  date: { uts: String(CURSOR + (i + 1) * SPACING_S) },
})).reverse();

const plays = () => (db.get(sql`SELECT count(*) AS n FROM listening_history WHERE source = 'lastfm'`) as { n: number }).n;

beforeEach(() => {
  const sqlite = new Database(':memory:');
  applyLegacyDdl(sqlite);
  db = drizzle(sqlite, { schema });
  db.run(sql`INSERT INTO users (id, spotify_id) VALUES (${USER}, 'listener')`);
  db.run(sql`INSERT INTO lastfm_accounts (user_id, username, last_scrobble_uts) VALUES (${USER}, 'listener', ${CURSOR})`);
  vi.mocked(getRecentTracks).mockReset().mockImplementation(async (_user, { from = 0, page = 1 } = {}) => {
    const pending = feed.filter(t => Number(t.date.uts) > from);
    return { tracks: pending.slice(page - 1, page), page, totalPages: pending.length, total: pending.length };
  });
});

describe('syncRecentScrobbles', () => {
  it('un hueco mayor que el tope de páginas entra entero en varios ticks', async () => {
    expect(await syncRecentScrobbles(USER)).toBe(LASTFM_SYNC_MAX_PAGES);
    expect(getLastfmAccount(USER)?.lastScrobbleUts).toBe(CURSOR + LASTFM_SYNC_MAX_PAGES * SPACING_S);
    expect(await syncRecentScrobbles(USER)).toBe(PAGES - LASTFM_SYNC_MAX_PAGES);
    expect(plays()).toBe(PAGES);
  });

  it('un fallo a mitad guarda el error sin mover el cursor, y el siguiente sync bueno lo limpia', async () => {
    const error = 'last.fm user.getRecentTracks error 33: Pro Required';
    vi.mocked(getRecentTracks).mockImplementationOnce(async () => ({ tracks: [], page: 1, totalPages: PAGES, total: PAGES }));
    vi.mocked(getRecentTracks).mockRejectedValueOnce(new Error(error));
    await expect(syncRecentScrobbles(USER)).rejects.toThrow(error);
    expect(getLastfmAccount(USER)).toMatchObject({ lastScrobbleUts: CURSOR, lastSyncError: error, lastSyncAt: null });
    expect(plays()).toBe(0);

    await syncRecentScrobbles(USER);
    expect(getLastfmAccount(USER)).toMatchObject({ lastSyncError: null, lastSyncAt: expect.any(String) });
  });
});
