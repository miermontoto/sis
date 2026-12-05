import { sql } from 'drizzle-orm';
import type { Db, EntityType, Sort } from './helpers.js';
import type { PeriodCalendar, RankingHistoryPoint, RankingHistoryPointWithCrossovers, Rankings, RankingsWithHistory, RecentRankChange, RecentRankChangeItem } from '@sis/shared';
import { UTC_TIME_ZONE } from '@sis/shared';
import { getRangeStart, entityGroupCol, userFilter, resolvedPlayJoins, albumNullFilter, hiddenFilter, playDuration, artistPerTrackScores, type SqlChunk } from './helpers.js';
import { fetchEntityMetadata } from './charts.js';
import { closedPeriodTable, openPeriodStart, type PeriodTable } from './closed-periods.js';

/** Rankings: posición de una entidad en 4 rangos fijos (week, month, thisYear, all), con
 *  el criterio de RANK (entidades con más valor + 1, null sin valor). YTD y All salen de
 *  las filas mensuales (memoizadas, ver closed-periods.ts); 7D y 30D, de los últimos 30
 *  días. `resolution` = resolutionVersion del usuario (services/projection-cache.ts). */
export function computeRankings(db: Db, entityType: EntityType, entityId: string, sort: Sort, userId: number, resolution = 0): Rankings {
  return rankingsOf(db, entityType, entityId, sort, userId, monthlyTable(db, entityType, sort, userId, resolution));
}

/** Ranking all-time de un lote de tracks/albums: mismo criterio de empates que
 *  computeRankings (RANK comparte posición) pero solo rango 'all'. Agrupa por el mismo
 *  resolvedEntityId que las queries de listado, así que las keys coinciden con los ids
 *  canónicos que ya tiene el frontend. Entidades sin plays o más allá del top-200
 *  (DEFAULT_RANK_LIMITS.all) no aparecen en el resultado. */
export function computeRankingsBatch(db: Db, entityType: 'track' | 'album', entityIds: string[], sort: Sort, userId: number, resolution = 0): Record<string, number> {
  if (entityIds.length === 0) return {};
  const table = monthlyTable(db, entityType, sort, userId, resolution);
  const { all } = entityTotals(table);
  const ascending = Float64Array.from(all).sort();
  // cuántos valen más que `v`: búsqueda binaria del primero mayor
  const higherThan = (v: number) => {
    let lo = 0;
    let hi = ascending.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ascending[mid] <= v) lo = mid + 1;
      else hi = mid;
    }
    return ascending.length - lo;
  };
  return Object.fromEntries(entityIds.flatMap(id => {
    const e = table.indexOf(id);
    const rank = e < 0 ? Infinity : higherThan(all[e]) + 1;
    return rank <= DEFAULT_RANK_LIMITS.all ? [[id, rank]] : [];
  }));
}

export interface ProjectionTarget {
  entityId: string;
  extraPlays: number;
  extraMs: number;
}

const DEFAULT_RANK_LIMITS: Record<string, number> = { thisYear: 50, all: 200 };

export interface ScoreRow { eid: string; val_all: number; val_year: number; pre_all: number; pre_year: number }

/** Ventana opcional de plays: `since` incluido, `before` excluido. */
interface PlayBounds { since?: string; before?: string }

/** Scan único de scores por entidad (YTD + All): val_* = score actual, pre_* = score
 *  antes de `cutoff` (o el total si cutoff es null). Base compartida entre proyecciones
 *  de sesión (cutoff = inicio de sesión) y cambios recientes (cutoff = hace N días).
 *  `bounds` restringe los plays escaneados (va por idx (user_id, played_at)). */
