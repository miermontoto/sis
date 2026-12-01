// report periódico (semana / mes / año cerrados) estilo last.fm: todas las secciones
// de una vez. el periodo se filtra por límites [start, end) —rangos indexados por
// (user_id, played_at)— y no con `periodExpr() = period` como los charts, que obliga
// a un scan completo del historial por query; un report son una docena de ellas.
// todo va en el calendario del usuario, como los charts: los límites son sus
// medianoches y los buckets por día, hora, día de la semana y mes, su hora de pared
// (localPlayedAt). con los límites en UTC, al este de Greenwich el último play del
// periodo salía con fecha del siguiente
import { sql } from 'drizzle-orm';
import type {
  Granularity, PeriodCalendar, RankingMetric, ListeningTimeItem,
  TopArtistItem, TopAlbumItem, TopTrackItem,
  ReportResponse, ReportSummary, ReportFacts, ReportGenre, ReportDecade, ReportDiscovery,
  ReportDiscoveryStat, ReportNewPick, ReportMonth, ReportEntityRef, ReportPlayRef,
} from '@sis/shared';
import {
  periodBounds, adjacentPeriod, isClosedPeriod, COLLECTION_ID_PREFIX,
  REPORT_TOP_LIMIT, REPORT_GENRES_LIMIT, REPORT_GENRES_PREV_LIMIT,
} from '@sis/shared';
import type { Db, SqlChunk, AggregateRow, EntityType } from './helpers.js';
import { playDuration, resolvedEntityId, entityMergeJoin, trackJoinResolvingMerges, trackArtistsFor, trackArtistsWhere, localPlayedAt, hiddenFilter } from './helpers.js';
import { getTopEntities, getPrevPeriodEntities, getGlobalSeries } from './entity.js';
import { getChartPeaks } from './charts.js';
import { getTopGenres } from './inline.js';
import { getProfileSummary } from './social.js';
import { formatTopTrackRows, formatTopArtistRow, formatTopAlbumRow, lookupArtist, lookupAlbum } from './formatters.js';
import { getAlbumArtists } from './album.js';
import { enrichTracksBatch } from './track.js';

const DAY_MS = 86_400_000;
const HOURS_PER_DAY = 24;
const DAYS_PER_WEEK = 7;
const DECADE_YEARS = 10;
const PCT = 100;
// release_date puede ser 'YYYY', 'YYYY-MM' o 'YYYY-MM-DD': el año son sus 4 primeros chars
const RELEASE_YEAR_CHARS = 4;

type Sort = RankingMetric;

interface PrevRank { previousRank: number | null; rankChange: number | null; isNew: boolean }

// los helpers de rango existentes cierran con `<=`: el instante justo antes del
// inicio del periodo siguiente equivale al `<` de los límites del periodo
const inclusiveEnd = (end: string) => new Date(Date.parse(end) - 1).toISOString();

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (part: number, total: number) => total > 0 ? round1((part / total) * PCT) : 0;

function periodWhere(userId: number, start: string, end: string): SqlChunk {
  return sql`lh.user_id = ${userId} AND lh.played_at >= ${start} AND lh.played_at < ${end}`;
}

// cambio de puesto respecto al periodo anterior, mismo contrato que los top-* de /stats
function prevRankFields(prevIds: string[] | null, id: string, rank: number): PrevRank {
  if (!prevIds) return { previousRank: null, rankChange: null, isNew: false };
  const idx = prevIds.indexOf(id);
  const previousRank = idx < 0 ? null : idx + 1;
  return { previousRank, rankChange: previousRank === null ? null : previousRank - rank, isNew: previousRank === null };
}

function toSummary(row: ReturnType<typeof getProfileSummary>, activeDays: number, start: string, end: string): ReportSummary {
  return {
    plays: row.play_count,
    totalMs: row.total_ms,
    distinctArtists: row.distinct_artists,
    distinctTracks: row.distinct_tracks,
    distinctAlbums: row.distinct_albums,
    activeDays,
    days: Math.round((Date.parse(end) - Date.parse(start)) / DAY_MS),
  };
}

