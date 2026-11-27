import { sql } from 'drizzle-orm';
import type { Db, Sort } from './helpers.js';
import { formatTopAlbumRow, formatTopArtistRow, formatTopTrackRows } from './formatters.js';
import { getEntityMergeGroup } from './merge.js';
import { getTopEntities } from './entity.js';
import { canNameAlbum } from './collections.js';
import { compareSpansDesc, parseSpan, releaseBounds, spanDates } from '@sis/shared';
import type { EntityType, FavouriteBasis, FavouriteList, FavouritePick, ProfileRating } from '@sis/shared';

// listas del generador Favourites y valoraciones de álbum, tal como las enseña el perfil.
// Los ítems salen de los mismos formateadores que top-* (nombre, carátula y créditos del
// DUEÑO de la lista, como el resto del perfil) pero sin cifras ni deltas: el perfil
// enseña qué se eligió y en qué orden, no cuánto se escuchó

const NO_STATS = { play_count: 0, total_ms: 0 };
// hasta dónde se busca el puesto por defecto de un favorito: más abajo sale sin puesto
const DEFAULT_RANK_DEPTH = 1000;
// orden de las listas en el perfil: por tipo (el orden fijo de la app), después por
// periodo y, para el mismo periodo, la de lanzamiento delante
const TYPE_ORDER: Record<EntityType, number> = { track: 0, album: 1, artist: 2 };
const BASIS_ORDER: Record<FavouriteBasis, number> = { released: 0, listened: 1 };

function compareLists(a: FavouriteList, b: FavouriteList): number {
  const [sa, sb] = [parseSpan(a.span), parseSpan(b.span)];
  return TYPE_ORDER[a.type] - TYPE_ORDER[b.type]
    || (sa && sb ? compareSpansDesc(sa, sb) : Number(!sa) - Number(!sb))
    || BASIS_ORDER[a.basis] - BASIS_ORDER[b.basis];
}
const NO_RANK_CHANGE = { rankChange: null, previousRank: null, isNew: false };

interface FavouriteRow {
  item_type: EntityType;
  basis: FavouriteBasis;
  span: string;
  item_id: string;
  updated_at: string;
}

// un ítem cuya fila ya no existe (borrada sin repunte) se cae de la lista en silencio
function formatItems(db: Db, type: EntityType, ids: string[], userId: number): FavouriteList['items'] {
  const rows = ids.map(id => ({ entity_id: id, ...NO_STATS }));
  if (type === 'track') return formatTopTrackRows(db, rows, userId).filter(i => i.track).map(i => ({ ...i, ...NO_RANK_CHANGE }));
  // la colección de otro no se pinta aunque una fila vieja la nombre (ver canNameAlbum)
  if (type === 'album') return rows.filter(r => canNameAlbum(db, r.entity_id, userId)).map(r => formatTopAlbumRow(db, r, userId)).filter(i => i.album).map(i => ({ ...i, ...NO_RANK_CHANGE }));
  return rows.map(r => formatTopArtistRow(db, r)).filter(i => i.artist).map(i => ({ ...i, ...NO_RANK_CHANGE }));
}

// filas ya ordenadas por lista y puesto → listas, en el orden en que llegan
function groupLists(db: Db, rows: FavouriteRow[], userId: number): FavouriteList[] {
  const lists = new Map<string, { head: FavouriteRow; ids: string[] }>();
  rows.forEach(r => {
    const key = `${r.item_type}:${r.basis}:${r.span}`;
    const list = lists.get(key) ?? { head: r, ids: [] };
    list.ids.push(r.item_id);
    lists.set(key, list);
  });
  return [...lists.values()]
    .map(({ head, ids }) => ({
      type: head.item_type, basis: head.basis, span: head.span, updatedAt: head.updated_at,
      items: formatItems(db, head.item_type, ids, userId),
    }))
    .filter(l => l.items.length > 0);
}

/** Una lista del usuario, o null si no tiene ninguna para ese (tipo, lectura, periodo). */
export function getFavouriteList(db: Db, userId: number, type: EntityType, basis: FavouriteBasis, span: string): FavouriteList | null {
  const rows = db.all(sql`
    SELECT item_type, basis, span, item_id, updated_at FROM favourite_items
    WHERE user_id = ${userId} AND item_type = ${type} AND basis = ${basis} AND span = ${span}
    ORDER BY position
  `) as FavouriteRow[];
  return groupLists(db, rows, userId)[0] ?? null;
}