function scanPrePostScores(db: Db, entityType: EntityType, sort: Sort, userId: number, cutoff: string | null, bounds: PlayBounds = {}): ScoreRow[] {
  const uf = userFilter(userId);
  const yearStart = getRangeStart('thisYear')!;
  const playWindow = sql`${bounds.since ? sql`AND lh.played_at >= ${bounds.since}` : sql``} ${bounds.before ? sql`AND lh.played_at < ${bounds.before}` : sql``}`;

  if (entityType === 'artist') {
    const valExpr = sort === 'plays' ? sql`1` : playDuration();
    const inYear = sql`CASE WHEN lh.played_at >= ${yearStart} THEN ${valExpr} ELSE 0 END`;
    return db.all(artistPerTrackScores(userId, {
      val_all: valExpr,
      val_year: inYear,
      pre_all: cutoff ? sql`CASE WHEN lh.played_at < ${cutoff} THEN ${valExpr} ELSE 0 END` : valExpr,
      pre_year: cutoff ? sql`CASE WHEN lh.played_at >= ${yearStart} AND lh.played_at < ${cutoff} THEN ${valExpr} ELSE 0 END` : inYear,
    }, { where: playWindow, restrictPairs: bounds.since !== undefined })) as ScoreRow[];
  }

  const groupCol = entityGroupCol(entityType);
  const valExpr = sort === 'plays' ? sql`1` : playDuration();
  const preAllExpr = cutoff ? sql`sum(CASE WHEN lh.played_at < ${cutoff} THEN ${valExpr} ELSE 0 END)` : sql`sum(${valExpr})`;
  const preYearExpr = cutoff ? sql`sum(CASE WHEN lh.played_at >= ${yearStart} AND lh.played_at < ${cutoff} THEN ${valExpr} ELSE 0 END)` : sql`sum(CASE WHEN lh.played_at >= ${yearStart} THEN ${valExpr} ELSE 0 END)`;

  return db.all(sql`
    SELECT ${groupCol} as eid,
           sum(${valExpr}) as val_all,
           sum(CASE WHEN lh.played_at >= ${yearStart} THEN ${valExpr} ELSE 0 END) as val_year,
           ${preAllExpr} as pre_all,
           ${preYearExpr} as pre_year
    FROM listening_history lh
    ${resolvedPlayJoins(entityType, userId)}
    WHERE 1=1 ${uf} ${albumNullFilter(entityType)} ${playWindow}
    GROUP BY eid
    HAVING 1=1 ${hiddenFilter(entityType, userId)}
  `) as ScoreRow[];
}

/** Totales por entidad (all + YTD) de una ventana de plays: lo mínimo que viaja del
 *  worker al main thread para las proyecciones de sesión. */
export interface ProjectionScoreRow { eid: string; all: number; year: number }

function scanWindowScores(db: Db, entityType: EntityType, sort: Sort, userId: number, bounds: PlayBounds): ProjectionScoreRow[] {
  return scanPrePostScores(db, entityType, sort, userId, null, bounds)
    .map(r => ({ eid: r.eid, all: r.val_all, year: r.val_year }));
}

/** Base pre-sesión de las proyecciones: plays ANTERIORES al inicio de la sesión. Es un
 *  escaneo del historial entero (~0.8-1.7s por tipo), pero no cambia durante la sesión:
 *  la cachea services/projection-cache.ts. Dos funciones (base y delta) y no una con
 *  parámetros porque el pool clasifica light/heavy por nombre de función. */
export function scanProjectionBase(db: Db, entityType: EntityType, sort: Sort, userId: number, sessionStart: string): ProjectionScoreRow[] {
  return scanWindowScores(db, entityType, sort, userId, { before: sessionStart });
}

/** Delta de la sesión: sólo sus plays, por idx (user_id, played_at) — milisegundos. */
export function scanProjectionDelta(db: Db, entityType: EntityType, sort: Sort, userId: number, sessionStart: string): ProjectionScoreRow[] {
  return scanWindowScores(db, entityType, sort, userId, { since: sessionStart });
}

/** Ranking proyectado batch: 1 scan de entity_scores, N targets resueltos in-memory.
 *  Solo calcula YTD y All. Cuando sessionStart se pasa, "current" es el rank pre-sesión
 *  y "projected" es el rank post-sesión (incluyendo el track en curso vía extra). */