function activeDayCount(db: Db, userId: number, start: string, end: string, timeZone: string): number {
  const row = db.get(sql`
    SELECT count(DISTINCT date(${localPlayedAt(timeZone)})) AS c FROM listening_history lh WHERE ${periodWhere(userId, start, end)}
  `) as { c: number } | undefined;
  return row?.c ?? 0;
}

// --- reloj y días de la semana ---

// plays por hora local (24 posiciones)
function getClock(db: Db, userId: number, start: string, end: string, timeZone: string): number[] {
  const rows = db.all(sql`
    SELECT cast(strftime('%H', ${localPlayedAt(timeZone)}) AS integer) AS hour, count(*) AS c
    FROM listening_history lh
    WHERE ${periodWhere(userId, start, end)}
    GROUP BY hour
  `) as { hour: number; c: number }[];
  const clock = new Array<number>(HOURS_PER_DAY).fill(0);
  rows.forEach(r => { clock[r.hour] = r.c; });
  return clock;
}

function getWeekdays(db: Db, userId: number, start: string, end: string, timeZone: string): number[] {
  const rows = db.all(sql`
    SELECT cast(strftime('%w', ${localPlayedAt(timeZone)}) AS integer) AS dow, count(*) AS c
    FROM listening_history lh
    WHERE ${periodWhere(userId, start, end)}
    GROUP BY dow
  `) as { dow: number; c: number }[];
  const days = new Array<number>(DAYS_PER_WEEK).fill(0);
  rows.forEach(r => { days[r.dow] = r.c; });
  return days;
}

// --- quick facts ---

function edgePlay(db: Db, userId: number, start: string, end: string, edge: 'first' | 'last'): { track_id: string; played_at: string } | undefined {
  const order = edge === 'first' ? sql`ASC` : sql`DESC`;
  return db.get(sql`
    SELECT lh.track_id, lh.played_at FROM listening_history lh
    WHERE ${periodWhere(userId, start, end)}
    ORDER BY lh.played_at ${order}
    LIMIT 1
  `) as { track_id: string; played_at: string } | undefined;
}

// racha más larga de días consecutivos con plays, sobre la serie diaria (días locales)
function longestStreak(daily: ListeningTimeItem[]): number {
  let best = 0;
  let run = 0;
  let prevDay = Number.NaN;
  for (const d of daily) {
    const day = Date.parse(d.period) / DAY_MS;
    run = day === prevDay + 1 ? run + 1 : 1;
    prevDay = day;
    if (run > best) best = run;
  }
  return best;
}

function buildFacts(db: Db, userId: number, start: string, end: string, daily: ListeningTimeItem[], clock: number[], summary: ReportSummary, topTrack: TopTrackItem | undefined): ReportFacts {
  const busiest = daily.reduce<ListeningTimeItem | null>((acc, d) => (!acc || d.play_count > acc.play_count ? d : acc), null);
  const maxHour = Math.max(...clock);
  const first = edgePlay(db, userId, start, end, 'first');
  const last = edgePlay(db, userId, start, end, 'last');
  const tracks = enrichTracksBatch(db, [first?.track_id, last?.track_id].filter((id): id is string => !!id), userId);
  const toRef = (row: { track_id: string; played_at: string } | undefined): ReportPlayRef | null =>
    row ? { playedAt: row.played_at, track: tracks.get(row.track_id) ?? null } : null;

  return {
    busiestDay: busiest ? { date: busiest.period, plays: busiest.play_count, totalMs: busiest.total_ms } : null,
    busiestHour: maxHour > 0 ? clock.indexOf(maxHour) : null,
    longestStreak: longestStreak(daily),
    firstPlay: toRef(first),
    lastPlay: toRef(last),
    topTrackShare: topTrack ? pct(topTrack.playCount, summary.plays) : 0,
  };
}

// --- tops con cambio de puesto ---

