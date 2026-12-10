import { sql } from 'drizzle-orm';
import type { Db, EntityType, Sort, StatsRow, AggregateRow, SeriesRow, RecentPlayRow, SqlChunk, ArtistCounting } from './helpers.js';
import { entityGroupCol, entityWhereCol, rangeWhere, orderByCol, getDateTrunc, getDateTruncForDays, resolvedEntityId, userFilter, tracksWithArtistIn, albumPlaysPredicate, releasedPlaysPredicate, resolvedPlayJoins, albumNullFilter, hiddenFilter, albumAxisJoins, axisAlbum, axisMergedAlbum, axisAlbumTracks, playDuration, trackArtistPairs, localPlayedAt } from './helpers.js';
import type { TimeRange } from '../../constants.js';
import { resolveEntityIds } from './merge.js';
import { getCollectionSeries } from './collections.js';
import { artistCounting, getArtistGroups } from './relations.js';
import { parseCollectionKey, isArtistGroupKey, UTC_TIME_ZONE, type HistorySource, type ReleaseBounds, type ArtistAxis, type ArtistGroups } from '@sis/shared';

/** Stats agregados para cualquier entidad. Para álbumes y artistas, pasar IDs pre-resueltos. */
export function getEntityStats(db: Db, entityType: EntityType, entityId: string, rangeStart: string | null, rangeEnd: string | null | undefined, entityIds: string[] | undefined, userId: number): StatsRow {
  const wr = rangeWhere(rangeStart, rangeEnd);
  const uf = userFilter(userId);

  if (entityType === 'artist') {
    const ids = entityIds ?? [entityId];
    return db.all(sql`
      SELECT count(*) as play_count, coalesce(sum(${playDuration()}), 0) as total_ms,
             min(lh.played_at) as first_played, max(lh.played_at) as last_played
      FROM listening_history lh
      JOIN tracks t ON t.spotify_id = lh.track_id
      WHERE ${tracksWithArtistIn(ids, userId)} ${wr} ${uf}
    `)[0] as StatsRow;
  }

  // album ó track: resolvedPlayJoins resuelve track merges para álbumes automáticamente.
  // para álbum, el predicado driving evita el scan completo que provoca el JOIN por COALESCE
  const where = entityWhereCol(entityType, entityId, entityIds);
  const drive = entityType === 'album' ? albumPlaysPredicate(entityIds ?? [entityId], userId) : sql``;
  return db.all(sql`
    SELECT count(*) as play_count, coalesce(sum(${playDuration()}), 0) as total_ms,
           min(lh.played_at) as first_played, max(lh.played_at) as last_played
    FROM listening_history lh
    ${resolvedPlayJoins(entityType, userId)}
    WHERE ${where} ${wr} ${uf} ${drive}
  `)[0] as StatsRow;
}

/** Plays de cada tema contados como en su ficha (el id más los alias que tiene
 *  mergeados): la cola de now playing los enseña junto a cada tema que viene. Pocos
 *  ids (la cola va topada) y cada cuenta va por idx_lh_user_track */
export function getTrackPlayCounts(db: Db, trackIds: string[], userId: number): Record<string, number> {
  return Object.fromEntries(trackIds.map(id => [
    id,
    getEntityStats(db, 'track', id, null, null, resolveEntityIds(db, 'track', id, userId), userId).play_count,
  ]));
}

/** Agregación de top artistas: pre-agrega por track (una pasada sobre el historial) y expande
 *  al set dedupeado de (track, artista resuelto). Equivale al DISTINCT (artista, play) sobre el
 *  producto lh × track_artists — que un mismo play cuente una sola vez por artista aunque dos
 *  créditos del track resuelvan al mismo target — pero sin materializar ese producto (~3x menos
 *  coste en rangos largos). `counting` cambia qué cuenta como artista (ver ArtistCounting) y
 *  `only` acota las filas a esos ids. */
