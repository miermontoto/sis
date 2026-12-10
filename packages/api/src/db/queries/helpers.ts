import { sql } from 'drizzle-orm';
import { getDb } from '../connection.js';
import { ensureTrackAxis } from './catalog-view.js';
import { TIME_RANGES, DEFAULT_TIME_RANGE, isTimeRange } from '../../constants.js';
import type { TimeRange } from '../../constants.js';
import { COLLECTION_ID_PREFIX, UTC_TIME_ZONE, WEEK_START_SHIFT_DAYS, weekShiftModifier, zoneSegments } from '@sis/shared';
import type { EntityType, RankingMetric, CreditSubjectType, Granularity, PeriodCalendar, ZoneSegment, ReleaseBounds } from '@sis/shared';

export type Db = ReturnType<typeof getDb>;
export type SqlChunk = ReturnType<typeof sql>;
export type { EntityType };
export type Sort = RankingMetric | 'natural';

// --- tipos de resultado ---

export interface StatsRow {
  play_count: number;
  total_ms: number;
  first_played: string | null;
  last_played: string | null;
}

export interface AggregateRow {
  entity_id: string;
  play_count: number;
  total_ms: number;
  // sólo en un grupo de artistas (top con `groups`): sus miembros visibles con sus propias
  // cifras, por la métrica; el primero lo encabeza
  members?: AggregateRow[];
}

export interface SeriesRow {
  period: string;
  play_count: number;
  total_ms: number;
}

export interface RecentPlayRow {
  id: number;
  played_at: string;
  track_id: string;
}

// --- helpers de rango temporal ---

// 'all' es el único rango que mapea al centinela 0 (= sin filtro, devuelve null).
// La sobrecarga deja que los call sites con un rango literal —getRangeStart('month')—
// obtengan `string` en vez de `string | null` y se ahorren un null que no puede darse.
// Ambos helpers indexan TIME_RANGES, así que un `range` no reconocido daría
// `undefined` y, tras la aritmética, un Invalid Date cuyo toISOString() lanza
// RangeError (un 500 por un query param inválido). Se normaliza a la entrada.
// `anchor` es el final de la ventana ("as of" de /top); sin él, ahora.
export function getRangeStart(range: Exclude<TimeRange, 'all'>, anchor?: Date): string;
export function getRangeStart(range: TimeRange | string, anchor?: Date): string | null;
export function getRangeStart(range: TimeRange | string, anchor?: Date): string | null {
  const days = TIME_RANGES[isTimeRange(range) ? range : DEFAULT_TIME_RANGE];
  if (days === 0) return null;
  const now = anchor ?? new Date();
  if (days === -1) return new Date(Date.UTC(now.getUTCFullYear(), 0, 1)).toISOString();
  const d = new Date(now);
  d.setDate(d.getDate() - days);
  return d.toISOString();
}

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

/** Final (UTC) del día pasado `YYYY-MM-DD` en el que se ancla un rango con nombre: el
 *  "as of" de /top. Hoy, el futuro o una clave inválida = sin ancla (la ventana llega a ahora). */
export function parseAsOf(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !DAY_KEY.test(raw)) return null;
  const end = new Date(`${raw}T23:59:59.999Z`);
  // la vuelta descarta un 30 de febrero, que Date desborda al mes siguiente
  if (Number.isNaN(end.getTime()) || end.toISOString().slice(0, 10) !== raw) return null;
  return end.getTime() < Date.now() ? end : null;
}

/** Ventana de un rango con nombre: hasta ahora o, anclada, hasta el final de ese día.
 *  'all' anclado no tiene inicio, sólo fin (el all-time tal y como estaba ese día). */
export function namedRangeWindow(range: TimeRange, anchor: Date | null): { rangeStart: string | null; rangeEnd: string | null } {
  return { rangeStart: getRangeStart(range, anchor ?? undefined), rangeEnd: anchor?.toISOString() ?? null };
}

export function getPreviousPeriodRange(range: TimeRange | string): { prevStart: string; prevEnd: string } | null {
  const days = TIME_RANGES[isTimeRange(range) ? range : DEFAULT_TIME_RANGE];
  if (days === 0) return null;

  if (days === -1) {
    const now = new Date();
    const year = now.getFullYear();
    return {
      prevStart: new Date(Date.UTC(year - 1, 0, 1)).toISOString(),
      prevEnd: new Date(Date.UTC(year - 1, now.getMonth(), now.getDate())).toISOString(),
    };
  }

  const now = new Date();
  const prevEnd = new Date(now);
  prevEnd.setDate(prevEnd.getDate() - days);
  const prevStart = new Date(prevEnd);
  prevStart.setDate(prevStart.getDate() - days);
  return { prevStart: prevStart.toISOString(), prevEnd: prevEnd.toISOString() };
}

// con `anchor` ("as of") el delta se mide contra lookbackDays antes de ese día, no de hoy
export function getLookbackPreviousPeriodRange(
  range: TimeRange,
  lookbackDays: number,
  anchor?: Date,
): { prevStart: string; prevEnd: string } | null {
  const days = TIME_RANGES[range];
  const now = anchor ?? new Date();
  const prevEnd = new Date(now.getTime() - lookbackDays * 86_400_000);

  if (days === 0) {
    return { prevStart: '1970-01-01T00:00:00.000Z', prevEnd: prevEnd.toISOString() };
  }
  if (days === -1) {
    return {
      prevStart: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)).toISOString(),
      prevEnd: prevEnd.toISOString(),
    };
  }

  const prevStart = new Date(prevEnd.getTime() - days * 86_400_000);
  return { prevStart: prevStart.toISOString(), prevEnd: prevEnd.toISOString() };
}

export function getDateTrunc(range: TimeRange): SqlChunk {
  return getDateTruncForDays(TIME_RANGES[range]);
}

// --- merge rules: primitivas genéricas ---

// Alias SQL único por tipo de entidad para el LEFT JOIN a merge_rules. El álbum no pasa
// por merge_rules a pelo: lo resuelve el catálogo del usuario (albumAxisJoins)
type MergeJoinType = Exclude<EntityType, 'album'>;
const MERGE_ALIAS: Record<MergeJoinType, string> = {
  artist: 'mr_artist',
  track: 'mr_track',
};

