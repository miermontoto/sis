// Entidades ocultas (hidden_entities, ver shared/hidden.ts). Lo que las saca de los
// rankings es hiddenFilter (helpers.ts); aquí sólo viven el alta, la baja y la lista.
import { sql } from 'drizzle-orm';
import type { HiddenEntity } from '@sis/shared';
import type { Db, EntityType } from './helpers.js';
import { albumArtistName, artistNameOf, primaryArtistOf } from './helpers.js';

type HiddenRow = { type: EntityType; id: string; name: string | null; image_url: string | null; artist_name: string | null; hidden_at: string };

/** Id canónico de merge: es el que agrupa cada ranking, así que ocultar un alias tiene
 *  que ocultar la fila en la que cuenta. */
function canonicalId(db: Db, type: EntityType, id: string, userId: number): string {
  const row = db.get(sql`
    SELECT target_id FROM merge_rules WHERE entity_type = ${type} AND source_id = ${id} AND user_id = ${userId}
  `) as { target_id: string } | undefined;
  return row?.target_id ?? id;
}

export function hideEntity(db: Db, userId: number, type: EntityType, id: string): void {
  db.run(sql`INSERT OR IGNORE INTO hidden_entities (user_id, hidden_type, hidden_id)
    VALUES (${userId}, ${type}, ${canonicalId(db, type, id, userId)})`);
}

/** Borra el id pedido y su canónico: la página de un alias también puede deshacerlo. */
export function unhideEntity(db: Db, userId: number, type: EntityType, id: string): void {
  db.run(sql`DELETE FROM hidden_entities WHERE user_id = ${userId} AND hidden_type = ${type}
    AND hidden_id IN (${id}, ${canonicalId(db, type, id, userId)})`);
}

/** Todo lo oculto, con nombre e imagen: la lista de Settings y el índice del cliente
 *  (menú contextual, badge del hero) son esta misma respuesta. */
export function listHidden(db: Db, userId: number): HiddenEntity[] {
  const own = (type: EntityType) => sql`WHERE h.user_id = ${userId} AND h.hidden_type = ${type}`;
  const rows = db.all(sql`
    SELECT 'track' AS type, h.hidden_id AS id, t.name, al.image_url,
           ${artistNameOf(primaryArtistOf(sql`h.hidden_id`, userId))} AS artist_name, h.created_at AS hidden_at
    FROM hidden_entities h
    LEFT JOIN tracks t ON t.spotify_id = h.hidden_id
    LEFT JOIN albums al ON al.spotify_id = t.album_id
    ${own('track')}
    UNION ALL
    SELECT 'album', h.hidden_id, al.name, al.image_url, ${albumArtistName(sql`h.hidden_id`, userId)}, h.created_at
    FROM hidden_entities h
    LEFT JOIN albums al ON al.spotify_id = h.hidden_id
    ${own('album')}
    UNION ALL
    SELECT 'artist', h.hidden_id, a.name, a.image_url, NULL, h.created_at
    FROM hidden_entities h
    LEFT JOIN artists a ON a.spotify_id = h.hidden_id
    ${own('artist')}
    ORDER BY 6 DESC
  `) as HiddenRow[];
  return rows.map(r => ({
    type: r.type,
    id: r.id,
    name: r.name ?? r.id,
    imageUrl: r.image_url,
    artistName: r.artist_name,
    hiddenAt: r.hidden_at,
  }));
}
