// Filas (periodo, entidad, valor) de los periodos YA CERRADOS de un usuario: la base de los
// historiales de ranking y de chart del detalle, que agrupaban el historial entero en cada
// visita (p50 en prod: chart-history 2.1s, ranking-history 1.9s, rankings 1.3s). Lo cerrado
// sólo cambia si cambian los plays anteriores al corte o a qué entidad cuentan, así que se
// memoiza por worker (cada uno tiene su conexión, como userPlayPeriods) y en cada llamada
// sólo se escanea el periodo abierto, por idx (user_id, played_at).
//
// La huella que la invalida: los plays anteriores al corte (count/sum(id): un scrobble
// atrasado, un import, un dedup que borra), catalog_versions del usuario y del catálogo
// (merges de tema y álbum, colecciones, temas movidos, merges físicos) y `resolution`, la
// generación que el main thread sube con cada mutación de atribución (ocultos, créditos,
// merges de artista: resolutionVersion en services/projection-cache.ts). Lo que nada de eso
// ve (créditos del catálogo, merges físicos de artista) lo cubre CLOSED_PERIODS_TTL_MS.
import { sql } from 'drizzle-orm';
import type { Granularity, PeriodCalendar } from '@sis/shared';
import { periodBounds, periodForDate } from '@sis/shared';
import type { Db, SqlChunk } from './helpers.js';
import { CLOSED_PERIODS_TTL_MS, CLOSED_PERIODS_MEMO_MAX } from '../../constants.js';

export interface PeriodRow { period: string; eid: string; val: number }

/** Filas en columnas, ordenadas por periodo. Los ids van en orden de primera aparición:
 *  es el orden de inserción del Map con el que se acumulaba antes, y de él dependen los
 *  empates de los cruces del historial de ranking. */
export interface PeriodTable {
  periods: string[];
  eids: string[];
  /** índice de un id en `eids`, o -1 */
  indexOf: (eid: string) => number;
  period: Uint16Array;
  eid: Uint32Array;
  val: Float64Array;
  length: number;
}

/** Escanea las filas de los plays de `window` (un `AND lh.played_at …`), ordenadas por
 *  (periodo, entidad). `open` = la ventana es el periodo abierto: pocos plays. */
export type PeriodScan = (window: SqlChunk, open: boolean) => PeriodRow[];

function encode(rows: PeriodRow[]): PeriodTable {
  const periods: string[] = [];
  const eids: string[] = [];
  const index = new Map<string, number>();
  const period = new Uint16Array(rows.length);
  const eid = new Uint32Array(rows.length);
  const val = new Float64Array(rows.length);
  rows.forEach((r, i) => {
    if (periods[periods.length - 1] !== r.period) periods.push(r.period);
    period[i] = periods.length - 1;
    let e = index.get(r.eid);
    if (e === undefined) {
      e = eids.length;
      eids.push(r.eid);
      index.set(r.eid, e);
    }
    eid[i] = e;
    val[i] = r.val;
  });
  return { periods, eids, indexOf: id => index.get(id) ?? -1, period, eid, val, length: rows.length };
}

// base + periodo abierto. El corte es un límite de periodo, así que todas las filas del
// abierto van detrás, y sus ids nuevos detrás de los de la base, en su orden
function withOpenPeriod(base: PeriodTable, rows: PeriodRow[]): PeriodTable {
  if (rows.length === 0) return base;
  const open = encode(rows);
  const added = open.eids.filter(id => base.indexOf(id) < 0);
  const addedIndex = new Map(added.map((id, i) => [id, base.eids.length + i]));
  const indexOf = (id: string) => {
    const b = base.indexOf(id);
    return b >= 0 ? b : addedIndex.get(id) ?? -1;
  };
  const remap = open.eids.map(indexOf);
  const length = base.length + open.length;
  const period = new Uint16Array(length);
  const eid = new Uint32Array(length);
  const val = new Float64Array(length);
  period.set(base.period);
  eid.set(base.eid);
  val.set(base.val);
  val.set(open.val, base.length);
  open.period.forEach((p, i) => { period[base.length + i] = base.periods.length + p; });
  open.eid.forEach((e, i) => { eid[base.length + i] = remap[e]; });
  return { periods: [...base.periods, ...open.periods], eids: [...base.eids, ...added], indexOf, period, eid, val, length };
}

/** Instante en que empieza el periodo en curso, en el calendario dado. */
export function openPeriodStart(granularity: Granularity, calendar: PeriodCalendar, now = new Date()): string {
  const current = periodForDate(now, granularity, calendar.weekStart, calendar.timeZone);
  return periodBounds(current, granularity, calendar.weekStart, calendar.timeZone)!.start;
}

function fingerprint(db: Db, userId: number, cutoff: string, resolution: number): string {
  const plays = db.get(sql`
    SELECT count(*) AS n, coalesce(sum(id), 0) AS ids FROM listening_history
    WHERE user_id = ${userId} AND played_at < ${cutoff}
  `) as { n: number; ids: number };
  const catalog = db.all(sql`
    SELECT user_id, version FROM catalog_versions WHERE user_id IN (0, ${userId}) ORDER BY user_id
  `) as { user_id: number; version: number }[];
  return [cutoff, resolution, plays.n, plays.ids, ...catalog.map(c => `${c.user_id}:${c.version}`)].join('|');
}

interface Memo { fp: string; at: number; table: PeriodTable }
// LRU por orden de inserción: un usuario con tres tipos, dos métricas y dos granularidades
// son doce entradas de ~2-3MB, y cada worker guarda las suyas
const memos = new Map<string, Memo>();

/** Las filas cerradas de `key` (memoizadas) más las del periodo abierto (escaneadas). */
export function closedPeriodTable(db: Db, key: string, userId: number, resolution: number, cutoff: string, scan: PeriodScan): PeriodTable {
  // la huella antes del escaneo: una escritura entre medias deja una huella vieja y la
  // siguiente llamada reconstruye, nunca al revés
  const fp = fingerprint(db, userId, cutoff, resolution);
  const hit = memos.get(key);
  memos.delete(key);
  const memo = hit && hit.fp === fp && Date.now() - hit.at < CLOSED_PERIODS_TTL_MS
    ? hit
    : { fp, at: Date.now(), table: encode(scan(sql`AND lh.played_at < ${cutoff}`, false)) };
  memos.set(key, memo);
  if (memos.size > CLOSED_PERIODS_MEMO_MAX) memos.delete(memos.keys().next().value!);
  return withOpenPeriod(memo.table, scan(sql`AND lh.played_at >= ${cutoff}`, true));
}