// Columna origen que se redirige al target del merge
function sourceCol(type: MergeJoinType): SqlChunk {
  if (type === 'artist') return sql`ta.artist_id`;
  return sql`lh.track_id`;
}

/** Ensambla el nombre de la tabla de origen para lookups directos por spotifyId. */
export function entityTableName(type: EntityType): 'albums' | 'artists' | 'tracks' {
  if (type === 'album') return 'albums';
  if (type === 'artist') return 'artists';
  return 'tracks';
}

/** Eje álbum: el tema crudo `trackCol` (lh.track_id por defecto) contra el catálogo
 *  resuelto del usuario (`ax`, ver catalog-view.ts) y `t` = su tema CANÓNICO. Sustituye a
 *  la cadena de cuatro joins por play (merge de track, de álbum y las dos pertenencias a
 *  colecciones) por uno: lo que cada tema cuenta ya está resuelto en el mapa. Tras esto,
 *  axisAlbum / axisMergedAlbum / resolvedEntityId('album') nombran sus tres niveles.
 *  El userId acota el join, no la expresión: la misma doctrina que tenían los merges. */
export function albumAxisJoins(userId: number, trackCol: SqlChunk = sql`lh.track_id`): SqlChunk {
  ensureTrackAxis(userId);
  return sql`LEFT JOIN user_track_axis ax ON ax.ax_user = ${userId} AND ax.ax_track = ${trackCol}
    JOIN tracks t ON t.spotify_id = COALESCE(ax.ax_canon, ${trackCol})`;
}

// sin fila en el mapa el tema es el del catálogo tal cual (ver catalog-view.ts)
const axisCol = (col: 'album' | 'merged' | 'eid'): SqlChunk => sql.raw(`iif(ax.ax_track IS NULL, t.album_id, ax.ax_${col})`);

/** Álbum del tema tal como lo ve el usuario (movido si lo movió), SIN merges de álbum:
 *  lo que filtra la página de un álbum (su grupo de merge son ids crudos). */
export const axisAlbum = (): SqlChunk => axisCol('album');

/** Álbum en el que cuenta el tema tras los merges de álbum, sin colecciones: el disco
 *  real que sonó (décadas del report, fecha de lanzamiento, miembros de colección). */
export const axisMergedAlbum = (): SqlChunk => axisCol('merged');

/** Temas crudos (ids de lh.track_id) cuyo álbum, como lo ve el usuario, está en `ids`.
 *  Conjunto EXACTO por índice: los del catálogo que no tienen fila en el mapa, más las
 *  filas del mapa con ese álbum (movidos, o sources de un merge de track hacia él). Es
 *  el predicado driving de las queries de un álbum: el JOIN por COALESCE de
 *  albumAxisJoins le quita al planner el camino por idx_lh_user_track. */
export function axisAlbumTracks(userId: number, ids: string[]): SqlChunk {
  ensureTrackAxis(userId);
  const cmp = idCmp(ids);
  return sql`(
    SELECT spotify_id FROM tracks WHERE album_id ${cmp}
      AND spotify_id NOT IN (SELECT ax_track FROM user_track_axis WHERE ax_user = ${userId})
    UNION ALL
    SELECT ax_track FROM user_track_axis WHERE ax_user = ${userId} AND ax_album ${cmp}
  )`;
}

/** Temas crudos que rankean bajo la fila `eidExpr` del eje álbum (un álbum canónico o
 *  una colección): su grupo de merge, sus temas movidos y sus miembros. Admite una
 *  expresión correlada (una por fila de un periodo): las dos ramas van por índice. */
export function axisEidTracks(userId: number, eidExpr: SqlChunk): SqlChunk {
  ensureTrackAxis(userId);
  return sql`SELECT spotify_id FROM tracks WHERE album_id = ${eidExpr}
      AND spotify_id NOT IN (SELECT ax_track FROM user_track_axis WHERE ax_user = ${userId})
    UNION ALL
    SELECT ax_track FROM user_track_axis WHERE ax_user = ${userId} AND ax_eid = ${eidExpr}`;
}

/** LEFT JOIN a merge_rules para un tipo de entidad, filtrado por usuario. `userId` es
 *  OBLIGATORIO: un merge es una decisión privada, y la variante sin filtro plegaba las
 *  escuchas de uno sobre el canónico que había elegido otro. No la reintroduzcas.
 *  El álbum no tiene variante: va por albumAxisJoins, que además resuelve colecciones
 *  y temas movidos. */
export function entityMergeJoin(type: MergeJoinType, userId: number): SqlChunk {
  const alias = sql.raw(MERGE_ALIAS[type]);
  return sql`LEFT JOIN merge_rules ${alias} ON ${alias}.entity_type = ${type} AND ${alias}.source_id = ${sourceCol(type)} AND ${alias}.user_id = ${userId}`;
}

/** ID canónico de la fila que rankea. OJO: sólo nombra alias, **no filtra nada**: quien
 *  acota al usuario es el join del mismo query (entityMergeJoin, o albumAxisJoins en
 *  álbum). En álbum es la fila del mapa: la colección que sustituye al tema (el tema
 *  suelto manda sobre la colección de su álbum, y las dos sobre el merge), si no el
 *  canónico del merge del álbum en el que está el tema. La clave `collection:N` tiene
 *  fila en `albums` (nombre, portada, color) pero no temas propios. */
export function resolvedEntityId(type: EntityType): SqlChunk {
  if (type === 'album') return axisCol('eid');
  const alias = sql.raw(MERGE_ALIAS[type]);
  return sql`COALESCE(${alias}.target_id, ${sourceCol(type)})`;
}

/** Tabla `(asked, member)`: cada tema preguntado con todo su grupo de merge del usuario
 *  (él incluido, también si es un alias). Para la pertenencia a lo que guarda ids de
 *  spotify (playlists, liked songs): la fila enseña el canónico y lo guardado puede ser
 *  cualquier miembro, p. ej. el single plegado en su álbum. */