export function computeProjectedRankingsBatch(
  db: Db, entityType: EntityType, targets: ProjectionTarget[],
  sort: Sort, userId: number, sessionStart?: string | null,
  rankLimits?: Record<string, number>
): Map<string, Record<string, { current: number | null; projected: number | null; displaced: string[] }>> {
  if (targets.length === 0) return new Map();
  return projectRankings(scanPrePostScores(db, entityType, sort, userId, sessionStart ?? null), targets, sort, rankLimits);
}

/** Parte pura de computeProjectedRankingsBatch: ranks pre (pre_*) y post (val_*) de
 *  cada target sobre los scores ya escaneados. La usa también el main thread con la
 *  base cacheada + el delta de la sesión (services/projection-cache.ts). */
export function projectRankings(
  scores: ScoreRow[], targets: ProjectionTarget[], sort: Sort, rankLimits?: Record<string, number>,
): Map<string, Record<string, { current: number | null; projected: number | null; displaced: string[] }>> {
  const results = new Map<string, Record<string, { current: number | null; projected: number | null; displaced: string[] }>>();
  const byId = new Map(scores.map(s => [s.eid, s]));
  const ranges = ['thisYear', 'all'] as const;
  const valKeys = { thisYear: 'val_year', all: 'val_all' } as const;
  const preKeys = { thisYear: 'pre_year', all: 'pre_all' } as const;

  for (const target of targets) {
    const extra = sort === 'plays' ? target.extraPlays : target.extraMs;
    const my = byId.get(target.entityId);
    const out: Record<string, { current: number | null; projected: number | null; displaced: string[] }> = {};

    for (const range of ranges) {
      const vk = valKeys[range];
      const pk = preKeys[range];
      const myVal = my?.[vk] ?? 0;
      const preVal = my?.[pk] ?? 0;
      const projVal = myVal + extra;

      if (preVal === 0 && projVal === 0) {
        out[range] = { current: null, projected: null, displaced: [] };
        continue;
      }

      let currentAbove = 0;
      let projectedAbove = 0;
      const displacedIds: { eid: string; val: number }[] = [];
      for (const s of scores) {
        if (s.eid === target.entityId) continue;
        if (s[pk] > preVal) currentAbove++;
        if (s[vk] > projVal) projectedAbove++;
        // was above target pre-session, now at/below post-session → displaced
        if (s[pk] > preVal && s[vk] <= projVal) displacedIds.push({ eid: s.eid, val: s[vk] });
      }

      const current = preVal > 0 || range === 'all' ? currentAbove + 1 : null;
      const projected = (myVal > 0 || extra > 0) ? projectedAbove + 1 : null;

      const rankLimit = (rankLimits ?? DEFAULT_RANK_LIMITS)[range] ?? 100;
      if (current !== null && current > rankLimit && (projected === null || projected > rankLimit)) {
        out[range] = { current: null, projected: null, displaced: [] };
        continue;
      }

      displacedIds.sort((a, b) => b.val - a.val);
      out[range] = { current, projected, displaced: displacedIds.slice(0, CROSSOVER_LIMIT).map(d => d.eid) };
    }

    results.set(target.entityId, out);
  }

  return results;
}

// ranking competition (empates comparten puesto, semántica count-greater de computeRankings)
// sobre las filas con score > 0 de una clave dada
function buildRankMap(scores: ScoreRow[], key: 'val_all' | 'val_year' | 'pre_all' | 'pre_year'): Map<string, number> {
  const ranked = scores.filter(s => s[key] > 0).sort((a, b) => b[key] - a[key]);
  const map = new Map<string, number>();
  let rank = 0;
  let prevVal = Infinity;
  ranked.forEach((s, i) => {
    if (s[key] < prevVal) { rank = i + 1; prevVal = s[key]; }
    map.set(s.eid, rank);
  });
  return map;
}

