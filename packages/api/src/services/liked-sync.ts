// espejo local de los "liked songs" de spotify. la pertenencia se consultaba en
// vivo (`/me/tracks/contains`) en cada cambio de tema y en cada detalle de track:
// una llamada a spotify por corazón pintado. aquí se mantiene una copia en sqlite
// y la comprobación pasa a ser una lectura local.
import { sql } from 'drizzle-orm';
import { getDb } from '../db/connection.js';
import { trackMergeMembers } from '../db/queries/helpers.js';
import { LIKED_SYNC_PAGE_SIZE, TRACK_DEDUP_DURATION_TOLERANCE_MS } from '../constants.js';
import { spotifyFetch } from './spotify-client.js';
import { getAllActiveUsersWithTokens } from './user-manager.js';
import type { SpotifySavedTracksResponse } from '../types/spotify.js';
import { createLogger } from './logger.js';

const log = createLogger('liked-sync');

/** ¿tenemos espejo para este usuario? sin él la pertenencia no se puede
 *  responder en local y hay que caer a spotify. */
export function isLikedSynced(userId: number): boolean {
  return !!getDb().all(sql`SELECT 1 FROM liked_sync_state WHERE user_id = ${userId}`)[0];
}

const idList = (ids: string[]) => sql.join(ids.map(id => sql`${id}`), sql`, `);

/** Qué likes de spotify (`track_id`, el id que tiene spotify) hacen que cada tema
 *  preguntado cuente como guardado: el propio tema, cualquiera de su grupo de merge (el
 *  single plegado en su álbum) y sus gemelos exactos, isrc + duración, la misma regla que
 *  resolveDuplicateTrackId. Spotify guarda el id del single y la lista enseña el corte
 *  del álbum, que el catálogo tiene con otro id; las playlists no lo necesitan porque su
 *  sync redirige el id antes de guardarlo, pero este espejo no ingiere nada. Se cruza al
 *  leer, no al sincronizar: el gemelo puede entrar en el catálogo mucho después del like */
function likedMatches(userId: number, trackIds: string[]): { asked: string; track_id: string }[] {
  if (trackIds.length === 0) return [];
  const members = trackMergeMembers(userId, trackIds);
  return getDb().all(sql`
    SELECT m.asked, lt.track_id FROM ${members} m
    JOIN liked_tracks lt ON lt.user_id = ${userId} AND lt.track_id = m.member
    UNION
    SELECT m.asked, lt.track_id FROM ${members} m
    CROSS JOIN tracks t CROSS JOIN liked_tracks lt
    WHERE t.spotify_id = m.member AND t.isrc <> '' AND t.duration_ms > 0
      AND lt.user_id = ${userId} AND lt.isrc = t.isrc
      AND abs(lt.duration_ms - t.duration_ms) <= ${TRACK_DEDUP_DURATION_TOLERANCE_MS}
  `) as { asked: string; track_id: string }[];
  // CROSS JOIN fija el orden: el grupo (sin estadísticas) primero; con JOIN el planner
  // arrancaba por todos los liked del usuario y filtraba los preguntados al final
}

/** subconjunto de `trackIds` que cuenta como liked (ver likedMatches). */
export function likedTrackIds(userId: number, trackIds: string[]): string[] {
  return [...new Set(likedMatches(userId, trackIds).map(m => m.asked))];
}

/** ids de spotify que hay que quitar para que `trackId` deje de contar como liked: con
 *  sólo el de la fila, el unlike de un tema guardado como single no quitaba nada */
export function likedSpotifyIds(userId: number, trackId: string): string[] {
  return likedMatches(userId, [trackId]).map(m => m.track_id);
}

// `total` se mueve con cada like/unlike propio porque el de spotify también cambia: si
// no, el siguiente ciclo vería discrepancia y repaginaría la biblioteca entera
function shiftTotal(userId: number, delta: number): void {
  if (delta === 0) return;
  getDb().run(sql`UPDATE liked_sync_state SET total = MAX(0, total + ${delta}) WHERE user_id = ${userId}`);
}

/** Temas del catálogo cuyo corazón depende de estos likes de spotify (`rawIds`): los que
 *  son el mismo id o gemelo exacto de alguno, más sus grupos de merge, y la fila pulsada.
 *  Es likedMatches al revés, para que el cliente repinte todas las filas de la canción y
 *  no sólo la pulsada. Lee la evidencia del espejo: en un unlike, antes de borrar */
function sameSongIds(userId: number, trackId: string, rawIds: string[]): string[] {
  const raw = rawIds.length > 0 ? rawIds : [trackId];
  return (getDb().all(sql`
    WITH ev AS (
      SELECT track_id AS id, isrc, duration_ms AS dur FROM liked_tracks
      WHERE user_id = ${userId} AND track_id IN (${idList(raw)})
    ),
    seeds AS (
      SELECT ${trackId} AS id
      UNION SELECT id FROM ev
      UNION SELECT t.spotify_id FROM ev CROSS JOIN tracks t
      WHERE t.isrc = ev.isrc AND t.duration_ms > 0
        AND abs(t.duration_ms - ev.dur) <= ${TRACK_DEDUP_DURATION_TOLERANCE_MS}
    ),
    canon AS (
      SELECT COALESCE(mr.target_id, s.id) AS canon FROM seeds s
      LEFT JOIN merge_rules mr ON mr.entity_type = 'track' AND mr.source_id = s.id AND mr.user_id = ${userId}
    )
    SELECT canon AS id FROM canon
    UNION
    SELECT mr.source_id FROM canon c
    JOIN merge_rules mr ON mr.user_id = ${userId} AND mr.entity_type = 'track' AND mr.target_id = c.canon
  `) as { id: string }[]).map(r => r.id);
}