export function trackMergeMembers(userId: number, ids: string[]): SqlChunk {
  const asked = sql.join(ids.map(id => sql`(${id})`), sql`, `);
  return sql`(
    WITH asked(id) AS (VALUES ${asked}),
    canon AS (
      SELECT a.id AS asked, COALESCE(mr.target_id, a.id) AS canon FROM asked a
      LEFT JOIN merge_rules mr ON mr.entity_type = 'track' AND mr.source_id = a.id AND mr.user_id = ${userId}
    )
    SELECT asked, canon AS member FROM canon
    UNION
    SELECT c.asked, mr.source_id FROM canon c
    JOIN merge_rules mr ON mr.user_id = ${userId} AND mr.entity_type = 'track' AND mr.target_id = c.canon
  )`;
}

// --- temas movidos de álbum por el usuario (track_album_overrides) ---

/** ¿Movió el usuario algún tema? Misma idea que hasCreditOverrides: casi nadie mueve
 *  nada, y así el SQL de las fichas y listas es el de siempre. Bajada de PK por query. */
export function hasTrackAlbumOverrides(userId: number | null): boolean {
  return userId !== null
    && getDb().get(sql`SELECT 1 AS ok FROM track_album_overrides WHERE user_id = ${userId} LIMIT 1`) !== undefined;
}

export interface TrackPlacement {
  join: SqlChunk;
  album: SqlChunk;
  disc: SqlChunk;
  number: SqlChunk;
}

/** Álbum, disco y pista del tema `alias` (una fila de `tracks`) tal como los ve el
 *  usuario: los del override si lo movió, si no los del catálogo. Para pintar un tema y
 *  ordenar un tracklist; las cifras del eje álbum van por albumAxisJoins. El override es
 *  del tema canónico: un source de merge enseña su álbum propio, que es lo que dice el
 *  desglose de versiones. `null` = el catálogo. */
export function trackPlacement(userId: number | null, alias = 't'): TrackPlacement {
  const col = (c: string) => sql.raw(`${alias}.${c}`);
  if (!hasTrackAlbumOverrides(userId)) {
    return { join: sql``, album: col('album_id'), disc: col('disc_number'), number: col('track_number') };
  }
  const tao = sql.raw(`tao_${alias}`);
  const moved = (c: string) => sql`iif(${tao}.track_id IS NULL, ${col(c)}, ${sql.raw(`tao_${alias}.${c}`)})`;
  return {
    join: sql`LEFT JOIN track_album_overrides ${tao} ON ${tao}.user_id = ${userId} AND ${tao}.track_id = ${col('spotify_id')}`,
    album: moved('album_id'),
    disc: moved('disc_number'),
    number: moved('track_number'),
  };
}

// --- créditos corregidos por el usuario (credit_overrides, ver shared/credits.ts) ---

/** ¿Tiene el usuario alguna lista corregida de este tipo? Es lo que decide si las
 *  queries llevan la relación corregida o la tabla a secas: casi nadie corrige nada, y
 *  así su SQL —y su plan— es byte a byte el de siempre. Se consulta en cada query en vez
 *  de cachearse porque cada worker tiene su conexión y la mutación ocurre en el main
 *  thread: una cache en memoria no se enteraría. Es una bajada de PK, microsegundos. */
export function hasCreditOverrides(userId: number, type: CreditSubjectType): boolean {
  return getDb().get(sql`SELECT 1 AS ok FROM credit_overrides WHERE user_id = ${userId} AND subject_type = ${type} LIMIT 1`) !== undefined;
}

/** `track_artists` tal como la ve el usuario: los temas que corrigió llevan SU lista
 *  (con sus posiciones: la 0 es el principal) y el resto la del catálogo. Va en el
 *  lugar de la tabla —`JOIN ${trackArtistsFor(userId)} ta ON …`— y expone sus mismas
 *  tres columnas, así que el resto de la query no cambia.
 *
 *  COSTE MEDIDO (copia de prod, 349k plays, 200 temas corregidos): top artists
 *  all-time 282 → 286ms, stats de artista 55 → 53ms (el `artist_id = X` baja a los dos
 *  brazos del UNION y cada uno usa su índice), join por play 1.15 → 1.03s. Sin
 *  correcciones no hay coste: devuelve el nombre de la tabla.
 *
 *  Sólo para lo que atribuye escuchas o pinta créditos a ESE usuario. Los barridos del
 *  catálogo (dedup, identity, import) siguen sobre la tabla: una corrección privada no
 *  es evidencia sobre qué grabación es qué. `null` = sin usuario (los créditos del
 *  catálogo), para los formateadores que también sirven superficies sin sesión. */
export function trackArtistsFor(userId: number | null): SqlChunk {
  if (userId === null || !hasCreditOverrides(userId, 'track')) return sql`track_artists`;
  return sql`(
    SELECT track_id, artist_id, position FROM track_artists
    WHERE track_id NOT IN (SELECT subject_id FROM credit_overrides WHERE user_id = ${userId} AND subject_type = 'track')
    UNION ALL
    SELECT subject_id, artist_id, position FROM credit_overrides WHERE user_id = ${userId} AND subject_type = 'track'
  )`;
}

/** Pares (track, artista resuelto) sin repetir, con los créditos y merges del usuario,
 *  como subconsulta con columnas `track_id`, `eid`. Expandir agregados POR TRACK a estos
 *  pares equivale al DISTINCT por (artista, play) sobre lh × track_artists —que un play
 *  cuente una sola vez por artista aunque dos créditos de su track resuelvan al mismo
 *  canónico—, porque esa dedup sólo depende del track: se hace sobre ~70k pares en vez de
 *  ~400k filas play × crédito (los escaneos de artista de rankings, historiales y charts
 *  bajan 1.6-5.6×, mismas filas). Agrupa siempre por track ANTES de unir aquí. */