/** Cambios de posición recientes: ranking actual vs ranking de hace `days` días,
 *  recomputado desde listening_history (sin snapshots — "permanente en el tiempo").
 *  Solo subidas (mismo diseño que las proyecciones de sesión), con las entidades
 *  desplazadas de cada cambio. Respeta los rankLimits del usuario (los de la
 *  session card); hasta `limit` por rango, mejor posición vigente primero. */
export function getRecentRankChanges(
  db: Db, entityType: EntityType, days: number, sort: Sort, userId: number, limit: number,
  rankLimits?: Record<string, number>
): RecentRankChangeItem[] {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const scores = scanPrePostScores(db, entityType, sort, userId, cutoff);
  if (scores.length === 0) return [];

  const ranges = [
    { range: 'thisYear', now: 'val_year', pre: 'pre_year' },
    { range: 'all', now: 'val_all', pre: 'pre_all' },
  ] as const;

  const changesByEntity = new Map<string, RecentRankChange[]>();

  for (const { range, now, pre } of ranges) {
    const nowRanks = buildRankMap(scores, now);
    const preRanks = buildRankMap(scores, pre);
    const rankLimit = (rankLimits ?? DEFAULT_RANK_LIMITS)[range] ?? DEFAULT_RANK_LIMITS[range];

    for (const [eid, currentRank] of nowRanks) {
      if (currentRank > rankLimit) continue;
      const previousRank = preRanks.get(eid) ?? null;
      // solo subidas: entrada nueva o mejora de posición
      if (previousRank !== null && previousRank <= currentRank) continue;
      const list = changesByEntity.get(eid) ?? [];
      list.push({ range, previousRank, currentRank, delta: previousRank === null ? null : previousRank - currentRank, displaced: [] });
      changesByEntity.set(eid, list);
    }
  }

  if (changesByEntity.size === 0) return [];

  // el cap va POR RANGO (las `limit` mejores posiciones de cada uno) y se aplica antes
  // de resolver metadata: el cliente enseña sólo los rangos que pide el usuario, y con
  // un cap global por la mejor posición de cualquier rango, las subidas YTD se comían
  // los huecos de la vista sólo-ALL. El orden final lo pone quien pinta, por el cambio
  // que enseña
  const bestRank = (changes: RecentRankChange[]) => Math.min(...changes.map(c => c.currentRank));
  const keep = new Set(ranges.flatMap(({ range }) => [...changesByEntity.entries()]
    .flatMap(([eid, changes]) => changes.filter(c => c.range === range).map(c => ({ eid, rank: c.currentRank })))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map(c => c.eid)));
  const ordered = [...changesByEntity.entries()]
    .filter(([eid]) => keep.has(eid))
    .sort((a, b) => bestRank(a[1]) - bestRank(b[1]));

  // desplazados por cambio: estaban por encima antes del cutoff y ahora al nivel o por
  // debajo (mismo criterio por valor que computeProjectedRankingsBatch), solo para las
  // entidades devueltas — coste O(items × scores) en memoria
  const scoreByEid = new Map(scores.map(s => [s.eid, s]));
  const displacedIds = new Set<string>();
  for (const [entityId, changes] of ordered) {
    const my = scoreByEid.get(entityId);
    if (!my) continue;
    for (const change of changes) {
      const { now, pre } = ranges.find(r => r.range === change.range)!;
      const passed: { eid: string; val: number }[] = [];
      for (const s of scores) {
        if (s.eid === entityId) continue;
        if (s[pre] > my[pre] && s[now] <= my[now]) passed.push({ eid: s.eid, val: s[now] });
      }
      passed.sort((a, b) => b.val - a.val);
      change.displaced = passed.slice(0, CROSSOVER_LIMIT).map(d => ({ id: d.eid, name: '', imageUrl: null, artistName: null }));
      for (const d of change.displaced) displacedIds.add(d.id);
    }
  }

  // una sola resolución de metadata para entidades devueltas + desplazadas
  const metaMap = fetchEntityMetadata(db, entityType, [...new Set([...ordered.map(([eid]) => eid), ...displacedIds])], userId);

  return ordered.map(([entityId, changes]) => {
    const meta = metaMap.get(entityId);
    for (const change of changes) {
      for (const d of change.displaced) {
        const dMeta = metaMap.get(d.id);
        if (dMeta) { d.name = dMeta.name; d.imageUrl = dMeta.imageUrl; d.artistName = dMeta.artistName; }
      }
    }
    return {
      entityId,
      entityType,
      name: meta?.name ?? '',
      imageUrl: meta?.imageUrl ?? null,
      artistName: meta?.artistName ?? null,
      changes,
    };
  });
}