function topArtistsAggregate(db: Db, playsWhere: SqlChunk, ob: SqlChunk, limit: number, userId: number, counting?: ArtistCounting, only?: string[]): AggregateRow[] {
  return db.all(sql`
    WITH pt AS MATERIALIZED (
      SELECT lh.track_id, count(*) as cnt, sum(${playDuration()}) as ms
      FROM listening_history lh
      JOIN tracks t ON t.spotify_id = lh.track_id
      WHERE ${playsWhere}
      GROUP BY lh.track_id
    )
    SELECT am.eid as entity_id, sum(cnt) as play_count, sum(ms) as total_ms
    FROM pt
    JOIN ${trackArtistPairs(userId, sql`SELECT track_id FROM pt`, counting)} am ON am.track_id = pt.track_id
    ${only ? sql`WHERE am.eid IN (${sql.join(only.map(id => sql`${id}`), sql`, `)})` : sql``}
    GROUP BY am.eid
    HAVING 1=1 ${hiddenFilter('artist', userId, sql`am.eid`)}
    ORDER BY ${ob} DESC
    LIMIT ${limit}
  `) as AggregateRow[];
}

/** Cuelga de cada grupo del top sus miembros visibles con sus propias cifras en los mismos
 *  plays, por la métrica (los que no sonaron, con 0): ordenan el grupo y deciden quién lo
 *  encabeza. Una pasada sólo sobre los temas de esos miembros y sus alias, por
 *  idx_lh_user_track. Las cifras de un miembro son las de su fila sin grupos */
function withGroupMembers(db: Db, rows: AggregateRow[], playsWhere: SqlChunk, sort: Sort, userId: number, counting: ArtistCounting, groups: ArtistGroups): AggregateRow[] {
  const members = rows.flatMap(r => groups.members.get(r.entity_id) ?? []);
  if (members.length === 0) return rows;

  const aliases = db.all(sql`
    SELECT source_id FROM merge_rules
    WHERE user_id = ${userId} AND entity_type = 'artist' AND target_id IN (${sql.join(members.map(id => sql`${id}`), sql`, `)})
  `) as { source_id: string }[];
  const credited = [...members, ...aliases.map(a => a.source_id)];
  const memberCounting = { ...counting, groupOf: null };
  const scores = new Map(topArtistsAggregate(
    db, sql`${playsWhere} AND ${tracksWithArtistIn(credited, userId, counting.primaryOnly)}`,
    orderByCol(sort), members.length, userId, memberCounting, members,
  ).map(r => [r.entity_id, r]));

  const metric = (r: AggregateRow) => sort === 'plays' ? r.play_count : r.total_ms;
  return rows.map(row => {
    const ids = groups.members.get(row.entity_id);
    if (!ids) return row;
    const ranked = ids
      .map(id => scores.get(id) ?? { entity_id: id, play_count: 0, total_ms: 0 })
      .sort((a, b) => metric(b) - metric(a));
    return { ...row, members: ranked };
  });
}

/** Top entidades con agregados de reproducciones. `released` acota además a la música
 *  publicada en un periodo (generador Favourites), independiente del rango de escucha.
 *  `axis` cambia cómo cuenta el eje artista (/top: sólo principal, grupos de relaciones). */
export function getTopEntities(db: Db, entityType: EntityType, rangeStart: string | null, sort: Sort, limit: number, rangeEnd: string | null | undefined, userId: number, released: ReleaseBounds | null = null, axis: ArtistAxis | null = null): AggregateRow[] {
  const groupCol = entityGroupCol(entityType);
  const ob = orderByCol(sort);
  const uf = userFilter(userId);

  const wr = sql`${rangeWhere(rangeStart, rangeEnd)} ${released ? releasedPlaysPredicate(released, userId) : sql``}`;

  if (entityType === 'artist') {
    const playsWhere = sql`lh.user_id = ${userId} ${wr}`;
    const { counting, groups } = artistCounting(db, userId, axis);
    const rows = topArtistsAggregate(db, playsWhere, ob, limit, userId, counting);
    return groups ? withGroupMembers(db, rows, playsWhere, sort, userId, counting, groups) : rows;
  }

  return db.all(sql`
    SELECT ${groupCol} as entity_id, count(*) as play_count, sum(${playDuration()}) as total_ms
    FROM listening_history lh
    ${resolvedPlayJoins(entityType, userId)}
    WHERE 1=1 ${wr} ${uf} ${albumNullFilter(entityType)}
    GROUP BY entity_id
    HAVING 1=1 ${hiddenFilter(entityType, userId, sql`entity_id`)}
    ORDER BY ${ob} DESC
    LIMIT ${limit}
  `) as AggregateRow[];
}