// `tracksIn` (subconsulta de track_ids) restringe los pares a los tracks que sonaron, con
// el filtro DENTRO de cada brazo del UNION de créditos corregidos: sin él la relación se
// expandía entera (los 69k créditos + DISTINCT + índice automático) en cada query, aunque
// el rango tuviese diez temas — top artists de una semana 160-270ms → 4-11ms, mismas
// filas. Pásalo siempre que los plays estén acotados (rango, ventana).
export function trackArtistPairs(userId: number, tracksIn?: SqlChunk, counting: ArtistCounting = PLAIN_ARTIST_COUNTING): SqlChunk {
  const filters = [
    tracksIn && ((col: CreditColAccessor) => sql`${col('track_id')} IN (${tracksIn})`),
    counting.primaryOnly && ((col: CreditColAccessor) => sql`${col('position')} = 0`),
  ].filter((f): f is (col: CreditColAccessor) => SqlChunk => !!f);
  const credits = filters.length > 0
    ? trackArtistsWhere(userId, col => sql.join(filters.map(f => f(col)), sql` AND `))
    : trackArtistsFor(userId);
  const eid = counting.groupOf ? artistGroupOf(resolvedEntityId('artist'), counting.groupOf) : resolvedEntityId('artist');
  return sql`(
      SELECT DISTINCT ta.track_id, ${eid} as eid
      FROM ${credits} ta
      ${entityMergeJoin('artist', userId)}
    )`;
}

/** Cómo cuenta el eje artista de un top (ArtistAxis de shared, ya cargado): `primaryOnly`
 *  deja sólo los créditos en posición 0; `groupOf` (miembro canónico → clave, ver
 *  artistGroupsFromPairs) pliega cada grupo de relaciones soft en una fila. El DISTINCT de
 *  los pares va DESPUÉS de plegar, así que un tema de dos miembros cuenta una vez para el
 *  grupo. Lo construye artistCounting (relations.ts) */
export interface ArtistCounting {
  primaryOnly: boolean;
  groupOf: ReadonlyMap<string, string> | null;
}

export const PLAIN_ARTIST_COUNTING: ArtistCounting = { primaryOnly: false, groupOf: null };

/** Clave del grupo de artistas de `expr`, o `expr` si no está en ninguno. CASE literal: los
 *  miembros son decenas (54 en prod) y el IN de fuera, que sqlite resuelve con un árbol
 *  efímero, deja a todos los demás pares en una búsqueda. Medido en el top all-time de
 *  prod: 441 → 461ms, lo mismo que un JOIN contra un CTE de VALUES */
export function artistGroupOf(expr: SqlChunk, groupOf: ReadonlyMap<string, string>): SqlChunk {
  if (groupOf.size === 0) return expr;
  const members = [...groupOf.keys()];
  const branches = sql.join(members.map(m => sql`WHEN ${m} THEN ${groupOf.get(m)}`), sql` `);
  return sql`CASE WHEN ${expr} ${idCmp(members)} THEN CASE ${expr} ${branches} END ELSE ${expr} END`;
}

/** Scores por artista resuelto agregando primero por track (ver trackArtistPairs). Cada
 *  columna de `cols` es una expresión POR PLAY sobre `lh`/`t` que se suma; `bucket`
 *  (expresión por play, p. ej. un periodExpr) añade la columna `period` y se agrupa
 *  también por ella. Devuelve un SELECT con [period,] eid y una columna por clave de
 *  `cols`; `where` filtra los plays (además del usuario). Sustituye al DISTINCT por
 *  (artista, play) sobre lh × créditos con el mismo resultado fila a fila. */
export function artistPerTrackScores(userId: number, cols: Record<string, SqlChunk>, opts: { bucket?: SqlChunk; where?: SqlChunk; restrictPairs?: boolean } = {}): SqlChunk {
  const names = Object.keys(cols);
  const perTrack = sql.join(names.map(n => sql`sum(${cols[n]}) as ${sql.raw(n)}`), sql`, `);
  const perArtist = sql.join(names.map(n => sql`sum(pt.${sql.raw(n)}) as ${sql.raw(n)}`), sql`, `);
  const { bucket } = opts;
  return sql`
    SELECT ${bucket ? sql`pt.period, ` : sql``}am.eid, ${perArtist}
    FROM (
      SELECT ${bucket ? sql`${bucket} as period, ` : sql``}lh.track_id, ${perTrack}
      FROM listening_history lh
      JOIN tracks t ON t.spotify_id = lh.track_id
      WHERE lh.user_id = ${userId} ${opts.where ?? sql``}
      GROUP BY ${bucket ? sql`1, 2` : sql`1`}
    ) pt
    JOIN ${trackArtistPairs(userId, opts.restrictPairs
      // ventana acotada: los pares se limitan a sus tracks (la misma ventana, por índice)
      ? sql`SELECT lh.track_id FROM listening_history lh WHERE lh.user_id = ${userId} ${opts.where ?? sql``}`
      : undefined)} am ON am.track_id = pt.track_id
    GROUP BY ${bucket ? sql`pt.period, am.eid` : sql`am.eid`}
    HAVING 1=1 ${hiddenFilter('artist', userId, sql`am.eid`)}`;
}

type CreditCol = 'track_id' | 'artist_id' | 'position';
type CreditColAccessor = (c: CreditCol) => SqlChunk;

/** trackArtistsFor con el filtro metido DENTRO de cada brazo del UNION: la forma para
 *  las subconsultas correladas (`EXISTS (… WHERE ta.track_id = lh.track_id)`), donde el
 *  planner no baja al UNION un término que nombra la fila de fuera y, sin esto, cada
 *  fila rematerializa la tabla entera. `where` recibe un accesor de columna porque los
 *  dos brazos no se llaman igual (`subject_id` es el `track_id` de la corrección). Sin
 *  correcciones es una subconsulta simple sobre la tabla, que SQLite aplana. */
export function trackArtistsWhere(userId: number | null, where: (col: CreditColAccessor) => SqlChunk): SqlChunk {
  const catalog = sql`SELECT ta_w.track_id, ta_w.artist_id, ta_w.position FROM track_artists ta_w
    WHERE ${where(c => sql.raw(`ta_w.${c}`))}`;
  if (userId === null || !hasCreditOverrides(userId, 'track')) return sql`(${catalog})`;
  return sql`(${catalog}
      AND ta_w.track_id NOT IN (SELECT subject_id FROM credit_overrides WHERE user_id = ${userId} AND subject_type = 'track')
    UNION ALL
    SELECT co_w.subject_id, co_w.artist_id, co_w.position FROM credit_overrides co_w
    WHERE co_w.user_id = ${userId} AND co_w.subject_type = 'track'
      AND ${where(c => sql.raw(c === 'track_id' ? 'co_w.subject_id' : `co_w.${c}`))})`;
}

