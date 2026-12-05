import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';

vi.hoisted(() => {
  process.env.LOG_LEVEL = 'silent';
});

let db: BetterSQLite3Database<typeof schema>;
// cada lectura de getRecords es un horneado: contarlas dice si se esperó o se rehorneó
const reads = vi.hoisted(() => ({ count: 0 }));
const recordsOf = (type: string) => {
  reads.count++;
  const plural = `${type}s`;
  return { [plural]: { peakWeekPlays: [{ entityId: `${type}1`, value: 5, week: '2026-W01' }] } };
};

vi.mock('../db/connection.js', () => ({ getDb: () => db }));
vi.mock('../db/read-pool.js', () => ({
  dbRead: async (_fn: string, ...args: unknown[]) => recordsOf(args[3] as string),
  dbReadBackground: async (_tag: string, _fn: string, ...args: unknown[]) => recordsOf(args[3] as string),
  promoteBackground: () => {},
}));
vi.mock('./user-manager.js', () => ({ getAllActiveUsersWithTokens: () => [] }));
vi.mock('./notification-events.js', () => ({ emitRecordEvents: () => {} }));
vi.mock('./push-dispatch.js', () => ({ hasDeliverableChannel: () => false }));

import { BASE_TABLES } from '../db/base-schema.js';
import { applyLegacyDdl } from '../db/legacy-ddl.js';

const USER = 1;
const SPOTIFY_ID = 'sp1';

// un proceso nuevo: la cache en memoria vacía y la base de datos la misma
const freshProcess = async () => {
  vi.resetModules();
  return import('./records-cache.js');
};

const calendarOf = (rc: typeof import('./records-cache.js')) => {
  const { weekStart, timeZone, sort, unique } = rc.getUserSettingsForUser(db, SPOTIFY_ID);
  return { calendar: { weekStart, timeZone }, sort, unique };
};

beforeEach(() => {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = OFF');
  sqlite.exec(BASE_TABLES);
  applyLegacyDdl(sqlite);
  db = drizzle(sqlite, { schema });
  db.run(sql`INSERT INTO users (id, spotify_id) VALUES (${USER}, ${SPOTIFY_ID})`);
  db.run(sql`INSERT INTO listening_history (track_id, played_at, user_id) VALUES ('t', '2026-12-01T10:00:00Z', ${USER})`);
  reads.count = 0;
});

describe('records persistidos', () => {
  it('un proceso nuevo sirve el último horneado sin esperar a otro', async () => {
    await (await freshProcess()).computeAndCacheForUserAsync(USER, SPOTIFY_ID);
    expect(reads.count).toBe(3);

    const rc = await freshProcess();
    const accolades = await rc.getEntityAccolades('track', 'track1', USER, SPOTIFY_ID);
    expect(accolades.accolades).toHaveLength(1);
    expect(accolades.stale).toBeUndefined();
    // sin plays nuevos, el arranque diferido tampoco rehornea
    await rc.computeAndCacheForUserAsync(USER, SPOTIFY_ID);
    expect(reads.count).toBe(3);
  });

  it('una invalidación sirve lo anterior como provisional y rehornea', async () => {
    const rc = await freshProcess();
    await rc.computeAndCacheForUserAsync(USER, SPOTIFY_ID);
    rc.invalidateRecordsCacheForUser(USER);

    const { calendar, sort, unique } = calendarOf(rc);
    expect(rc.getCachedRecords(USER, calendar, sort, 10, 'track', unique)?.stale).toBe(true);
    const accolades = await rc.getEntityAccolades('track', 'track1', USER, SPOTIFY_ID);
    expect(accolades).toMatchObject({ stale: true, accolades: [{ rank: 1 }] });

    // el rehorneado que lanzó la lectura (deduplicado: esta llamada lo espera)
    await rc.computeAndCacheForUserAsync(USER, SPOTIFY_ID);
    expect(reads.count).toBe(6);
    expect(rc.getCachedRecords(USER, calendar, sort, 10, 'track', unique)?.stale).toBeUndefined();
  });

  it('la invalidación sobrevive a un reinicio antes del rehorneado', async () => {
    const before = await freshProcess();
    await before.computeAndCacheForUserAsync(USER, SPOTIFY_ID);
    before.invalidateRecordsCacheForUser(USER);

    const rc = await freshProcess();
    const { calendar, sort, unique } = calendarOf(rc);
    expect(rc.getCachedRecords(USER, calendar, sort, 10, undefined, unique)?.stale).toBe(true);
  });

  it('lo horneado por otra versión del código es provisional', async () => {
    await (await freshProcess()).computeAndCacheForUserAsync(USER, SPOTIFY_ID);
    db.run(sql`UPDATE records_cache SET version = 'old'`);

    const rc = await freshProcess();
    expect((await rc.getEntityAccolades('track', 'track1', USER, SPOTIFY_ID)).stale).toBe(true);
  });

  it('sin ningún horneado previo, la lectura espera al primero', async () => {
    const rc = await freshProcess();
    const accolades = await rc.getEntityAccolades('album', 'album1', USER, SPOTIFY_ID);
    expect(reads.count).toBe(3);
    expect(accolades).toMatchObject({ accolades: [{ rank: 1 }] });
    expect(accolades.stale).toBeUndefined();
  });
});