/** Wrapper single-entity para compatibilidad */
export function computeProjectedRankings(
  db: Db, entityType: EntityType, entityId: string,
  extraPlays: number, extraMs: number,
  sort: Sort, userId: number
): Record<string, { current: number | null; projected: number | null; displaced: string[] }> {
  const results = computeProjectedRankingsBatch(db, entityType, [{ entityId, extraPlays, extraMs }], sort, userId);
  const nil = { current: null, projected: null, displaced: [] };
  return results.get(entityId) ?? { thisYear: nil, all: nil };
}

type MonthlyRow = { period: string; eid: string; val: number };

/** Valor de cada entidad por mes (UTC) de los plays de `window`, ordenado por (mes,
 *  entidad): la base de los historiales de ranking y de las posiciones YTD/All. Ese orden
 *  es el que da el GROUP BY y del que dependen los empates de los cruces. */
function monthlyEntityRows(db: Db, entityType: EntityType, sort: Sort, userId: number, window: SqlChunk, open: boolean): MonthlyRow[] {
  if (entityType === 'artist') {
    return db.all(sql`
      ${artistPerTrackScores(userId, { val: sort === 'plays' ? sql`1` : playDuration() }, { bucket: sql`strftime('%Y-%m', lh.played_at)`, where: window, restrictPairs: open })}
      ORDER BY 1, 2
    `) as MonthlyRow[];
  }
  const metricCol = sort === 'plays' ? sql`count(*)` : sql`sum(${playDuration()})`;
  return db.all(sql`
    SELECT strftime('%Y-%m', lh.played_at) as period,
           ${entityGroupCol(entityType)} as eid,
           ${metricCol} as val
    FROM listening_history lh
    ${resolvedPlayJoins(entityType, userId)}
    WHERE 1=1 ${userFilter(userId)} ${albumNullFilter(entityType)} ${window}
    GROUP BY period, eid
    HAVING 1=1 ${hiddenFilter(entityType, userId)}
    ORDER BY period, eid
  `) as MonthlyRow[];
}

// meses UTC, como el inicio de año de getRangeStart
const UTC_MONTHS: PeriodCalendar = { weekStart: 'monday', timeZone: UTC_TIME_ZONE };

/** Las filas mensuales de todo el historial: las de los meses cerrados memoizadas y las
 *  del mes en curso escaneadas (ver closed-periods.ts). */
function monthlyTable(db: Db, entityType: EntityType, sort: Sort, userId: number, resolution: number): PeriodTable {
  return closedPeriodTable(db, `month:${userId}:${entityType}:${sort}`, userId, resolution, openPeriodStart('month', UTC_MONTHS),
    (window, open) => monthlyEntityRows(db, entityType, sort, userId, window, open));
}

/** Total y YTD de cada entidad (por índice de la tabla). */
function entityTotals(t: PeriodTable): { all: Float64Array; ytd: Float64Array } {
  const yearKey = getRangeStart('thisYear')!.slice(0, 7);
  const yearFrom = t.periods.findIndex(p => p >= yearKey);
  const all = new Float64Array(t.eids.length);
  const ytd = new Float64Array(t.eids.length);
  t.eid.forEach((e, i) => {
    all[e] += t.val[i];
    if (yearFrom >= 0 && t.period[i] >= yearFrom) ytd[e] += t.val[i];
  });
  return { all, ytd };
}