/** Artista principal (posición 0) de UN tema tal como lo ve el usuario, para las
 *  búsquedas correladas por fila ("el artista de esta fila"). NO pasa por
 *  trackArtistsFor a propósito: dentro de una subconsulta correlada el UNION ALL no
 *  recibe el `track_id = <fila>` (sólo baja a sus brazos lo que es constante) y se
 *  rematerializa entero en cada fila —el resumen de perfil pasó de 0.6s a 277s—. Aquí
 *  son dos bajadas de PK: la lista corregida si la hay, si no la del catálogo. */
export function primaryArtistOf(trackExpr: SqlChunk, userId: number | null): SqlChunk {
  const catalog = sql`(SELECT MIN(ta_pa.artist_id) FROM track_artists ta_pa WHERE ta_pa.track_id = ${trackExpr} AND ta_pa.position = 0)`;
  if (userId === null || !hasCreditOverrides(userId, 'track')) return catalog;
  return sql`COALESCE(
    (SELECT co_pa.artist_id FROM credit_overrides co_pa WHERE co_pa.user_id = ${userId} AND co_pa.subject_type = 'track'
     AND co_pa.subject_id = ${trackExpr} AND co_pa.position = 0),
    ${catalog})`;
}

/** Nombre del artista `idExpr` (el complemento de primaryArtistOf en las filas). */
export function artistNameOf(idExpr: SqlChunk): SqlChunk {
  return sql`(SELECT a_nm.name FROM artists a_nm WHERE a_nm.spotify_id = ${idExpr})`;
}

// álbumes con créditos corregidos por el usuario: su lista manda sobre `artist_ids` y
// sobre la heurística de mayoría (ver artistCreditedAlbums)
function albumOverrideIds(userId: number): SqlChunk {
  return sql`(SELECT subject_id FROM credit_overrides WHERE user_id = ${userId} AND subject_type = 'album')`;
}

// --- helpers de SQL dinámico según tipo de entidad ---

export function playDuration(): SqlChunk {
  // tiempo escuchado por play, capado a la duración real del track: ms_played nunca
  // debería superar la longitud del track, así que plays "over-long" (bucles o errores
  // de import) no inflan el total. Si el track no tiene duración válida (<=0), no capar.
  return sql`CASE WHEN t.duration_ms > 0
    THEN MIN(COALESCE(lh.duration_played_ms, t.duration_ms), t.duration_ms)
    ELSE lh.duration_played_ms END`;
}

export function orderByCol(sort: Sort): SqlChunk {
  return sort === 'plays' ? sql`play_count` : sql`total_ms`;
}

/** JOIN chain completo desde listening_history hasta la entidad resuelta, con todos los niveles de merge.
 *  Album:  lh → catálogo del usuario (ax) → canonical track t
 *  Track:  lh → tracks t → track merge (mr_track)
 *  Artist: lh → tracks t → track_artists ta → artist merge (mr_artist)
 *  Tras esto: `t` siempre es el track correcto, y resolvedEntityId/entityGroupCol funcionan para agrupar. */
export function resolvedPlayJoins(entityType: EntityType, userId: number): SqlChunk {
  if (entityType === 'album') return albumAxisJoins(userId);
  if (entityType === 'artist') {
    return sql`JOIN tracks t ON t.spotify_id = lh.track_id
      JOIN ${trackArtistsFor(userId)} ta ON ta.track_id = lh.track_id
      ${entityMergeJoin('artist', userId)}`;
  }
  return sql`JOIN tracks t ON t.spotify_id = lh.track_id
    ${entityMergeJoin('track', userId)}`;
}

/** Artista de una fila del eje álbum: el principal de su lista corregida si el usuario
 *  la corrigió, si no el de posición 0 de sus temas y, si no lo hay, el dueño de la
 *  colección. Un álbum lógico (`collection:N`) SÍ tiene fila en `albums` —de ahí le
 *  vienen nombre, portada y color— pero no tiene temas propios, así que la subconsulta
 *  de siempre devolvía NULL y la fila salía sin artista. */
export function albumArtistId(eidExpr: SqlChunk, userId: number): SqlChunk {
  const override = hasCreditOverrides(userId, 'album')
    ? sql`(SELECT co.artist_id FROM credit_overrides co WHERE co.user_id = ${userId} AND co.subject_type = 'album'
       AND co.subject_id = ${eidExpr} ORDER BY co.position LIMIT 1),`
    : sql``;
  // primer tema del álbum que tenga principal (el JOIN de siempre se saltaba los que no)
  return sql`COALESCE(${override}
    (SELECT pa FROM (SELECT ${primaryArtistOf(sql`t2.spotify_id`, userId)} AS pa FROM tracks t2 WHERE t2.album_id = ${eidExpr})
     WHERE pa IS NOT NULL LIMIT 1),
    (SELECT ac.artist_id FROM album_collections ac WHERE ${COLLECTION_ID_PREFIX} || ac.id = ${eidExpr}))`;
}

export function albumArtistName(eidExpr: SqlChunk, userId: number): SqlChunk {
  return artistNameOf(albumArtistId(eidExpr, userId));
}

/** Sólo plays con fila de álbum — necesario para queries de álbumes, vacío para otros
 *  tipos. Es la fila que rankea, no `t.album_id`: el tema suelto de una colección cuenta
 *  para ella aunque no tenga álbum (los sintéticos sin shell), y uno movido, para el suyo. */
export function albumNullFilter(entityType: EntityType): SqlChunk {
  return entityType === 'album' ? sql`AND ${resolvedEntityId('album')} IS NOT NULL` : sql``;
}

// --- entidades ocultas (hidden_entities): fuera de los rankings, sus plays cuentan igual ---