// NEW / RE con la misma regla que la página de charts: el cambio de puesto sale del
// top 200 del periodo anterior, y para lo que no estaba ahí el escaneo de peaks de
// los charts (getChartPeaks) decide si ya había pasado por el chart (RE) o no (NEW).
// Cuesta ~1-2 s por tipo, que absorbe la cache pre-horneada
function topWithChanges<T extends object>(rows: AggregateRow[], formatted: T[], prevIds: string[] | null, peaks: Record<string, { isReentry: boolean }>) {
  return formatted.map((item, i) => {
    const id = rows[i].entity_id;
    const { previousRank, rankChange } = prevRankFields(prevIds, id, i + 1);
    const isReentry = previousRank === null && (peaks[id]?.isReentry ?? false);
    return { ...item, previousRank, rankChange, isReentry, isNew: prevIds !== null && previousRank === null && !isReentry };
  });
}

function getTops(db: Db, userId: number, granularity: Granularity, period: string, calendar: PeriodCalendar, start: string, end: string, prev: { start: string; end: string } | null, sort: Sort) {
  const endIncl = inclusiveEnd(end);
  const prevIds = (type: 'artist' | 'album' | 'track') =>
    prev ? getPrevPeriodEntities(db, type, prev.start, prev.end, sort, userId).map(r => r.entity_id) : null;
  const peaks = (type: 'artist' | 'album' | 'track', rows: AggregateRow[]) =>
    getChartPeaks(db, type, granularity, calendar, period, sort, userId, rows.map(r => r.entity_id));

  const artistRows = getTopEntities(db, 'artist', start, sort, REPORT_TOP_LIMIT, endIncl, userId);
  const albumRows = getTopEntities(db, 'album', start, sort, REPORT_TOP_LIMIT, endIncl, userId);
  const trackRows = getTopEntities(db, 'track', start, sort, REPORT_TOP_LIMIT, endIncl, userId);

  return {
    artists: topWithChanges(artistRows, artistRows.map(r => formatTopArtistRow(db, r)), prevIds('artist'), peaks('artist', artistRows)) as TopArtistItem[],
    // los álbumes llevan sus artistas: la fila los muestra bajo el nombre, como los temas
    albums: topWithChanges(albumRows, albumRows.map(r => formatTopAlbumRow(db, r, userId)), prevIds('album'), peaks('album', albumRows)) as TopAlbumItem[],
    tracks: topWithChanges(trackRows, formatTopTrackRows(db, trackRows, userId), prevIds('track'), peaks('track', trackRows)) as TopTrackItem[],
  };
}

// --- géneros ---

function getGenres(db: Db, userId: number, start: string, end: string, prev: { start: string; end: string } | null, totalPlays: number): ReportGenre[] {
  const rows = getTopGenres(db, start, inclusiveEnd(end), REPORT_GENRES_LIMIT, userId);
  const prevGenres = prev ? getTopGenres(db, prev.start, inclusiveEnd(prev.end), REPORT_GENRES_PREV_LIMIT, userId).map(g => g.genre) : null;
  return rows.map((g, i) => {
    const { rankChange, isNew } = prevRankFields(prevGenres, g.genre, i + 1);
    return { genre: g.genre, plays: g.play_count, pct: pct(g.play_count, totalPlays), rankChange, isNew };
  });
}

// % de plays con algún artista (resuelto) que tiene géneros: la base real del top de géneros
function genreCoverage(db: Db, userId: number, start: string, end: string, totalPlays: number): number {
  const row = db.get(sql`
    SELECT count(*) AS c FROM listening_history lh
    WHERE ${periodWhere(userId, start, end)} AND EXISTS (
      SELECT 1 FROM ${trackArtistsWhere(userId, col => sql`${col('track_id')} = lh.track_id`)} ta
      LEFT JOIN merge_rules mr_artist ON mr_artist.entity_type = 'artist' AND mr_artist.source_id = ta.artist_id AND mr_artist.user_id = ${userId}
      JOIN artists a ON a.spotify_id = COALESCE(mr_artist.target_id, ta.artist_id)
      WHERE json_array_length(a.genres) > 0
    )
  `) as { c: number } | undefined;
  return pct(row?.c ?? 0, totalPlays);
}

// --- décadas ---