// posición = cuántas entidades valen más + 1; sin valor propio, sin posición
function rankIn(values: Iterable<number>, own: number): number | null {
  if (!(own > 0)) return null;
  let higher = 0;
  for (const v of values) if (v > own) higher++;
  return higher + 1;
}

// 7D y 30D son ventanas rodantes: una query acotada a los últimos 30 días
function rankingsOf(db: Db, entityType: EntityType, entityId: string, sort: Sort, userId: number, table: PeriodTable): Rankings {
  const e = table.indexOf(entityId);
  const { all, ytd } = entityTotals(table);
  if (e < 0 || !all[e]) return { week: null, month: null, thisYear: null, all: null };

  const weekStart = getRangeStart('week')!;
  const monthStart = getRangeStart('month')!;
  const valExpr = sort === 'plays' ? sql`1` : playDuration();
  const inWeek = sql`CASE WHEN lh.played_at >= ${weekStart} THEN ${valExpr} ELSE 0 END`;
  const recent = (entityType === 'artist'
    ? db.all(artistPerTrackScores(userId, { val_week: inWeek, val_month: valExpr }, { where: sql`AND lh.played_at >= ${monthStart}`, restrictPairs: true }))
    : db.all(sql`
        SELECT ${entityGroupCol(entityType)} as eid, sum(${inWeek}) as val_week, sum(${valExpr}) as val_month
        FROM listening_history lh
        ${resolvedPlayJoins(entityType, userId)}
        WHERE 1=1 ${userFilter(userId)} ${albumNullFilter(entityType)} AND lh.played_at >= ${monthStart}
        GROUP BY eid
        HAVING 1=1 ${hiddenFilter(entityType, userId)}
      `)) as { eid: string; val_week: number | null; val_month: number | null }[];
  const week = new Map(recent.map(r => [r.eid, r.val_week ?? 0]));
  const month = new Map(recent.map(r => [r.eid, r.val_month ?? 0]));

  return {
    week: rankIn(week.values(), week.get(entityId) ?? 0),
    month: rankIn(month.values(), month.get(entityId) ?? 0),
    thisYear: rankIn(ytd, ytd[e]),
    all: rankIn(all, all[e]),
  };
}

/** Recorre los meses acumulando y llama a `visit` en cada uno en que la entidad ya tiene
 *  valor. Las entidades vistas son los índices [0, seen): se asignan en orden de primera
 *  aparición, así que recorrerlos es recorrer el Map acumulado en su orden de inserción.
 *  `delta` es lo que cada entidad sumó en ese mes. */
function walkCumulative(t: PeriodTable, target: number, visit: (period: string, myVal: number, seen: number, cumulative: Float64Array, delta: Float64Array) => void) {
  if (target < 0) return;
  const cumulative = new Float64Array(t.eids.length);
  const delta = new Float64Array(t.eids.length);
  let seen = 0;
  let i = 0;
  for (let p = 0; p < t.periods.length; p++) {
    const start = i;
    for (; i < t.length && t.period[i] === p; i++) {
      const e = t.eid[i];
      delta[e] += t.val[i];
      cumulative[e] += t.val[i];
      if (e >= seen) seen = e + 1;
    }
    if (target < seen) visit(t.periods[p], cumulative[target], seen, cumulative, delta);
    for (let j = start; j < i; j++) delta[t.eid[j]] = 0;
  }
}

/** Historial de ranking: posición acumulada de una entidad mes a mes. */
export function getRankingHistory(db: Db, entityType: EntityType, entityId: string, sort: Sort, userId: number, resolution = 0): RankingHistoryPoint[] {
  const table = monthlyTable(db, entityType, sort, userId, resolution);
  const result: RankingHistoryPoint[] = [];
  walkCumulative(table, table.indexOf(entityId), (period, myVal, seen, cumulative) => {
    let higher = 0;
    for (let e = 0; e < seen; e++) if (cumulative[e] > myVal) higher++;
    result.push({ period, rank: higher + 1 });
  });
  return result;
}