/** ¿Oculta el usuario algo que afecte al eje `type`? Un álbum oculto arrastra a sus
 *  temas, así que el eje track mira también los álbumes. Misma idea que
 *  hasCreditOverrides: casi nadie oculta nada, y así su SQL —y su plan— es el de siempre.
 *  Bajada de PK por query, sin cache (cada worker tiene su conexión). */
function hasHiddenEntities(userId: number, type: EntityType): boolean {
  const types = type === 'track' ? sql`'track', 'album'` : sql`${type}`;
  return getDb().get(sql`SELECT 1 AS ok FROM hidden_entities WHERE user_id = ${userId} AND hidden_type IN (${types}) LIMIT 1`) !== undefined;
}

/** Ids del eje `type` que el usuario no quiere ver en un ranking. En álbum y artista es
 *  la tabla tal cual (ya guarda el id canónico, que es el que rankea). En track suma los
 *  temas de los álbumes ocultos tal como los ve el usuario (catalog-view.ts): los que
 *  cuentan para ese álbum tras moverlos y mergearlos, y los de una colección oculta
 *  (sus temas sueltos y los de sus álbumes, que el mapa resuelve a la colección). Los
 *  del catálogo sin fila en el mapa se buscan por idx_tracks_album_id. Subconsulta no
 *  correlada: sqlite la materializa una vez. */
function hiddenIdSet(userId: number, type: EntityType): SqlChunk {
  const direct = (t: EntityType) => sql`SELECT hidden_id FROM hidden_entities WHERE user_id = ${userId} AND hidden_type = ${t}`;
  if (type !== 'track') return direct(type);
  ensureTrackAxis(userId);
  return sql`${direct('track')}
    UNION SELECT th.spotify_id FROM tracks th WHERE th.album_id IN (${direct('album')})
      AND th.spotify_id NOT IN (SELECT ax_track FROM user_track_axis WHERE ax_user = ${userId})
    UNION SELECT ax_track FROM user_track_axis WHERE ax_user = ${userId}
      AND (ax_merged IN (${direct('album')}) OR ax_eid IN (${direct('album')}))`;
}

/** `AND <id> NOT IN (ocultos)` para los escaneos de ranking. `idExpr` es la columna de
 *  grupo de la fila (por defecto resolvedEntityId, que exige su entityMergeJoin en el
 *  query); en el eje artista agregado por track es `am.eid`. Va SOLO en lo que ordena
 *  entidades —tops, charts, records, reports, widgets, posiciones—, nunca en las cifras
 *  de una entidad ni en totales: ocultar no borra plays. */
export function hiddenFilter(type: EntityType, userId: number, idExpr: SqlChunk = resolvedEntityId(type)): SqlChunk {
  if (!hasHiddenEntities(userId, type)) return sql``;
  return sql`AND ${idExpr} NOT IN (${hiddenIdSet(userId, type)})`;
}

export function entityGroupCol(entityType: EntityType): SqlChunk {
  return resolvedEntityId(entityType);
}

export function entityWhereCol(entityType: EntityType, id: string, ids?: string[]): SqlChunk {
  if (entityType === 'artist') return sql`ta.artist_id = ${id}`;
  if (entityType === 'track') {
    if (ids && ids.length > 1) {
      const placeholders = sql.join(ids.map(tid => sql`${tid}`), sql`, `);
      return sql`lh.track_id IN (${placeholders})`;
    }
    return sql`lh.track_id = ${id}`;
  }
  // album: el álbum del tema tal como lo ve el usuario (exige albumAxisJoins)
  return sql`${axisAlbum()} ${idCmp(ids && ids.length > 1 ? ids : [id])}`;
}

// comparador = ó IN según cardinalidad, para listas de ids
function idCmp(ids: string[]): SqlChunk {
  if (ids.length === 1) return sql`= ${ids[0]}`;
  return sql`IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)})`;
}

/** Filtro por track_id usando la tabla track_artists — una fila por play,
 *  evita duplicados cuando varias artist_ids de la misma track acaban en el mismo target.
 *  Filtra sobre lh.track_id (no t.spotify_id) para que el planner ataque listening_history
 *  por idx_lh_user_track en vez de escanearla; con el JOIN t.spotify_id = lh.track_id de los
 *  call sites ambas formas son equivalentes. */
// `primaryOnly`: sólo los temas en que alguno de `ids` es el principal (ArtistCounting)
export function tracksWithArtistIn(ids: string[], userId: number, primaryOnly = false): SqlChunk {
  if (primaryOnly) {
    return sql`lh.track_id IN (SELECT DISTINCT ta_sub.track_id FROM ${trackArtistsWhere(userId, col => sql`${col('artist_id')} ${idCmp(ids)} AND ${col('position')} = 0`)} ta_sub)`;
  }
  return sql`lh.track_id IN (SELECT DISTINCT ta_sub.track_id FROM ${trackArtistsFor(userId)} ta_sub WHERE ta_sub.artist_id ${idCmp(ids)})`;
}

/** Predicado driving sobre lh.track_id para las queries de un álbum (albumAxisJoins):
 *  los temas crudos que el usuario ve en esos álbumes (axisAlbumTracks). Es EXACTO, pero
 *  su papel es dar al planner el camino por idx_lh_user_track en vez del scan completo
 *  que provoca el JOIN por COALESCE. */
export function albumPlaysPredicate(albumIds: string[], userId: number): SqlChunk {
  return sql`AND lh.track_id IN ${axisAlbumTracks(userId, albumIds)}`;
}

/** Plays de música publicada en [from, to) (ver shared/music-spans: prefijos de
 *  release_date). La fecha es la del álbum en el que cuenta el track (axisMergedAlbum:
 *  canónico, movido y con sus merges de álbum resueltos —la misma ancla que las décadas
 *  del report—), así que un single plegado en su disco cuenta con la fecha del disco, y
 *  un track que es source de un merge se juzga por su target, no por su álbum propio.
 *  Una colección no tiene fecha: rankea con los plays de los miembros publicados en el
 *  periodo. Es un conjunto EXACTO y va por idx_lh_user_track: top tracks
 *  de toda una década ~210ms en local (349k plays), de un mes ~80ms, la mitad de ellos
 *  en armar el conjunto (barrido de los 23k álbumes). */