// año de lanzamiento del álbum resuelto (merges de track y de álbum) truncado a década.
// los enteros van en crudo: como parámetros better-sqlite3 los liga como REAL y la
// división deja de ser entera (cada año salía como su propia "década")
const decadeExpr = sql`(cast(substr(al.release_date, 1, ${sql.raw(String(RELEASE_YEAR_CHARS))}) AS integer) / ${sql.raw(String(DECADE_YEARS))}) * ${sql.raw(String(DECADE_YEARS))}`;

// OJO: aquí se une el álbum REAL (el resuelto de merges), no resolvedEntityId('album'),
// que desde los álbumes lógicos puede devolver una clave `collection:N`. Esta sección
// necesita la fecha de lanzamiento del disco que sonó: una colección no tiene una, y
// agrupar por ella dejaría fuera de las décadas todos los plays que agrega.
function albumJoins(userId: number): SqlChunk {
  return sql`${trackJoinResolvingMerges(userId)} ${entityMergeJoin('album', userId)}
    JOIN albums al ON al.spotify_id = COALESCE(mr_album.target_id, t.album_id)`;
}

function getDecades(db: Db, userId: number, start: string, end: string, totalPlays: number): ReportDecade[] {
  const totals = db.all(sql`
    SELECT ${decadeExpr} AS decade, count(*) AS plays
    FROM listening_history lh
    ${albumJoins(userId)}
    WHERE ${periodWhere(userId, start, end)} AND length(al.release_date) >= ${RELEASE_YEAR_CHARS}
    GROUP BY decade
    HAVING decade > 0
    ORDER BY decade
  `) as { decade: number; plays: number }[];
  if (totals.length === 0) return [];

  // artista principal más oído dentro de cada década, solo para la etiqueta de la barra:
  // el total de la década sale de la query de arriba, sin el join de artistas
  const leaders = db.all(sql`
    WITH d AS (
      SELECT ${decadeExpr} AS decade, ${resolvedEntityId('artist')} AS artist_id, count(*) AS plays
      FROM listening_history lh
      ${albumJoins(userId)}
      JOIN ${trackArtistsFor(userId)} ta ON ta.track_id = t.spotify_id AND ta.position = 0
      ${entityMergeJoin('artist', userId)}
      WHERE ${periodWhere(userId, start, end)} AND length(al.release_date) >= ${RELEASE_YEAR_CHARS}
      GROUP BY 1, 2
      HAVING 1=1 ${hiddenFilter('artist', userId)}
    )
    SELECT decade, artist_id FROM (
      SELECT d.*, row_number() OVER (PARTITION BY decade ORDER BY plays DESC, artist_id) AS rn FROM d
    ) WHERE rn = 1
  `) as { decade: number; artist_id: string }[];
  const leaderByDecade = new Map(leaders.map(l => [l.decade, l.artist_id]));

  return totals.map(t => ({
    decade: t.decade,
    plays: t.plays,
    pct: pct(t.plays, totalPlays),
    topArtist: artistRef(db, leaderByDecade.get(t.decade)),
  }));
}

function artistRef(db: Db, id: string | undefined): ReportEntityRef | null {
  if (!id) return null;
  const a = lookupArtist(db, id);
  return a ? { id, name: a.name, imageUrl: a.imageUrl } : null;
}

// --- discovery: "nuevo para ti" = primer play de la historia dentro del periodo ---
// (los GROUP BY de las CTEs van por ordinal: un alias como `id` o `artist_id` se
// resuelve antes contra las columnas de merge_rules / track_artists que contra el alias)

// ids de la entidad y de los sources que se han mergeado en ella
function mergeGroup(type: 'artist' | 'album' | 'track', userId: number, idCol: SqlChunk): SqlChunk {
  return sql`SELECT ${idCol} UNION SELECT mr.source_id FROM merge_rules mr WHERE mr.entity_type = ${type} AND mr.user_id = ${userId} AND mr.target_id = ${idCol}`;
}

// NOT EXISTS sobre (user_id, track_id, played_at): un probe indexado por entidad del
// periodo en vez de un MIN(played_at) por entidad sobre el historial entero
function noPlayBefore(userId: number, start: string, trackIds: SqlChunk): SqlChunk {
  return sql`NOT EXISTS (
    SELECT 1 FROM listening_history lh2
    WHERE lh2.user_id = ${userId} AND lh2.played_at < ${start} AND lh2.track_id IN (${trackIds})
  )`;
}