/** pertenencia a liked de `ids` tal como queda tras la mutación. */
function likedState(userId: number, ids: string[]): Record<string, boolean> {
  const liked = new Set(likedTrackIds(userId, ids));
  return Object.fromEntries(ids.map(id => [id, liked.has(id)]));
}

/** like propio al espejo, con la evidencia del catálogo para cruzarlo con sus gemelos.
 *  Devuelve cómo quedan todas las filas de la canción (sin espejo, sólo la pulsada). */
export function addLikedLocal(userId: number, trackId: string): Record<string, boolean> {
  if (!isLikedSynced(userId)) return { [trackId]: true };
  const { changes } = getDb().run(sql`
    INSERT OR IGNORE INTO liked_tracks (user_id, track_id, added_at, isrc, duration_ms)
    SELECT ${userId}, ${trackId}, ${new Date().toISOString()}, NULLIF(t.isrc, ''), t.duration_ms
    FROM (SELECT 1) LEFT JOIN tracks t ON t.spotify_id = ${trackId}
  `);
  shiftTotal(userId, changes);
  return likedState(userId, sameSongIds(userId, trackId, [trackId]));
}

/** unlike propio: `rawIds` son ids de spotify (likedSpotifyIds). Mismo retorno que addLikedLocal. */
export function removeLikedLocal(userId: number, trackId: string, rawIds: string[]): Record<string, boolean> {
  if (!isLikedSynced(userId)) return { [trackId]: false };
  const affected = sameSongIds(userId, trackId, rawIds);
  const { changes } = getDb().run(sql`
    DELETE FROM liked_tracks WHERE user_id = ${userId} AND track_id IN (${idList(rawIds)})
  `);
  shiftTotal(userId, -changes);
  return likedState(userId, affected);
}

// fila del espejo: el id de spotify y la evidencia de identidad que trae el track
// completo de /me/tracks. Los ficheros locales no tienen id y se saltan
const likedRow = (item: SpotifySavedTracksResponse['items'][number]) => item.track?.id
  ? [{ trackId: item.track.id, addedAt: item.added_at, isrc: item.track.external_ids?.isrc || null, durationMs: item.track.duration_ms }]
  : [];

/** Sincroniza el espejo de un usuario.
 *
 *  `/me/tracks` viene ordenado por fecha de guardado descendente, así que toda
 *  alta aparece en la primera página y toda baja mueve el `total`. Con esas dos
 *  señales el caso normal (nada ha cambiado) se resuelve en UNA petición; sólo
 *  cuando alguna falla se pagina la biblioteca entera. */
export async function syncUserLikedTracks(userId: number): Promise<void> {
  const db = getDb();
  const first = await spotifyFetch<SpotifySavedTracksResponse>('/me/tracks', {
    userId,
    params: { limit: String(LIKED_SYNC_PAGE_SIZE), offset: '0' },
  });
  // sin respuesta (rate limit, token caído): no tocar el espejo, reintenta el
  // siguiente ciclo. borrarlo dejaría los corazones apagados mientras tanto
  if (!first) return;

  const state = db.all(sql`
    SELECT total FROM liked_sync_state WHERE user_id = ${userId}
  `)[0] as { total: number } | undefined;

  const pageIds = first.items.map(i => i.track?.id).filter((id): id is string => !!id);
  const now = new Date().toISOString();
  // por id crudo: es la copia de spotify lo que se compara, no la pertenencia resuelta
  const stored = pageIds.length === 0 ? 0 : (db.get(sql`
    SELECT COUNT(*) AS n FROM liked_tracks WHERE user_id = ${userId} AND track_id IN (${idList(pageIds)})
  `) as { n: number }).n;

  if (state && state.total === first.total && stored === pageIds.length) {
    db.run(sql`UPDATE liked_sync_state SET synced_at = ${now} WHERE user_id = ${userId}`);
    log.debug(`usuario ${userId}: sin cambios (${first.total} liked)`);
    return;
  }

  const collected = first.items.flatMap(likedRow);
  let next = first.next;
  let offset = first.items.length;

  while (next) {
    const page = await spotifyFetch<SpotifySavedTracksResponse>('/me/tracks', {
      userId,
      params: { limit: String(LIKED_SYNC_PAGE_SIZE), offset: String(offset) },
    });
    if (!page || page.items.length === 0) break;
    collected.push(...page.items.flatMap(likedRow));
    offset += page.items.length;
    next = page.next;
  }

  // reemplazo atómico: un espejo a medias es peor que uno viejo, porque cada
  // hueco se lee como "no está en tus liked"
  db.transaction(() => {
    db.run(sql`DELETE FROM liked_tracks WHERE user_id = ${userId}`);
    for (const t of collected) {
      db.run(sql`
        INSERT OR IGNORE INTO liked_tracks (user_id, track_id, added_at, isrc, duration_ms)
        VALUES (${userId}, ${t.trackId}, ${t.addedAt}, ${t.isrc}, ${t.durationMs})
      `);
    }
    db.run(sql`
      INSERT INTO liked_sync_state (user_id, total, synced_at)
      VALUES (${userId}, ${first.total}, ${now})
      ON CONFLICT(user_id) DO UPDATE SET total = ${first.total}, synced_at = ${now}
    `);
  });

  log.info(`usuario ${userId}: ${collected.length} liked songs sincronizados`);
}

export async function syncAllUsersLikedTracks(): Promise<void> {
  for (const { userId } of getAllActiveUsersWithTokens()) {
    try {
      await syncUserLikedTracks(userId);
    } catch (err) {
      log.error(`error usuario ${userId}:`, err);
    }
  }
}