export function releasedPlaysPredicate(bounds: ReleaseBounds, userId: number): SqlChunk {
  ensureTrackAxis(userId);
  // un tema sin fila en el mapa es el del catálogo (sin merges ni movimientos): basta con
  // la fecha de su álbum. Los que tienen fila se juzgan por el álbum en el que cuentan
  return sql`AND lh.track_id IN (
    SELECT tr_rs.spotify_id FROM albums al_rs
    JOIN tracks tr_rs ON tr_rs.album_id = al_rs.spotify_id
    WHERE al_rs.release_date >= ${bounds.from} AND al_rs.release_date < ${bounds.to}
      AND tr_rs.spotify_id NOT IN (SELECT ax_track FROM user_track_axis WHERE ax_user = ${userId})
    UNION ALL
    SELECT ax_rs.ax_track FROM user_track_axis ax_rs
    JOIN albums al_rd ON al_rd.spotify_id = ax_rs.ax_merged
    WHERE ax_rs.ax_user = ${userId} AND al_rd.release_date >= ${bounds.from} AND al_rd.release_date < ${bounds.to}
  )`;
}

/** Ídem para artista, en queries que resuelven track merges (el filtro por track_artists
 *  a secas no basta como superset: un source mergeado hacia un track del artista cuenta). */
export function artistPlaysPredicate(artistIds: string[], userId: number): SqlChunk {
  const credits = trackArtistsFor(userId);
  return sql`AND lh.track_id IN (
    SELECT ta_d.track_id FROM ${credits} ta_d WHERE ta_d.artist_id ${idCmp(artistIds)}
    UNION
    SELECT mr_p.source_id FROM merge_rules mr_p JOIN ${credits} ta_p ON ta_p.track_id = mr_p.target_id
    WHERE mr_p.entity_type = 'track' AND mr_p.user_id = ${userId} AND ta_p.artist_id ${idCmp(artistIds)}
  )`;
}

// filtro de usuario para listening_history
export function userFilter(userId: number): SqlChunk {
  return sql`AND lh.user_id = ${userId}`;
}

export function userWhereClause(userId: number): SqlChunk {
  return sql`WHERE lh.user_id = ${userId}`;
}

// desfases de zona precalculados desde aquí: ningún historial llega más atrás
const ZONE_HISTORY_START = Date.UTC(2000, 0, 1);
const MINUTE_MS = 60_000;
// tramos de desfase por zona, hasta el 1 de enero de dentro de dos años (se rehacen al
// cambiar de año). por worker: cada uno construye sus propias queries
const zoneSegmentsMemo = new Map<string, { until: number; segments: ZoneSegment[] }>();

function playZoneSegments(timeZone: string): ZoneSegment[] {
  const until = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1);
  const memo = zoneSegmentsMemo.get(timeZone);
  if (memo?.until === until) return memo.segments;
  const segments = zoneSegments(timeZone, ZONE_HISTORY_START, until);
  zoneSegmentsMemo.set(timeZone, { until, segments });
  return segments;
}

// modificador de las funciones de fecha de sqlite ('+120 minutes', '-300 minutes')
const offsetModifier = (offsetMs: number) => `${offsetMs < 0 ? '-' : '+'}${Math.abs(offsetMs) / MINUTE_MS} minutes`;

/** Argumentos de fecha de sqlite para la hora de pared de un play en la zona del usuario:
 *  `strftime(fmt, ${localPlayedAt(tz)})`, `date(${localPlayedAt(tz)})`. En UTC es la
 *  columna a secas (mismo SQL y mismo plan de siempre); si no, la columna más el
 *  modificador de su desfase, que cambia con el horario de verano: un CASE por tramos
 *  del más reciente al más antiguo, así que un play reciente sale en la primera rama. */
export function localPlayedAt(timeZone: string, col: SqlChunk = sql`lh.played_at`): SqlChunk {
  if (timeZone === UTC_TIME_ZONE) return col;
  const segments = playZoneSegments(timeZone);
  if (segments.every(s => s.offsetMs === 0)) return col;
  const [oldest, ...rest] = segments;
  if (rest.length === 0) return sql`${col}, ${offsetModifier(oldest.offsetMs)}`;
  const branches = rest.reverse().map(s => sql`WHEN ${col} >= ${new Date(s.from).toISOString()} THEN ${offsetModifier(s.offsetMs)}`);
  return sql`${col}, CASE ${sql.join(branches, sql` `)} ELSE ${offsetModifier(oldest.offsetMs)} END`;
}

/** Etiqueta de periodo de un play (YYYY-Www / YYYY-MM / YYYY) en el calendario del
 *  usuario. Espejo de periodForDate (@sis/shared), testeado contra este mismo strftime. */
export function periodExpr(granularity: Granularity, calendar: PeriodCalendar): SqlChunk {
  const at = localPlayedAt(calendar.timeZone);
  if (granularity === 'month') return sql`strftime('%Y-%m', ${at})`;
  if (granularity === 'year') return sql`strftime('%Y', ${at})`;
  return WEEK_START_SHIFT_DAYS[calendar.weekStart] === 0
    ? sql`strftime('%Y-W%W', ${at})`
    : sql`strftime('%Y-W%W', ${at}, ${weekShiftModifier(calendar.weekStart)})`;
}

export function getDateTruncForDays(days: number): SqlChunk {
  if (days > 0 && days <= 30) return sql`date(lh.played_at)`;
  if (days > 0 && days <= 180) return sql`strftime('%Y-W%W', lh.played_at)`;
  return sql`strftime('%Y-%m', lh.played_at)`;
}

export function getPreviousPeriodRangeCustom(startDate: string, endDate: string): { prevStart: string; prevEnd: string } {
  const start = new Date(startDate).getTime();
  const end = new Date(endDate).getTime();
  const span = end - start;
  const prevEnd = new Date(start);
  const prevStart = new Date(start - span);
  return { prevStart: prevStart.toISOString(), prevEnd: prevEnd.toISOString() };
}

