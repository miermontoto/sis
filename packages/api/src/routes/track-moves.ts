// Temas movidos de álbum (ver shared/track-moves.ts). PUT mueve, DELETE devuelve el tema
// a su álbum del catálogo y GET lista todo: es el índice con el que el cliente arma el
// menú contextual, igual que el de ocultos.
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppVariables } from '../app.js';
import { getDb } from '../db/connection.js';
import { canonicalTrackId, listTrackMoves, setTrackMove, clearTrackMove } from '../db/queries/track-moves.js';
import { invalidateRecordsCacheForUser } from '../services/records-cache.js';
import { invalidateReportCacheForUser } from '../services/report-cache.js';
import { invalidateRecentRankChanges } from '../services/recent-changes-cache.js';
import { invalidateRankingCache } from './admin/impact.js';
import { isCollectionKey, type TrackMoveInput } from '@sis/shared';

const moves = new Hono<{ Variables: AppVariables }>();

// mover un tema cambia a qué álbum cuentan sus plays, y la marca de agua de las caches
// horneadas (MAX(played_at)) no se entera. invalidateRankingCache tira además la base de
// las proyecciones de sesión
function invalidateDerived(userId: number): void {
  invalidateRecordsCacheForUser(userId);
  invalidateReportCacheForUser(userId);
  invalidateRecentRankChanges(userId);
  invalidateRankingCache(userId);
}

// disco y pista opcionales: sin ellos el tema va al final del tracklist de destino.
// `undefined` = valor inválido
function position(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null;
  return Number.isInteger(value) && (value as number) > 0 ? value as number : undefined;
}

moves.get('/', (c) => c.json(listTrackMoves(getDb(), c.get('userId'))));

moves.put('/:trackId', async (c) => {
  const userId = c.get('userId');
  const db = getDb();
  const body = await c.req.json<Partial<TrackMoveInput>>().catch(() => null);
  const albumId = body?.albumId;
  if (typeof albumId !== 'string' || albumId.length === 0) return c.json({ error: 'albumId required' }, 400);
  const discNumber = position(body?.discNumber);
  const trackNumber = position(body?.trackNumber);
  if (discNumber === undefined || trackNumber === undefined) return c.json({ error: 'disc and track numbers must be positive integers' }, 400);
  // una colección no es un álbum en el que pueda estar un tema: sus temas son de sus
  // miembros, y para meter uno está "Add to collection"
  if (isCollectionKey(albumId)) return c.json({ error: 'a track can only move to a real album' }, 400);

  const trackId = canonicalTrackId(db, c.req.param('trackId'), userId);
  const track = db.get(sql`SELECT album_id FROM tracks WHERE spotify_id = ${trackId}`) as { album_id: string | null } | undefined;
  if (!track) return c.json({ error: 'track not found' }, 404);
  // sólo álbumes que ya existen: mover es evidencia sobre el catálogo, no una forma de
  // acuñar entidades (igual que los créditos y la atribución de un setlist)
  if (!db.get(sql`SELECT 1 AS ok FROM albums WHERE spotify_id = ${albumId}`)) return c.json({ error: 'album not found' }, 404);

  // volver a su álbum sin numeración propia es deshacer: no se guarda una fila que no
  // cambia nada
  if (albumId === track.album_id && discNumber === null && trackNumber === null) clearTrackMove(db, userId, trackId);
  else setTrackMove(db, userId, trackId, albumId, discNumber, trackNumber);
  invalidateDerived(userId);
  return c.json({ success: true, trackId });
});

moves.delete('/:trackId', (c) => {
  const userId = c.get('userId');
  const db = getDb();
  clearTrackMove(db, userId, canonicalTrackId(db, c.req.param('trackId'), userId));
  invalidateDerived(userId);
  return c.json({ success: true });
});

export default moves;