interface DiscoveryTotals { total: number; new_count: number; total_plays: number; new_plays: number }
// estreno más escuchado del tipo según la métrica del usuario (null sin estrenos)
interface DiscoveryTop { top_id: string | null; top_plays: number | null; top_ms: number | null }

function toDiscoveryStat(t: DiscoveryTotals | undefined): ReportDiscoveryStat {
  const total = t?.total ?? 0;
  const newCount = t?.new_count ?? 0;
  const newPlays = t?.new_plays ?? 0;
  return { newCount, totalCount: total, pct: pct(newCount, total), newPlays, playsPct: pct(newPlays, t?.total_plays ?? 0) };
}

const metricCol = (sort: Sort) => sort === 'plays' ? sql`plays` : sql`total_ms`;

// totales del tipo y su estreno más escuchado en una pasada: la CTE con el probe se
// materializa y los escalares del top leen de ella en vez de repetir el probe
// `hidden` (hiddenFilter sobre `id`) sólo acota el estreno destacado: los totales son
// cifras del periodo y ocultar no borra plays
function discoveryTotals(db: Db, period: SqlChunk, isNew: SqlChunk, sort: Sort, hidden: SqlChunk): (DiscoveryTotals & DiscoveryTop) | undefined {
  const top = (col: SqlChunk) => sql`(SELECT ${col} FROM q WHERE is_new ${hidden} ORDER BY ${metricCol(sort)} DESC, id LIMIT 1)`;
  return db.get(sql`
    WITH p AS (${period}),
    q AS MATERIALIZED (SELECT p.id, p.plays, p.total_ms, ${isNew} AS is_new FROM p)
    SELECT count(*) AS total, sum(is_new) AS new_count, sum(plays) AS total_plays,
      sum(CASE WHEN is_new THEN plays ELSE 0 END) AS new_plays,
      ${top(sql`id`)} AS top_id, ${top(sql`plays`)} AS top_plays, ${top(sql`total_ms`)} AS top_ms
    FROM q
  `) as (DiscoveryTotals & DiscoveryTop) | undefined;
}

// entidades del periodo (`p`: id, plays, total_ms) y el probe que dice si cada una
// se estrena en él. Lo comparten los totales del report y la lista de estrenos del
// widget del dashboard (getNewEntities)
interface DiscoveryParts { period: SqlChunk; isNew: SqlChunk }

function trackDiscoveryParts(userId: number, start: string, end: string): DiscoveryParts {
  const period = sql`
    SELECT ${resolvedEntityId('track')} AS id, count(*) AS plays, sum(${playDuration()}) AS total_ms
    FROM listening_history lh
    JOIN tracks t ON t.spotify_id = lh.track_id
    ${entityMergeJoin('track', userId)}
    WHERE ${periodWhere(userId, start, end)}
    GROUP BY 1`;
  return { period, isNew: noPlayBefore(userId, start, mergeGroup('track', userId, sql`p.id`)) };
}

function trackDiscovery(db: Db, userId: number, start: string, end: string, sort: Sort) {
  const { period, isNew } = trackDiscoveryParts(userId, start, end);
  return discoveryTotals(db, period, isNew, sort, hiddenFilter('track', userId, sql`id`));
}