const CROSSOVER_LIMIT = 10;

export function getRankingHistoryWithCrossovers(db: Db, entityType: EntityType, entityId: string, sort: Sort, userId: number, resolution = 0): RankingHistoryPointWithCrossovers[] {
  return crossoverHistory(db, entityType, entityId, userId, monthlyTable(db, entityType, sort, userId, resolution));
}

// historial acumulado mes a mes con los cruces de cada mes, sobre las filas mensuales
function crossoverHistory(db: Db, entityType: EntityType, entityId: string, userId: number, table: PeriodTable): RankingHistoryPointWithCrossovers[] {
  const target = table.indexOf(entityId);
  const result: RankingHistoryPointWithCrossovers[] = [];
  const crossoverEids = new Set<string>();
  let prevMyVal: number | undefined;

  walkCumulative(table, target, (period, myVal, seen, cumulative, delta) => {
    let higher = 0;
    const surpassedByIds: { eid: string; val: number }[] = [];
    const surpassedIds: { eid: string; val: number }[] = [];

    for (let e = 0; e < seen; e++) {
      const val = cumulative[e];
      if (val > myVal) higher++;

      if (e === target || prevMyVal == null) continue;

      const prevVal = val - delta[e];
      // entity was at or below target, now above → surpassed us
      if (prevVal <= prevMyVal && val > myVal) surpassedByIds.push({ eid: table.eids[e], val });
      // entity was at or above target, now below → we surpassed them
      if (prevVal >= prevMyVal && val < myVal) surpassedIds.push({ eid: table.eids[e], val });
    }

    const rank = higher + 1;
    const point: RankingHistoryPointWithCrossovers = { period, rank };

    if (rank <= 200 && (surpassedByIds.length > 0 || surpassedIds.length > 0)) {
      // sort by proximity to target's value
      surpassedByIds.sort((a, b) => a.val - b.val);
      surpassedIds.sort((a, b) => b.val - a.val);

      const sbSlice = surpassedByIds.slice(0, CROSSOVER_LIMIT);
      const sSlice = surpassedIds.slice(0, CROSSOVER_LIMIT);

      for (const e of sbSlice) crossoverEids.add(e.eid);
      for (const e of sSlice) crossoverEids.add(e.eid);

      point.crossovers = {
        surpassedBy: sbSlice.map(e => ({ id: e.eid, name: '', imageUrl: null, artistName: null })),
        surpassed: sSlice.map(e => ({ id: e.eid, name: '', imageUrl: null, artistName: null })),
      };
    }

    result.push(point);
    prevMyVal = myVal;
  });

  // batch-resolve metadata for all crossover entities
  if (crossoverEids.size > 0) {
    const metaMap = fetchEntityMetadata(db, entityType, [...crossoverEids], userId);
    for (const point of result) {
      if (!point.crossovers) continue;
      for (const e of point.crossovers.surpassedBy) {
        const meta = metaMap.get(e.id);
        if (meta) { e.name = meta.name; e.imageUrl = meta.imageUrl; e.artistName = meta.artistName; }
      }
      for (const e of point.crossovers.surpassed) {
        const meta = metaMap.get(e.id);
        if (meta) { e.name = meta.name; e.imageUrl = meta.imageUrl; e.artistName = meta.artistName; }
      }
    }
  }

  return result;
}

/** Posiciones (7D, 30D, YTD, All) e historial mensual con cruces de UNA entidad sobre las
 *  mismas filas mensuales: RankingBadges pedía /rankings y /ranking-history por separado y
 *  cada uno recorría el historial entero. */
export function getRankingsWithHistory(db: Db, entityType: EntityType, entityId: string, sort: Sort, userId: number, resolution = 0): RankingsWithHistory {
  const table = monthlyTable(db, entityType, sort, userId, resolution);
  return {
    rankings: rankingsOf(db, entityType, entityId, sort, userId, table),
    history: crossoverHistory(db, entityType, entityId, userId, table),
  };
}
