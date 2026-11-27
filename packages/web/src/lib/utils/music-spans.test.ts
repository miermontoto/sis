import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { parseSpan, spanKey, spanAs, shiftSpan, releaseBounds, spanDates, compareSpansDesc } from '@sis/shared';
import type { MusicSpan } from '@sis/shared';

// la verdad es la comparación de texto de sqlite, la misma que hace el filtro `released`
// de /stats/top-* contra albums.release_date
const db = new DatabaseSync(':memory:');
const inBounds = db.prepare('SELECT (? >= ? AND ? < ?) AS ok');
const released = (date: string, span: MusicSpan) => {
  const { from, to } = releaseBounds(span);
  return inBounds.get(date, from, date, to)!.ok === 1;
};

const month = (year: number, m: number): MusicSpan => ({ granularity: 'month', year, month: m });
const year = (y: number): MusicSpan => ({ granularity: 'year', year: y, month: null });
const decade = (y: number): MusicSpan => ({ granularity: 'decade', year: y, month: null });

describe('parseSpan / spanKey', () => {
  it('ida y vuelta de las tres granularidades', () => {
    for (const key of ['2019-03', '2019-12', '2019', '2010s', '1990s']) {
      expect(spanKey(parseSpan(key)!)).toBe(key);
    }
  });

  it('rechaza claves mal formadas', () => {
    for (const key of ['2019-13', '2019-00', '2015s', '19', '2019-3', '2019-W10', '', null, undefined]) {
      expect(parseSpan(key)).toBeNull();
    }
  });
});

describe('releaseBounds', () => {
  it('un mes coge día y mes, pero no las fechas de sólo año', () => {
    const march = month(2019, 3);
    expect(released('2019-03-01', march)).toBe(true);
    expect(released('2019-03-31', march)).toBe(true);
    expect(released('2019-03', march)).toBe(true);
    expect(released('2019', march)).toBe(false);
    expect(released('2019-02-28', march)).toBe(false);
    expect(released('2019-04-01', march)).toBe(false);
  });

  it('diciembre acaba en enero del año siguiente', () => {
    expect(released('2019-12-31', month(2019, 12))).toBe(true);
    expect(released('2020-01-01', month(2019, 12))).toBe(false);
  });

  it('un año coge sus tres precisiones', () => {
    for (const d of ['2019', '2019-01', '2019-12-31']) expect(released(d, year(2019))).toBe(true);
    for (const d of ['2018-12-31', '2020', '2020-01-01']) expect(released(d, year(2019))).toBe(false);
  });

  it('una década incluye su primer año entero y deja fuera el siguiente', () => {
    for (const d of ['2010', '2010-01-01', '2015-06', '2019-12-31']) expect(released(d, decade(2010))).toBe(true);
    for (const d of ['2009-12-31', '2020', '2020-01-01']) expect(released(d, decade(2010))).toBe(false);
  });
});

describe('spanDates', () => {
  it('último día real de cada mes, bisiestos incluidos', () => {
    expect(spanDates(month(2024, 2))).toEqual({ startDate: '2024-02-01', endDate: '2024-02-29' });
    expect(spanDates(month(2023, 2))).toEqual({ startDate: '2023-02-01', endDate: '2023-02-28' });
    expect(spanDates(month(2019, 12))).toEqual({ startDate: '2019-12-01', endDate: '2019-12-31' });
  });

  it('año y década de punta a punta', () => {
    expect(spanDates(year(2019))).toEqual({ startDate: '2019-01-01', endDate: '2019-12-31' });
    expect(spanDates(decade(2010))).toEqual({ startDate: '2010-01-01', endDate: '2019-12-31' });
  });
});

describe('shiftSpan / spanAs', () => {
  it('los meses cruzan el año en los dos sentidos', () => {
    expect(spanKey(shiftSpan(month(2019, 12), 1))).toBe('2020-01');
    expect(spanKey(shiftSpan(month(2019, 1), -1))).toBe('2018-12');
    expect(spanKey(shiftSpan(month(2019, 3), -15))).toBe('2017-12');
  });

  it('años y décadas avanzan de uno en uno', () => {
    expect(spanKey(shiftSpan(year(2019), -1))).toBe('2018');
    expect(spanKey(shiftSpan(decade(2010), 1))).toBe('2020s');
  });

  it('cambiar de granularidad conserva el periodo que lo contiene', () => {
    expect(spanKey(spanAs(month(2017, 5), 'decade'))).toBe('2010s');
    expect(spanKey(spanAs(month(2017, 5), 'year'))).toBe('2017');
    expect(spanKey(spanAs(year(2017), 'month', 8))).toBe('2017-08');
    expect(spanKey(spanAs(decade(2010), 'year'))).toBe('2010');
  });
});

describe('compareSpansDesc', () => {
  it('el periodo más reciente primero y, si acaban el mismo día, el más amplio delante', () => {
    const keys = ['2019-03', '2010s', '2024-03', '2019', '2019-12', '1990s', '2024'];
    const sorted = keys.map((k) => parseSpan(k)!).sort(compareSpansDesc).map(spanKey);
    expect(sorted).toEqual(['2024', '2024-03', '2010s', '2019', '2019-12', '2019-03', '1990s']);
  });
});