/** Top entidades del periodo anterior */
// con `axis`, los grupos se comparan por su clave: es la misma en los dos periodos aunque
// los encabece otro miembro
export function getPrevPeriodEntities(db: Db, entityType: EntityType, prevStart: string, prevEnd: string, sort: Sort, userId: number, axis: ArtistAxis | null = null): AggregateRow[] {
  const groupCol = entityGroupCol(entityType);
  const ob = orderByCol(sort);
  const uf = userFilter(userId);

  if (entityType === 'artist') {
    return topArtistsAggregate(db, sql`lh.played_at >= ${prevStart} AND lh.played_at < ${prevEnd} AND lh.user_id = ${userId}`, ob, 200, userId, artistCounting(db, userId, axis).counting);
  }

  // album ó track
  return db.all(sql`
    SELECT ${groupCol} as entity_id, count(*) as play_count, sum(${playDuration()}) as total_ms
    FROM listening_history lh
    ${resolvedPlayJoins(entityType, userId)}
    WHERE lh.played_at >= ${prevStart} AND lh.played_at < ${prevEnd} ${uf} ${albumNullFilter(entityType)}
    GROUP BY entity_id
    HAVING 1=1 ${hiddenFilter(entityType, userId)}
    ORDER BY ${ob} DESC
    LIMIT 200
  `) as AggregateRow[];
}

/** Serie temporal. Para álbumes y artistas, pasar IDs pre-resueltos. `primaryOnly` (artista):
 *  sólo los temas en que alguno de ellos es el principal, como el top con esa opción. */
export function getEntitySeries(db: Db, entityType: EntityType, entityId: string, rangeStart: string | null, range: TimeRange, entityIds: string[] | undefined, rangeEnd: string | null | undefined, customDays: number | undefined, userId: number, primaryOnly = false): SeriesRow[] {
  const wr = rangeWhere(rangeStart, rangeEnd);
  const dateTrunc = customDays != null ? getDateTruncForDays(customDays) : getDateTrunc(range);
  const uf = userFilter(userId);

  if (entityType === 'artist') {
    const ids = entityIds ?? [entityId];
    return db.all(sql`
      SELECT ${dateTrunc} as period, count(*) as play_count, sum(${playDuration()}) as total_ms
      FROM listening_history lh
      JOIN tracks t ON t.spotify_id = lh.track_id
      WHERE ${tracksWithArtistIn(ids, userId, primaryOnly)} ${wr} ${uf}
      GROUP BY period
      ORDER BY period ASC
    `) as SeriesRow[];
  }

  // album ó track (mismo predicado driving que en getEntityStats)
  const where = entityWhereCol(entityType, entityId, entityIds);
  const drive = entityType === 'album' ? albumPlaysPredicate(entityIds ?? [entityId], userId) : sql``;
  return db.all(sql`
    SELECT ${dateTrunc} as period, count(*) as play_count, sum(${playDuration()}) as total_ms
    FROM listening_history lh
    ${resolvedPlayJoins(entityType, userId)}
    WHERE ${where} ${wr} ${uf} ${drive}
    GROUP BY period
    ORDER BY period ASC
  `) as SeriesRow[];
}

/**
 * Series de varias entidades del mismo tipo en un solo viaje al worker. El velocity
 * chart de una lista top pinta N líneas acumuladas, y pedir N detalles arrastraría
 * recent plays, versiones y breakdown por álbum que nadie va a pintar. Cada id se
 * resuelve a su grupo de merge antes de consultar, igual que hace el detalle. Un álbum
 * lógico (`collection:N`) no tiene temas propios: su serie es la de sus miembros, la
 * misma que pinta su página (sin esto su línea salía vacía en los top albums del artista)
 */