/** Todas las listas del usuario agrupadas como las enseña el perfil: por tipo, y dentro
 *  de cada tipo del periodo más reciente al más antiguo (ver compareLists). */
export function getFavouriteLists(db: Db, userId: number): FavouriteList[] {
  const rows = db.all(sql`
    SELECT item_type, basis, span, item_id, updated_at FROM favourite_items
    WHERE user_id = ${userId}
    ORDER BY item_type, basis, span, position
  `) as FavouriteRow[];
  return groupLists(db, rows, userId).sort(compareLists);
}

/** Las listas del usuario en las que está la entidad, con su puesto: los accolades del
 *  hero. Mira el grupo de merge entero (la lista pudo guardar un alias, o el canónico
 *  antes de un merge); si dos miembros caen en la misma lista cuenta el mejor puesto.
 *  El puesto se cuenta, no se lee: un repunte por merge físico deja huecos en position */
export function getEntityFavouritePicks(db: Db, userId: number, type: EntityType, entityId: string): FavouritePick[] {
  const group = getEntityMergeGroup(db, type, entityId, userId);
  const rows = db.all(sql`
    SELECT f.basis, f.span,
      (SELECT count(*) FROM favourite_items p WHERE p.user_id = f.user_id AND p.item_type = f.item_type
        AND p.basis = f.basis AND p.span = f.span AND p.position < f.position) + 1 AS rank,
      (SELECT count(*) FROM favourite_items p WHERE p.user_id = f.user_id AND p.item_type = f.item_type
        AND p.basis = f.basis AND p.span = f.span) AS total
    FROM favourite_items f
    WHERE f.user_id = ${userId} AND f.item_type = ${type}
      AND f.item_id IN (${sql.join(group.map(id => sql`${id}`), sql`, `)})
    ORDER BY rank, f.span DESC
  `) as FavouritePick[];
  const seen = new Set<string>();
  return rows.filter(r => !seen.has(`${r.basis}:${r.span}`) && seen.add(`${r.basis}:${r.span}`));
}

/** Puesto por escucha ("por defecto": el que el usuario no eligió) de cada id en el top
 *  del periodo de una lista, el mismo top que el generador le ofrece como candidatos:
 *  por lanzamiento, la escucha de siempre con el filtro released; por escucha, los días
 *  UTC del periodo (los mismos límites que parseParams da a un rango custom). Un id cuenta
 *  por su grupo de merge: la lista puede guardar un alias y el top rankea el canónico.
 *  null = sin plays en el periodo o más abajo de DEFAULT_RANK_DEPTH. */
export function getFavouriteDefaultRanks(db: Db, userId: number, type: EntityType, basis: FavouriteBasis, span: string, ids: string[], sort: Sort): (number | null)[] {
  const parsed = parseSpan(span);
  if (!parsed || ids.length === 0) return ids.map(() => null);
  const { startDate, endDate } = spanDates(parsed);
  const rows = basis === 'released'
    ? getTopEntities(db, type, null, sort, DEFAULT_RANK_DEPTH, null, userId, releaseBounds(parsed))
    : getTopEntities(db, type, `${startDate}T00:00:00.000Z`, sort, DEFAULT_RANK_DEPTH, `${endDate}T23:59:59.999Z`, userId);
  const rankOf = new Map(rows.map((r, i) => [r.entity_id, i + 1]));
  return ids.map(id => {
    const ranks = getEntityMergeGroup(db, type, id, userId).flatMap(g => rankOf.get(g) ?? []);
    return ranks.length ? Math.min(...ranks) : null;
  });
}

/** Valoraciones del usuario (con su reseña si la escribió), la más reciente primero. */
export function getProfileRatings(db: Db, userId: number): ProfileRating[] {
  const rows = db.all(sql`
    SELECT album_id, rating, review, updated_at FROM album_ratings
    WHERE user_id = ${userId}
    ORDER BY updated_at DESC
  `) as { album_id: string; rating: number; review: string | null; updated_at: string }[];
  return rows.flatMap(r => {
    if (!canNameAlbum(db, r.album_id, userId)) return [];
    const { albumId, album, artists } = formatTopAlbumRow(db, { entity_id: r.album_id, ...NO_STATS }, userId);
    return album ? [{ albumId, album, artists, rating: r.rating, review: r.review, updatedAt: r.updated_at }] : [];
  });
}
