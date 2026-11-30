import { describe, it, expect, vi, afterEach } from 'vitest';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { parseAsOf, namedRangeWindow, getLookbackPreviousPeriodRange, rangeWhere } from './helpers.js';

const NOW = new Date('2026-11-30T12:00:00.000Z');
const dialect = new SQLiteSyncDialect();
const render = (chunk: ReturnType<typeof rangeWhere>) => dialect.sqlToQuery(chunk);

afterEach(() => vi.useRealTimers());

describe('parseAsOf', () => {
  it('ancla al final (UTC) de un día pasado', () => {
    vi.useFakeTimers({ now: NOW });
    expect(parseAsOf('2023-03-01')?.toISOString()).toBe('2023-03-01T23:59:59.999Z');
  });

  it('hoy, el futuro o una clave inválida no anclan', () => {
    vi.useFakeTimers({ now: NOW });
    for (const raw of ['2026-11-30', '2027-01-01', '2023-02-30', '2023-3-1', '', undefined, 20230301]) {
      expect(parseAsOf(raw)).toBeNull();
    }
  });
});

describe('namedRangeWindow', () => {
  const anchor = new Date('2023-03-01T23:59:59.999Z');

  it('all anclado = sin inicio y con fin', () => {
    expect(namedRangeWindow('all', anchor)).toEqual({ rangeStart: null, rangeEnd: '2023-03-01T23:59:59.999Z' });
  });

  it('YTD anclado empieza el 1 de enero del año del ancla', () => {
    expect(namedRangeWindow('thisYear', anchor).rangeStart).toBe('2023-01-01T00:00:00.000Z');
  });

  it('30D anclado acaba en el ancla y empieza 30 días antes', () => {
    const { rangeStart, rangeEnd } = namedRangeWindow('month', anchor);
    expect(rangeEnd).toBe(anchor.toISOString());
    expect(new Date(rangeStart!).toISOString().slice(0, 10)).toBe('2023-01-30');
  });

  it('sin ancla, la ventana llega hasta ahora', () => {
    expect(namedRangeWindow('all', null)).toEqual({ rangeStart: null, rangeEnd: null });
  });
});

describe('getLookbackPreviousPeriodRange anclado', () => {
  it('mide el delta contra N días antes del ancla, no de hoy', () => {
    const anchor = new Date('2023-03-01T23:59:59.999Z');
    expect(getLookbackPreviousPeriodRange('all', 7, anchor)).toEqual({
      prevStart: '1970-01-01T00:00:00.000Z',
      prevEnd: '2023-02-22T23:59:59.999Z',
    });
  });
});

describe('rangeWhere', () => {
  it('un fin sin inicio filtra por el fin (antes se tiraba)', () => {
    const q = render(rangeWhere(null, '2023-03-01T23:59:59.999Z'));
    expect(q.sql).toBe('AND lh.played_at <= ?');
    expect(q.params).toEqual(['2023-03-01T23:59:59.999Z']);
  });

  it('sin límites no filtra', () => {
    expect(render(rangeWhere(null, null)).sql).toBe('');
  });
});