// sin inicio pero con fin = all-time hasta ese instante ("as of" de /top): antes el fin
// sin inicio se tiraba en silencio, porque ningún llamador lo mandaba
function rangeCondition(rangeStart: string | null, rangeEnd?: string | null): SqlChunk | null {
  if (rangeStart && rangeEnd) return sql`lh.played_at >= ${rangeStart} AND lh.played_at <= ${rangeEnd}`;
  if (rangeStart) return sql`lh.played_at >= ${rangeStart}`;
  if (rangeEnd) return sql`lh.played_at <= ${rangeEnd}`;
  return null;
}

export function rangeWhere(rangeStart: string | null, rangeEnd?: string | null): SqlChunk {
  const cond = rangeCondition(rangeStart, rangeEnd);
  return cond ? sql`AND ${cond}` : sql``;
}

export function rangeWhereClause(rangeStart: string | null, rangeEnd?: string | null): SqlChunk {
  const cond = rangeCondition(rangeStart, rangeEnd);
  return cond ? sql`WHERE ${cond}` : sql``;
}

/** Construir IN (...) o = para lista de IDs de álbum */
export function albumIdIn(ids: string[], tableAlias = 't'): SqlChunk {
  const col = sql.raw(`${tableAlias}.album_id`);
  if (ids.length === 1) return sql`${col} = ${ids[0]}`;
  const placeholders = sql.join(ids.map(id => sql`${id}`), sql`, `);
  return sql`${col} IN (${placeholders})`;
}

/** Álbumes que son DEL artista: sólo los que se le atribuyen DIRECTAMENTE, por dos vías:
 *
 *  1. **Crédito a nivel de álbum** (`albums.artist_ids`, en cualquier posición): un disco a
 *     dos nombres es de los dos, así que OASIS sale en la página de Bad Bunny y Watch The
 *     Throne en la de Kanye. El crédito a nivel de track NO vale por sí solo: bastaba un tema
 *     suyo para que se colara la recopilación entera (8 Mile, SHADYXV, ED REC Vol.X, Black
 *     Panther, y Curtain Call en la de JAŸ-Z porque lidera un bonus track).
 *  2. **Álbum SIN crédito de álbum + mayoría de lo ingestado.** `artist_ids` tiene tres estados:
 *     un array real, `NULL` (sin enriquecer) y `'[]'` (los sintéticos local:/import:, acuñados
 *     sin créditos); `json_extract(...,'$[0]') IS NULL` cubre los dos últimos de una vez —escrito
 *     como `artist_ids IS NULL` se dejaba fuera justo los mixtapes del usuario—. En prod son
 *     casi sólo sintéticos (bootlegs, leaks, archivos locales), que se acuñan por (artista
 *     principal, álbum): el artista de posición 0 de sus temas ES su atribución. Se exige
 *     mayoría: un invitado liderando un corte es normal en un disco propio (Detroit 2, Big
 *     Sean en 20 de 21), pero en una banda sonora nadie pasa de la mitad (8 Mile, 3 de 13).
 *
 *  Hubo una tercera vía —créditos conocidos que NO lo nombran pero lidera la mayoría de los
 *  temas publicados— y se quitó el 2026-10-14 a petición de Juan: contradecía el crédito de
 *  spotify y, con los merges de artista ya resueltos, casi todo lo que aportaba era basura
 *  (recopilatorios de "Various Artists", Writer's Block de Royce en la página de Eminem). Sus
 *  aciertos legítimos (una entidad duplicada como N.W.A. / N.W.A, una OST acreditada al
 *  estudio) se arreglan con un merge de artista o corrigiendo los créditos del álbum, no
 *  con una heurística. No la vuelvas a meter.
 *
 *  La vía (2) ancla primero en el artista (subquery por `idx_ta_artist_position`) y agrupa
 *  después: agrupar de entrada todos los álbumes candidatos son ~11k por página de artista
 *  y cuesta 80ms en vez de 22ms, trabajo que ni depende del artista.
 *
 *  Por encima de las dos, los **créditos corregidos del usuario**: un álbum cuya lista
 *  corrigió sale de las dos vías y entra sólo por la suya. Es lo que permite QUITAR un
 *  disco de un artista, o PONERLO en uno que spotify no acredita. */
export function artistCreditedAlbums(artistIds: string[], userId: number): SqlChunk {
  const cmp = idCmp(artistIds);
  const credits = trackArtistsFor(userId);
  const overridden = hasCreditOverrides(userId, 'album');
  // conjunto motor de (2): álbumes sin crédito de álbum donde el artista lidera algún tema.
  // el filtro de crédito va aquí y no fuera: todos los temas de un álbum comparten su
  // estado, así que basta con podar la semilla (pequeña, anclada en el artista)
  const ledAlbums = sql`
    SELECT t_s.album_id FROM ${credits} ta_s
    JOIN tracks t_s ON t_s.spotify_id = ta_s.track_id
    JOIN albums a_s ON a_s.spotify_id = t_s.album_id
    WHERE ta_s.artist_id ${cmp} AND ta_s.position = 0 AND json_extract(a_s.artist_ids, '$[0]') IS NULL`;
  const notOverridden = (col: SqlChunk) => overridden ? sql`AND ${col} NOT IN ${albumOverrideIds(userId)}` : sql``;
  const overrideArm = overridden
    ? sql`UNION
    SELECT co_cr.subject_id FROM credit_overrides co_cr
    WHERE co_cr.user_id = ${userId} AND co_cr.subject_type = 'album' AND co_cr.artist_id ${cmp}`
    : sql``;
  return sql`(
    SELECT a_cr.spotify_id FROM albums a_cr, json_each(a_cr.artist_ids) je_cr
    WHERE je_cr.value ${cmp} ${notOverridden(sql`a_cr.spotify_id`)}
    UNION
    SELECT t_cr.album_id FROM tracks t_cr
    JOIN ${credits} ta_cr ON ta_cr.track_id = t_cr.spotify_id AND ta_cr.position = 0
    WHERE t_cr.album_id IN (${ledAlbums}) ${notOverridden(sql`t_cr.album_id`)}
    GROUP BY t_cr.album_id
    HAVING SUM(CASE WHEN ta_cr.artist_id ${cmp} THEN 1 ELSE 0 END) * 2 > COUNT(*)
    ${overrideArm}
  )`;
}
