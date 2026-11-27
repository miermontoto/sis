// mes, año o década como clave de texto: 'YYYY-MM', 'YYYY' o 'YYY0s' (la década de
// 2010 es '2010s'). Es el periodo del generador Favourites, que lo lee de dos maneras:
// por lanzamiento (prefijos de albums.release_date, ver releaseBounds) y por escucha
// (días de pared de un rango custom, ver spanDates). Las claves de mes y año son las
// mismas que las de los charts (periods.ts); la década sólo existe aquí.

export type SpanGranularity = 'month' | 'year' | 'decade';

export interface MusicSpan {
  granularity: SpanGranularity;
  /** año del periodo; en una década, su primer año (2010 para los 2010s) */
  year: number;
  /** 1-12 en un mes, null en año y década */
  month: number | null;
}

/** Límites [from, to) comparables en orden de texto con albums.release_date. */
export interface ReleaseBounds {
  from: string;
  to: string;
}

export const DECADE_YEARS = 10;
const MONTHS = 12;
const YEAR_DIGITS = 4;
const DECADE_SUFFIX = 's';
const SPAN_PATTERN = /^(\d{4})(?:-(\d{2})|(s))?$/;

const pad2 = (n: number) => String(n).padStart(2, '0');
const yearText = (y: number) => String(y).padStart(YEAR_DIGITS, '0');

/** Clave → periodo, o null si no es una clave válida (mes fuera de 1-12, década que no
 *  empieza en un año acabado en 0). Entra por query string: no se fía de nada. */
export function parseSpan(key: string | null | undefined): MusicSpan | null {
  const m = key ? SPAN_PATTERN.exec(key) : null;
  if (!m) return null;
  const year = Number(m[1]);
  if (m[3]) return year % DECADE_YEARS === 0 ? { granularity: 'decade', year, month: null } : null;
  if (!m[2]) return { granularity: 'year', year, month: null };
  const month = Number(m[2]);
  return month >= 1 && month <= MONTHS ? { granularity: 'month', year, month } : null;
}

export function spanKey(span: MusicSpan): string {
  if (span.granularity === 'decade') return `${yearText(span.year)}${DECADE_SUFFIX}`;
  if (span.granularity === 'year') return yearText(span.year);
  return `${yearText(span.year)}-${pad2(span.month ?? 1)}`;
}

/** Periodo de la granularidad pedida que contiene a `span` (cambiar de mes a década
 *  conserva la década del mes, y de década a año se queda en su primer año). */
export function spanAs(span: MusicSpan, granularity: SpanGranularity, fallbackMonth = 1): MusicSpan {
  if (granularity === 'decade') return { granularity, year: span.year - (span.year % DECADE_YEARS), month: null };
  if (granularity === 'year') return { granularity, year: span.year, month: null };
  return { granularity, year: span.year, month: span.month ?? fallbackMonth };
}

/** El periodo `delta` pasos antes (negativo) o después, de la misma granularidad. */
export function shiftSpan(span: MusicSpan, delta: number): MusicSpan {
  if (span.granularity === 'decade') return { ...span, year: span.year + delta * DECADE_YEARS };
  if (span.granularity === 'year') return { ...span, year: span.year + delta };
  const index = span.year * MONTHS + (span.month ?? 1) - 1 + delta;
  return { granularity: 'month', year: Math.floor(index / MONTHS), month: (index % MONTHS) + 1 };
}

/** `release_date` puede ser 'YYYY', 'YYYY-MM' o 'YYYY-MM-DD', y en orden de texto
 *  '2019' < '2019-03' < '2019-03-15' < '2019-04': con prefijos como límites, un mes deja
 *  fuera las fechas de sólo año (no se pueden situar en él) y un año o una década cogen
 *  las tres precisiones, sin parsear la columna (la comparación es sargable). */
export function releaseBounds(span: MusicSpan): ReleaseBounds {
  // fuera del mes el límite es el año pelado: la clave de década ('2010s') ordena DESPUÉS
  // de '2010-05-01' ('s' > '-') y dejaría fuera el primer año entero
  const bound = (s: MusicSpan) => (s.granularity === 'month' ? spanKey(s) : yearText(s.year));
  return { from: bound(span), to: bound(shiftSpan(span, 1)) };
}

/** Orden de lectura de periodos de granularidades mezcladas (las listas de un perfil): el
 *  más reciente primero, por su último día, y si acaban el mismo día el más amplio
 *  delante (los 2010s, 2019 y diciembre de 2019 acaban los tres el 31-12-2019). */
export function compareSpansDesc(a: MusicSpan, b: MusicSpan): number {
  const [da, db] = [spanDates(a), spanDates(b)];
  return db.endDate.localeCompare(da.endDate) || da.startDate.localeCompare(db.startDate);
}

/** Primer y último día del periodo (YYYY-MM-DD, inclusivos): el startDate/endDate de un
 *  rango custom de /stats/top-*, que corta en días UTC como el resto de rangos genéricos. */
export function spanDates(span: MusicSpan): { startDate: string; endDate: string } {
  const lastYear = span.granularity === 'decade' ? span.year + DECADE_YEARS - 1 : span.year;
  if (span.granularity !== 'month') {
    return { startDate: `${yearText(span.year)}-01-01`, endDate: `${yearText(lastYear)}-12-31` };
  }
  const month = span.month ?? 1;
  // día 0 del mes siguiente = último día de éste
  const lastDay = new Date(Date.UTC(span.year, month, 0)).getUTCDate();
  return { startDate: `${spanKey(span)}-01`, endDate: `${spanKey(span)}-${pad2(lastDay)}` };
}