function albumDiscoveryParts(userId: number, start: string, end: string): DiscoveryParts {
  // tracks del grupo de álbumes (idx_tracks_album_id). los sources de merges de track
  // quedan fuera a propósito: incluirlos obliga a un join merge_rules × tracks por
  // álbum del periodo (5s en un año) para cubrir el caso de un álbum cuyos únicos
  // plays previos fueran de tracks luego mergeados
  // el id del periodo puede ser una colección: su grupo son los álbumes miembro (y sus
  // temas sueltos aparte). Sin esto, `noPlayBefore` no encontraba ningún track suyo y
  // TODA colección se estrenaba cada periodo
  const collectionAlbums = sql`SELECT acm.member_id FROM album_collection_members acm
    WHERE acm.user_id = ${userId} AND acm.member_type = 'album' AND ${COLLECTION_ID_PREFIX} || acm.collection_id = p.id`;
  const collectionTracks = sql`SELECT acm.member_id FROM album_collection_members acm
    WHERE acm.user_id = ${userId} AND acm.member_type = 'track' AND ${COLLECTION_ID_PREFIX} || acm.collection_id = p.id`;
  const albumTracks = sql`SELECT tr.spotify_id FROM tracks tr
    WHERE tr.album_id IN (${mergeGroup('album', userId, sql`p.id`)} UNION ${collectionAlbums})
    UNION ${collectionTracks}`;
  const period = sql`
    SELECT ${resolvedEntityId('album')} AS id, count(*) AS plays, sum(${playDuration()}) AS total_ms
    FROM listening_history lh ${trackJoinResolvingMerges(userId)} ${entityMergeJoin('album', userId)}
    WHERE ${periodWhere(userId, start, end)} AND t.album_id IS NOT NULL
    GROUP BY 1`;
  return { period, isNew: noPlayBefore(userId, start, albumTracks) };
}

function albumDiscovery(db: Db, userId: number, start: string, end: string, sort: Sort) {
  const { period, isNew } = albumDiscoveryParts(userId, start, end);
  return discoveryTotals(db, period, isNew, sort, hiddenFilter('album', userId, sql`id`));
}

// los artistas vuelven fila a fila (agregado por track + expansión a artista resuelto,
// como topArtistsAggregate); totales y estreno se sacan en memoria
type ArtistDiscoveryRow = { id: string; plays: number; total_ms: number; is_new: number; hidden: number };

function artistDiscoveryRows(db: Db, userId: number, start: string, end: string, sort: Sort): ArtistDiscoveryRow[] {
  const artistTracks = sql`
    SELECT ta2.track_id FROM ${trackArtistsWhere(userId, col => sql`${col('artist_id')} IN (${mergeGroup('artist', userId, sql`p.id`)})`)} ta2`;
  return db.all(sql`
    WITH p AS (
      SELECT am.artist_id AS id, sum(pt.cnt) AS plays, sum(pt.ms) AS total_ms
      FROM (
        SELECT lh.track_id, count(*) AS cnt, sum(${playDuration()}) AS ms
        FROM listening_history lh
        JOIN tracks t ON t.spotify_id = lh.track_id
        WHERE ${periodWhere(userId, start, end)}
        GROUP BY lh.track_id
      ) pt
      JOIN (
        SELECT DISTINCT ta.track_id, ${resolvedEntityId('artist')} AS artist_id
        FROM ${trackArtistsFor(userId)} ta ${entityMergeJoin('artist', userId)}
      ) am ON am.track_id = pt.track_id
      GROUP BY am.artist_id
    )
    SELECT p.id, p.plays, p.total_ms, ${noPlayBefore(userId, start, artistTracks)} AS is_new,
      CASE WHEN 1=1 ${hiddenFilter('artist', userId, sql`p.id`)} THEN 0 ELSE 1 END AS hidden
    FROM p
    ORDER BY ${sort === 'plays' ? sql`p.plays` : sql`p.total_ms`} DESC, p.id
  `) as ArtistDiscoveryRow[];
}

function artistDiscovery(db: Db, userId: number, start: string, end: string, sort: Sort) {
  const rows = artistDiscoveryRows(db, userId, start, end, sort);
  const totals = rows.reduce<DiscoveryTotals>((acc, r) => ({
    total: acc.total + 1,
    new_count: acc.new_count + r.is_new,
    total_plays: acc.total_plays + r.plays,
    new_plays: acc.new_plays + (r.is_new ? r.plays : 0),
  }), { total: 0, new_count: 0, total_plays: 0, new_plays: 0 });

  return { totals, top: rows.find(r => r.is_new && !r.hidden) ?? null };
}

/** Estrenos de [start, end): entidades del rango sin ningún play anterior a `start`,
 *  ordenadas por la métrica, en la forma de los top-* para reutilizar sus formateadores.
 *  Es la misma definición de "nuevo" que la sección discovery del report. */