// un grupo de artistas (`artist-group:…`, top con `groups`) es la serie de los temas de
// cualquiera de sus miembros, alias incluidos y ocultos también, que cuentan para el grupo:
// un play de dos miembros, una vez. `axis.primaryOnly` vale para artistas y grupos
export function getEntitySeriesBatch(db: Db, entityType: EntityType, ids: string[], rangeStart: string | null, range: TimeRange, rangeEnd: string | null | undefined, customDays: number | undefined, userId: number, axis: ArtistAxis | null = null): Record<string, SeriesRow[]> {
  const primaryOnly = entityType === 'artist' && !!axis?.primaryOnly;
  const groupMembers = entityType === 'artist' && ids.some(isArtistGroupKey) ? [...getArtistGroups(db, userId).groupOf] : [];
  const credited = (id: string) => isArtistGroupKey(id)
    ? groupMembers.filter(([, key]) => key === id).flatMap(([member]) => resolveEntityIds(db, 'artist', member, userId))
    : resolveEntityIds(db, entityType, id, userId);

  return Object.fromEntries(ids.map((id) => {
    const collectionId = entityType === 'album' ? parseCollectionKey(id) : null;
    if (collectionId !== null) return [id, getCollectionSeries(db, collectionId, rangeStart, range, rangeEnd, customDays, userId)];
    const entityIds = credited(id);
    return [id, entityIds.length > 0
      ? getEntitySeries(db, entityType, id, rangeStart, range, entityIds, rangeEnd, customDays, userId, primaryOnly)
      : []];
  }));
}

/** Serie temporal global, con los buckets en la zona dada (UTC salvo el report) */
export function getGlobalSeries(db: Db, rangeStart: string | null, granularity: string, rangeEnd: string | null | undefined, userId: number, timeZone = UTC_TIME_ZONE): SeriesRow[] {
  const uf = userFilter(userId);
  const at = localPlayedAt(timeZone);
  const dateTrunc = granularity === 'month'
    ? sql`strftime('%Y-%m', ${at})`
    : granularity === 'week'
    ? sql`strftime('%Y-W%W', ${at})`
    : sql`date(${at})`;

  return db.all(sql`
    SELECT ${dateTrunc} as period, count(*) as play_count, sum(${playDuration()}) as total_ms
    FROM listening_history lh
    JOIN tracks t ON t.spotify_id = lh.track_id
    WHERE 1=1 ${rangeWhere(rangeStart, rangeEnd)} ${uf}
    GROUP BY period
    ORDER BY period ASC
  `) as SeriesRow[];
}

