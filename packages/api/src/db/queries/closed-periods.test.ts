import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import * as schema from '../schema.js';
import { closedPeriodTable, openPeriodStart, type PeriodRow } from './closed-periods.js';

const USER = 1;
const CUTOFF = '2026-12-01T00:00:00.000Z';

let db: BetterSQLite3Database<typeof schema>;
let key = 0;

// filas fijas por ventana; cuenta los escaneos de la base (lo que la memo debe ahorrar)
function scanner(base: PeriodRow[], open: PeriodRow[]) {
  const calls = { base: 0, open: 0 };
  const scan = (_window: unknown, isOpen: boolean) => {
    calls[isOpen ? 'open' : 'base']++;
    return isOpen ? open : base;
  };
  return { calls, scan };
}

const play = (playedAt: string) =>
  db.run(sql`INSERT INTO listening_history (track_id, played_at, user_id) VALUES ('t', ${playedAt}, ${USER})`);

beforeEach(() => {
  db = drizzle(new Database(':memory:'), { schema });
  db.run(sql`CREATE TABLE listening_history (id INTEGER PRIMARY KEY, track_id TEXT, played_at TEXT, user_id INTEGER)`);
  db.run(sql`CREATE TABLE catalog_versions (user_id INTEGER PRIMARY KEY, version INTEGER NOT NULL)`);
  play('2026-11-10T10:00:00Z');
  key++;
});

describe('closedPeriodTable', () => {
  const base = [
    { period: '2026-10', eid: 'b', val: 5 },
    { period: '2026-11', eid: 'a', val: 3 },
    { period: '2026-11', eid: 'b', val: 1 },
  ];
  const open = [
    { period: '2026-12', eid: 'c', val: 9 },
    { period: '2026-12', eid: 'a', val: 2 },
  ];

  it('une la base y el periodo abierto con los ids en orden de primera aparición', () => {
    const t = closedPeriodTable(db, `k${key}`, USER, 0, CUTOFF, scanner(base, open).scan);
    expect(t.periods).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(t.eids).toEqual(['b', 'a', 'c']);
    expect([...t.period]).toEqual([0, 1, 1, 2, 2]);
    expect([...t.eid].map(e => t.eids[e])).toEqual(['b', 'a', 'b', 'c', 'a']);
    expect([...t.val]).toEqual([5, 3, 1, 9, 2]);
    expect(t.indexOf('c')).toBe(2);
    expect(t.indexOf('nope')).toBe(-1);
  });

  it('reusa la base mientras no cambie la huella y escanea siempre el periodo abierto', () => {
    const { calls, scan } = scanner(base, open);
    closedPeriodTable(db, `k${key}`, USER, 0, CUTOFF, scan);
    play('2026-12-03T10:00:00Z');
    closedPeriodTable(db, `k${key}`, USER, 0, CUTOFF, scan);
    expect(calls).toEqual({ base: 1, open: 2 });
  });

  it('reconstruye ante un play atrasado, otra resolución o otro catálogo', () => {
    const { calls, scan } = scanner(base, open);
    const read = (resolution = 0) => closedPeriodTable(db, `k${key}`, USER, resolution, CUTOFF, scan);
    read();
    play('2026-11-20T10:00:00Z');
    read();
    read(1);
    db.run(sql`INSERT INTO catalog_versions (user_id, version) VALUES (0, 42)`);
    read(1);
    db.run(sql`INSERT INTO catalog_versions (user_id, version) VALUES (2, 7)`);
    read(1);
    expect(calls.base).toBe(4);
  });
});

describe('openPeriodStart', () => {
  it('es el inicio del periodo en curso en el calendario del usuario', () => {
    const now = new Date('2026-12-05T12:00:00Z');
    expect(openPeriodStart('month', { weekStart: 'monday', timeZone: 'UTC' }, now)).toBe('2026-12-01T00:00:00.000Z');
    // viernes 2026-12-04, medianoche de Madrid
    expect(openPeriodStart('week', { weekStart: 'friday', timeZone: 'Europe/Madrid' }, now)).toBe('2026-12-03T23:00:00.000Z');
  });
});