export function getNewEntities(db: Db, entityType: EntityType, userId: number, start: string, end: string, sort: Sort, limit: number): AggregateRow[] {
  if (entityType === 'artist') {
    return artistDiscoveryRows(db, userId, start, end, sort)
      .filter(r => r.is_new && !r.hidden)
      .slice(0, limit)
      .map(r => ({ entity_id: r.id, play_count: r.plays, total_ms: r.total_ms }));
  }
  const { period, isNew } = entityType === 'track' ? trackDiscoveryParts(userId, start, end) : albumDiscoveryParts(userId, start, end);
  return db.all(sql`
    WITH p AS (${period}),
    q AS MATERIALIZED (SELECT p.id, p.plays, p.total_ms, ${isNew} AS is_new FROM p)
    SELECT id AS entity_id, plays AS play_count, total_ms
    FROM q WHERE is_new ${hiddenFilter(entityType, userId, sql`id`)}
    ORDER BY ${metricCol(sort)} DESC, id
    LIMIT ${limit}
  `) as AggregateRow[];
}

const newPick = (ref: ReportEntityRef | null, plays: number, totalMs: number, artists?: { id: string; name: string }[]): ReportNewPick | null =>
  ref ? { ...ref, plays, totalMs, artists } : null;

const albumArtistRefs = (db: Db, albumId: string, userId: number) => getAlbumArtists(db, albumId, undefined, userId).map(a => ({ id: a.artist_id, name: a.name }));

function albumPick(db: Db, t: DiscoveryTop | undefined, userId: number): ReportNewPick | null {
  if (!t?.top_id) return null;
  const album = lookupAlbum(db, t.top_id);
  if (!album) return null;
  const artists = albumArtistRefs(db, t.top_id, userId);
  return newPick({ id: t.top_id, name: album.name, imageUrl: album.imageUrl }, t.top_plays ?? 0, t.top_ms ?? 0, artists);
}

function trackPick(db: Db, t: DiscoveryTop | undefined, userId: number): ReportNewPick | null {
  if (!t?.top_id) return null;
  const track = enrichTracksBatch(db, [t.top_id], userId).get(t.top_id);
  if (!track) return null;
  return newPick({ id: t.top_id, name: track.name, imageUrl: track.album?.imageUrl ?? null }, t.top_plays ?? 0, t.top_ms ?? 0, track.artists.map(a => ({ id: a.id, name: a.name })));
}

function getDiscovery(db: Db, userId: number, start: string, end: string, sort: Sort): ReportDiscovery {
  const artists = artistDiscovery(db, userId, start, end, sort);
  const albums = albumDiscovery(db, userId, start, end, sort);
  const tracks = trackDiscovery(db, userId, start, end, sort);
  return {
    artists: toDiscoveryStat(artists.totals),
    albums: toDiscoveryStat(albums),
    tracks: toDiscoveryStat(tracks),
    topNew: {
      artist: artists.top ? newPick(artistRef(db, artists.top.id), artists.top.plays, artists.top.total_ms) : null,
      album: albumPick(db, albums, userId),
      track: trackPick(db, tracks, userId),
    },
  };
}

// --- extras del report anual: líder de cada mes ---

function monthlyLeaders(db: Db, userId: number, start: string, end: string, timeZone: string, sort: Sort, type: 'artist' | 'track'): Map<string, string> {
  const metric = sort === 'plays' ? sql`count(*)` : sql`sum(${playDuration()})`;
  const joins = type === 'artist'
    ? sql`JOIN tracks t ON t.spotify_id = lh.track_id JOIN ${trackArtistsFor(userId)} ta ON ta.track_id = lh.track_id AND ta.position = 0 ${entityMergeJoin('artist', userId)}`
    : sql`JOIN tracks t ON t.spotify_id = lh.track_id ${entityMergeJoin('track', userId)}`;
  const rows = db.all(sql`
    WITH m AS (
      SELECT strftime('%Y-%m', ${localPlayedAt(timeZone)}) AS month, ${resolvedEntityId(type)} AS id, ${metric} AS val
      FROM listening_history lh ${joins}
      WHERE ${periodWhere(userId, start, end)}
      GROUP BY 1, 2
      HAVING 1=1 ${hiddenFilter(type, userId)}
    )
    SELECT month, id FROM (
      SELECT m.*, row_number() OVER (PARTITION BY month ORDER BY val DESC, id) AS rn FROM m
    ) WHERE rn = 1
  `) as { month: string; id: string }[];
  return new Map(rows.map(r => [r.month, r.id]));
}