/** Reproducciones recientes. Para álbumes y artistas, pasar IDs pre-resueltos. */
export function getRecentPlays(db: Db, entityType: EntityType, entityId: string, limit: number, entityIds: string[] | undefined, userId: number): RecentPlayRow[] {
  const uf = userFilter(userId);

  // ORDER BY +lh.played_at (unary plus) descalifica idx_listening_history_user_played_at como
  // orden: sin él, el planner escanea el historial entero hacia atrás "hasta encontrar limit
  // filas", que para entidades sin plays recientes es un scan completo (~cientos de ms). Con
  // el predicado driving las filas cualificadas se leen por idx_lh_user_track y el sort
  // explícito es sobre ese subconjunto pequeño.
  if (entityType === 'album') {
    return db.all(sql`
      SELECT lh.id, lh.played_at, lh.track_id
      FROM listening_history lh
      ${albumAxisJoins(userId)}
      WHERE ${entityWhereCol('album', entityId, entityIds)} ${uf} ${albumPlaysPredicate(entityIds ?? [entityId], userId)}
      ORDER BY +lh.played_at DESC
      LIMIT ${limit}
    `) as RecentPlayRow[];
  }

  if (entityType === 'artist') {
    const ids = entityIds ?? [entityId];
    return db.all(sql`
      SELECT lh.id, lh.played_at, lh.track_id
      FROM listening_history lh
      JOIN tracks t ON t.spotify_id = lh.track_id
      WHERE ${tracksWithArtistIn(ids, userId)} ${uf}
      ORDER BY +lh.played_at DESC
      LIMIT ${limit}
    `) as RecentPlayRow[];
  }

  // tracks: soporta IDs resueltos (merges)
  if (entityIds && entityIds.length > 1) {
    const placeholders = sql.join(entityIds.map(tid => sql`${tid}`), sql`, `);
    return db.all(sql`
      SELECT lh.id, lh.played_at, lh.track_id
      FROM listening_history lh
      WHERE lh.track_id IN (${placeholders}) ${uf}
      ORDER BY lh.played_at DESC
      LIMIT ${limit}
    `) as RecentPlayRow[];
  }
  return db.all(sql`
    SELECT lh.id, lh.played_at, lh.track_id
    FROM listening_history lh
    WHERE lh.track_id = ${entityId} ${uf}
    ORDER BY lh.played_at DESC
    LIMIT ${limit}
  `) as RecentPlayRow[];
}

export interface HistoryPageResult {
  items: RecentPlayRow[];
  total: number;
}

/** Historial paginado, con filtros opcionales. Acepta arrays de IDs pre-resueltos (merge-aware). */
export function getHistoryPage(db: Db, userId: number, limit: number, offset: number, filters?: { date?: string; source?: HistorySource; albumIds?: string[]; trackIds?: string[]; artistIds?: string[]; collectionScope?: { albumIds: string[]; trackIds: string[] }; tzOffsetMinutes?: number }): HistoryPageResult {
  const { date, source, albumIds, trackIds, artistIds, collectionScope, tzOffsetMinutes = 0 } = filters ?? {};
  const tzModifier = (tzOffsetMinutes >= 0 ? '+' : '') + tzOffsetMinutes + ' minutes';
  const dateFilter = date ? sql` AND date(lh.played_at, ${tzModifier}) = ${date}` : sql``;
  // las filas anteriores a la columna `source` (NULL) son plays de spotify
  const sourceFilter = source === 'spotify' ? sql` AND (lh.source = ${source} OR lh.source IS NULL)` : source ? sql` AND lh.source = ${source}` : sql``;
  // el alcance de una colección son dos ejes en OR (sus álbumes y sus temas sueltos),
  // no dos filtros que se acumulan como el resto
  const needsTrackJoin = albumIds || artistIds || collectionScope;
  const trackJoin = needsTrackJoin ? sql`JOIN tracks t ON t.spotify_id = lh.track_id` : sql``;

  // el álbum de cada play es el de su tema canónico, movido si el usuario lo movió: el
  // mismo conjunto que cuentan la ficha y el ranking del álbum (axisAlbumTracks)
  const albumWhere = albumIds ? sql` AND lh.track_id IN ${axisAlbumTracks(userId, albumIds)}` : sql``;
  const trackWhere = trackIds
    ? (trackIds.length === 1
      ? sql` AND lh.track_id = ${trackIds[0]}`
      : sql` AND lh.track_id IN (${sql.join(trackIds.map(id => sql`${id}`), sql`, `)})`)
    : sql``;
  const collectionWhere = collectionScope
    ? sql` AND (${sql.join([
        ...(collectionScope.albumIds.length > 0 ? [sql`lh.track_id IN ${axisAlbumTracks(userId, collectionScope.albumIds)}`] : []),
        ...(collectionScope.trackIds.length > 0 ? [sql`lh.track_id IN (${sql.join(collectionScope.trackIds.map(id => sql`${id}`), sql`, `)})`] : []),
        ...(collectionScope.albumIds.length === 0 && collectionScope.trackIds.length === 0 ? [sql`0`] : []),
      ], sql` OR `)})`
    : sql``;

  // IN y no JOIN a los créditos: el JOIN materializaba la relación de créditos corregidos
  // por play (137-658ms en el rail del artista → 3-41ms) y devolvía dos veces un play
  // cuyo tema acredita a dos ids del mismo grupo de merge
  const artistWhere = artistIds ? sql` AND ${tracksWithArtistIn(artistIds, userId)}` : sql``;

  const items = db.all(sql`
    SELECT lh.id, lh.played_at, lh.track_id
    FROM listening_history lh
    ${trackJoin}
    WHERE lh.user_id = ${userId}${dateFilter}${sourceFilter}${albumWhere}${trackWhere}${artistWhere}${collectionWhere}
    ORDER BY lh.played_at DESC
    LIMIT ${limit} OFFSET ${offset}
  `) as RecentPlayRow[];

  const total = (db.all(sql`
    SELECT count(*) as count
    FROM listening_history lh
    ${trackJoin}
    WHERE lh.user_id = ${userId}${dateFilter}${sourceFilter}${albumWhere}${trackWhere}${artistWhere}${collectionWhere}
  `) as { count: number }[])[0].count;

  return { items, total };
}

