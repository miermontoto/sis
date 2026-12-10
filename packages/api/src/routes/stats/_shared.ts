import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppVariables } from '../../app.js';
import { dbReadCancellable, RequestAbortedError, type QueryName, type QueryArgs, type QueryResult } from '../../db/read-pool.js';
import type { WeekStartOption, EntityType, RankingMetric, PeriodCalendar, ArtistAxis } from '@sis/shared';
import { resolveTimeZone, parseSpan, releaseBounds, parseArtistAxis } from '@sis/shared';
import { getDb } from '../../db/connection.js';
import { storedTimeZone } from '../../services/user-settings.js';
import type { TimeRange } from '../../constants.js';
import { DEFAULT_PAGE_LIMIT, DEFAULT_TIME_RANGE, isTimeRange } from '../../constants.js';
import { getPreviousPeriodRange, parseAsOf, namedRangeWindow } from '../../db/queries/index.js';
import type { Sort } from '../../db/queries/index.js';

export type WeekStart = WeekStartOption;
export type { Sort };

/** Hono factory tipado con AppVariables. Usar en cada sub-router de /stats. */
export const statsRouter = () => new Hono<{ Variables: AppVariables }>();

// 499 (el "client closed request" de nginx): nadie va a leer la respuesta, y como
// HTTPException el onError de la plataforma la devuelve sin registrarla como error
const CLIENT_CLOSED_REQUEST = 499 as ContentfulStatusCode;

/** dbRead atado a ESTE request: si el cliente se va (navegó a otra página) antes de que
 *  la query arranque, se descarta en vez de ocupar un worker (ver dbReadCancellable).
 *  Para las lecturas pesadas que sólo sirven a un request —las secciones de rank y
 *  chart del detalle—, nunca para algo compartido entre varios. */
export function requestRead<K extends QueryName>(c: Context, fn: K, ...args: QueryArgs<K>): Promise<QueryResult<K>> {
  return dbReadCancellable(c.req.raw.signal, fn, ...args).catch((err: unknown) => {
    if (err instanceof RequestAbortedError) throw new HTTPException(CLIENT_CLOSED_REQUEST, { message: err.message });
    throw err;
  });
}

/** Convertir param plural ('tracks') a EntityType singular ('track') */
export function toEntityType(plural: string): EntityType {
  if (plural === 'tracks') return 'track';
  if (plural === 'albums') return 'album';
  return 'artist';
}

export function parseWeekStart(c: any): WeekStart {
  const ws = c.req.query('weekStart');
  return ws === 'sunday' ? 'sunday' : ws === 'friday' ? 'friday' : 'monday';
}

/** Calendario de los periodos del request: corte de semana + zona IANA (`?timeZone=`).
 *  Sin zona en la query (apks publicados) vale la guardada del usuario. */
export function parseCalendar(c: any): PeriodCalendar {
  const timeZone = c.req.query('timeZone');
  return { weekStart: parseWeekStart(c), timeZone: timeZone ? resolveTimeZone(timeZone) : storedTimeZone(getDb(), c.get('userId')) };
}

export function parseSort(c: any): RankingMetric {
  return c.req.query('sort') === 'plays' ? 'plays' : 'time';
}

// records: unicidad de registros. por defecto true (un registro por entidad);
// 'false' permite que la misma entidad aparezca varias veces (peak week / longest run)
export function parseRecordsUnique(c: any): boolean {
  return c.req.query('unique') !== 'false';
}

export function periodMatchesGranularity(period: string, granularity: 'week' | 'month' | 'year'): boolean {
  if (granularity === 'year') return /^\d{4}$/.test(period);
  if (granularity === 'month') return /^\d{4}-\d{2}$/.test(period);
  return /^\d{4}-W\d{2}$/.test(period);
}

// tope de filas por petición de lista. Acotado por los dos lados: un `limit=-1` llegaba
// a sqlite como LIMIT -1 (sin límite) y formateaba la tabla entera; un NaN, igual de crudo
const MAX_PAGE_LIMIT = 200;

export function parseParams(c: any) {
  const requested = parseInt(c.req.query('limit') ?? '', 10);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, MAX_PAGE_LIMIT) : DEFAULT_PAGE_LIMIT;
  const sortRaw = c.req.query('sort');
  const sort = (sortRaw === 'plays' ? 'plays' : sortRaw === 'natural' ? 'natural' : 'time') as Sort;

  // `released` = mes, año o década de lanzamiento (shared/music-spans); una clave que no
  // lo es se ignora, como un `range` desconocido
  const span = parseSpan(c.req.query('released'));
  const released = span ? releaseBounds(span) : null;

  const startDate = c.req.query('startDate');
  const endDate = c.req.query('endDate');

  if (startDate && endDate) {
    const rangeStart = startDate + 'T00:00:00.000Z';
    const rangeEnd = endDate + 'T23:59:59.999Z';
    const customDays = Math.ceil((new Date(endDate).getTime() - new Date(startDate).getTime()) / (1000 * 60 * 60 * 24));
    return { range: 'custom' as const, limit, rangeStart, rangeEnd, sort, customDays, released, asOf: null };
  }

  // sin startDate/endDate, un `range=custom` (o cualquier valor no reconocido)
  // no describe ninguna ventana: se cae al rango por defecto en vez de devolver
  // en la respuesta un `range` que no corresponde a los datos servidos.
  const rangeRaw = c.req.query('range') || DEFAULT_TIME_RANGE;
  const range: TimeRange = isTimeRange(rangeRaw) ? rangeRaw : DEFAULT_TIME_RANGE;
  // "as of": la ventana del rango acaba al final de ese día en vez de ahora (ranking a fecha)
  const asOf = parseAsOf(c.req.query('asOf'));
  const { rangeStart, rangeEnd } = namedRangeWindow(range, asOf);
  return { range, limit, rangeStart, rangeEnd, sort, customDays: undefined as number | undefined, released, asOf };
}

// ArtistAxis de la query (`?primary=1&groups=1`): sólo lo leen top-artists y series-batch
export const parseArtistAxisQuery = (c: Context): ArtistAxis => parseArtistAxis(name => c.req.query(name));

// helper: calcular rank changes entre periodo actual y anterior
export function buildRankChangeMap(prevRows: { entity_id: string }[]) {
  const map = new Map<string, number>();
  prevRows.forEach((r, i) => map.set(r.entity_id, i + 1));
  return map;
}

export function rankChangeFields(prev: ReturnType<typeof getPreviousPeriodRange>, prevRankMap: Map<string, number>, entityId: string, currentRank: number) {
  const previousRank = prevRankMap.get(entityId) ?? null;
  return {
    rankChange: prev === null ? null : previousRank === null ? null : previousRank - currentRank,
    previousRank,
    isNew: prev !== null && previousRank === null,
  };
}