function getMonths(db: Db, userId: number, start: string, end: string, timeZone: string, sort: Sort): ReportMonth[] {
  const series = getGlobalSeries(db, start, 'month', inclusiveEnd(end), userId, timeZone);
  const artistByMonth = monthlyLeaders(db, userId, start, end, timeZone, sort, 'artist');
  const trackByMonth = monthlyLeaders(db, userId, start, end, timeZone, sort, 'track');
  const tracks = enrichTracksBatch(db, [...trackByMonth.values()], userId);
  return series.map(s => ({
    month: s.period,
    plays: s.play_count,
    totalMs: s.total_ms,
    topArtist: artistRef(db, artistByMonth.get(s.period)),
    topTrack: tracks.get(trackByMonth.get(s.period) ?? '') ?? null,
  }));
}

// --- ensamblado ---

function firstPlayedAt(db: Db, userId: number): string | null {
  const row = db.get(sql`SELECT min(played_at) AS first FROM listening_history WHERE user_id = ${userId}`) as { first: string | null } | undefined;
  return row?.first ?? null;
}

/** Report completo de un periodo cerrado en el calendario del usuario. null si la
 *  etiqueta no existe en el calendario. */
export function getReport(db: Db, userId: number, granularity: Granularity, period: string, calendar: PeriodCalendar, sort: Sort): ReportResponse | null {
  const { weekStart, timeZone } = calendar;
  const bounds = periodBounds(period, granularity, weekStart, timeZone);
  if (!bounds) return null;
  const { start, end } = bounds;

  // periodo anterior solo si el usuario ya tenía historial entonces; siguiente solo si ya cerró
  const prevLabel = adjacentPeriod(period, granularity, weekStart, -1);
  const prevBounds = prevLabel ? periodBounds(prevLabel, granularity, weekStart, timeZone) : null;
  const first = firstPlayedAt(db, userId);
  const prev = prevBounds && first && prevBounds.end > first ? prevBounds : null;
  const nextLabel = adjacentPeriod(period, granularity, weekStart, 1);
  const next = nextLabel && isClosedPeriod(nextLabel, granularity, weekStart, timeZone) ? nextLabel : null;

  const daily = getGlobalSeries(db, start, 'day', inclusiveEnd(end), userId, timeZone);
  const summary = toSummary(getProfileSummary(db, userId, start, inclusiveEnd(end)), daily.length, start, end);
  const previous = prev
    ? toSummary(getProfileSummary(db, userId, prev.start, inclusiveEnd(prev.end)), activeDayCount(db, userId, prev.start, prev.end, timeZone), prev.start, prev.end)
    : null;

  const clock = getClock(db, userId, start, end, timeZone);
  const top = getTops(db, userId, granularity, period, calendar, start, end, prev, sort);

  return {
    period: { granularity, period, start, end, prev: prev ? prevLabel : null, next },
    summary,
    previous,
    facts: buildFacts(db, userId, start, end, daily, clock, summary, top.tracks[0]),
    series: granularity === 'year' ? getGlobalSeries(db, start, 'month', inclusiveEnd(end), userId, timeZone) : daily,
    clock,
    weekdays: getWeekdays(db, userId, start, end, timeZone),
    top,
    genres: getGenres(db, userId, start, end, prev, summary.plays),
    genreCoveragePct: genreCoverage(db, userId, start, end, summary.plays),
    decades: getDecades(db, userId, start, end, summary.plays),
    discovery: getDiscovery(db, userId, start, end, sort),
    months: granularity === 'year' ? getMonths(db, userId, start, end, timeZone, sort) : null,
    milestones: [],
  };
}