/** Eliminar entradas del historial por IDs, restringido al usuario. */
export function deleteHistoryEntries(db: Db, userId: number, ids: number[]): number {
  if (ids.length === 0) return 0;
  const placeholders = sql.join(ids.map(id => sql`${id}`), sql`, `);
  const result = db.run(sql`
    DELETE FROM listening_history
    WHERE id IN (${placeholders}) AND user_id = ${userId}
  `);
  return result.changes;
}

/** Ids bajo los que cuenta un tema en las listas de ESTE usuario, por tipo de entidad:
 *  lo que enciende "suena ahora" en una fila. Las listas enseñan el id ya resuelto
 *  (canónico del merge, `collection:N`) y los artistas a los que el usuario acredita el
 *  tema, así que comparar con los ids crudos de spotify dejaba a oscuras todo lo
 *  mergeado, coleccionado o con créditos corregidos. Cada tipo sale de la MISMA cadena
 *  de joins que su ranking (`resolvedPlayJoins`), para que "dónde cuenta" y "dónde se
 *  enciende" no se separen:
 *    - track:  el tema y su canónico.
 *    - album:  el álbum de su track canónico (movido si lo movió), el canónico de ese álbum y la colección
 *              que lo sustituye (el `resolvedEntityId` sólo da el último nivel, y la
 *              página del canónico también cuenta el play).
 *    - artist: los artistas de SU lista (créditos corregidos o los del catálogo) y sus
 *              canónicos. Una corrección también quita: el que sacó de la lista no
 *              cuenta el play y no se enciende.
 *  null = el tema no está en la biblioteca (lectura en vivo de algo nunca ingestado):
 *  no hay nada que resolver y el cliente se queda con los ids crudos. */
export function getTrackLiveIds(db: Db, trackId: string, userId: number): Record<EntityType, string[]> | null {
  const from = sql`FROM (SELECT ${trackId} AS track_id) lh`;
  const ids = (rows: Record<string, string | null>[]) =>
    [...new Set(rows.flatMap(r => Object.values(r)).filter((id): id is string => !!id))];

  const track = db.all(sql`SELECT lh.track_id AS raw, ${resolvedEntityId('track')} AS resolved ${from} ${resolvedPlayJoins('track', userId)}`) as Record<string, string | null>[];
  if (track.length === 0) return null;
  const album = db.all(sql`
    SELECT ${axisAlbum()} AS raw, ${axisMergedAlbum()} AS merged, ${resolvedEntityId('album')} AS resolved
    ${from} ${resolvedPlayJoins('album', userId)}
  `) as Record<string, string | null>[];
  const artist = db.all(sql`SELECT ta.artist_id AS raw, ${resolvedEntityId('artist')} AS resolved ${from} ${resolvedPlayJoins('artist', userId)}`) as Record<string, string | null>[];
  return { track: ids(track), album: ids(album), artist: ids(artist) };
}
