// listas del generador Favourites, guardadas por usuario y enseñadas en su perfil (ver
// shared/favourites.ts). La lista es (tipo, lectura, periodo) en la url y cada PUT la
// reemplaza entera: el generador manda siempre el orden completo, y vacía es borrarla
import { sql } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import type { AppVariables } from '../app.js';
import { getDb } from '../db/connection.js';
import { dbRead } from '../db/read-pool.js';
import { entityTableName } from '../db/queries/helpers.js';
import { canNameAlbum } from '../db/queries/collections.js';
import { picksWithDefaultRanks } from '../services/favourites.js';
import { FAVOURITES_MAX_ITEMS, isFavouriteBasis, parseSpan, spanKey, type EntityType, type FavouriteBasis } from '@sis/shared';

const favourites = new Hono<{ Variables: AppVariables }>();

const isEntityType = (v: string): v is EntityType => v === 'track' || v === 'album' || v === 'artist';

// los tres segmentos de la lista, validados; la clave del periodo sale normalizada
function parseList(c: Context): { type: EntityType; basis: FavouriteBasis; span: string } | null {
  const { type, basis, span } = c.req.param();
  const parsed = parseSpan(span);
  if (!isEntityType(type) || !isFavouriteBasis(basis) || !parsed) return null;
  return { type, basis, span: spanKey(parsed) };
}

// las listas en las que está una entidad (los accolades del hero de detalle). Va antes que
// la ruta de la lista: con tres segmentos, `/entity/album/<id>` también casaría con ella
favourites.get('/entity/:type/:id', async (c) => {
  const type = c.req.param('type');
  if (!isEntityType(type)) return c.json({ error: 'invalid type' }, 400);
  const userId = c.get('userId');
  const id = c.req.param('id');
  const picks = await dbRead('getEntityFavouritePicks', userId, type, id);
  return c.json(c.req.query('ranks') === '1' ? await picksWithDefaultRanks(picks, userId, type, id) : picks);
});

// null = el usuario no tiene esa lista (no es un 404: el generador la empieza vacía)
favourites.get('/:type/:basis/:span', async (c) => {
  const list = parseList(c);
  if (!list) return c.json({ error: 'invalid list' }, 400);
  return c.json(await dbRead('getFavouriteList', c.get('userId'), list.type, list.basis, list.span));
});

favourites.put('/:type/:basis/:span', async (c) => {
  const list = parseList(c);
  if (!list) return c.json({ error: 'invalid list' }, 400);
  const body = await c.req.json<{ ids?: unknown }>().catch(() => null);
  if (!Array.isArray(body?.ids) || body.ids.some((id: unknown) => typeof id !== 'string' || id.length === 0)) {
    return c.json({ error: 'ids must be an array of entity ids' }, 400);
  }

  const userId = c.get('userId');
  const db = getDb();
  const wanted = [...new Set(body.ids as string[])].slice(0, FAVOURITES_MAX_ITEMS);
  // sólo entidades que existen (un id inventado ocuparía un puesto que el perfil no pinta)
  // y, de las colecciones, sólo las propias (ver canNameAlbum)
  const known = new Set(wanted.length === 0 ? [] : (db.all(sql`
    SELECT spotify_id FROM ${sql.raw(entityTableName(list.type))}
    WHERE spotify_id IN (${sql.join(wanted.map(id => sql`${id}`), sql`, `)})
  `) as { spotify_id: string }[]).map(r => r.spotify_id));
  const ids = wanted.filter(id => known.has(id) && (list.type !== 'album' || canNameAlbum(db, id, userId)));

  db.transaction(() => {
    db.run(sql`DELETE FROM favourite_items
      WHERE user_id = ${userId} AND item_type = ${list.type} AND basis = ${list.basis} AND span = ${list.span}`);
    ids.forEach((id, position) => db.run(sql`
      INSERT INTO favourite_items (user_id, item_type, basis, span, position, item_id)
      VALUES (${userId}, ${list.type}, ${list.basis}, ${list.span}, ${position}, ${id})
    `));
  });
  return c.json({ count: ids.length });
});

export default favourites;
