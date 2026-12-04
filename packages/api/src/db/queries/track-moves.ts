// Temas movidos de álbum (track_album_overrides, ver shared/track-moves.ts). La fila es
// del tema CANÓNICO de merge: es el que cuenta los plays de su grupo, y catalog-view.ts
// la pliega en el mapa del usuario antes de los merges de álbum, así que un tema movido
// a un alias cuenta para su canónico como cualquier otro tema del alias.
import { sql } from 'drizzle-orm';
import type { TrackMove } from '@sis/shared';
import type { Db } from './helpers.js';

export function canonicalTrackId(db: Db, trackId: string, userId: number): string {
  const row = db.get(sql`SELECT target_id FROM merge_rules
    WHERE entity_type = 'track' AND source_id = ${trackId} AND user_id = ${userId}`) as { target_id: string } | undefined;
  return row?.target_id ?? trackId;
}

export function listTrackMoves(db: Db, userId: number): TrackMove[] {
  return db.all(sql`
    SELECT tao.track_id AS trackId, tao.album_id AS albumId, t.album_id AS originalAlbumId
    FROM track_album_overrides tao
    LEFT JOIN tracks t ON t.spotify_id = tao.track_id
    WHERE tao.user_id = ${userId}
    ORDER BY tao.created_at DESC
  `) as TrackMove[];
}

/** Álbum al que el usuario movió este tema, o null: lo que pinta su ficha y su tarjeta.
 *  Por el id tal cual: la ficha de un alias enseña su álbum propio. */
export function getTrackMoveAlbum(db: Db, trackId: string, userId: number): string | null {
  const row = db.get(sql`SELECT album_id FROM track_album_overrides
    WHERE user_id = ${userId} AND track_id = ${trackId}`) as { album_id: string } | undefined;
  return row?.album_id ?? null;
}

export function setTrackMove(db: Db, userId: number, trackId: string, albumId: string, discNumber: number | null, trackNumber: number | null): void {
  db.run(sql`
    INSERT INTO track_album_overrides (user_id, track_id, album_id, disc_number, track_number)
    VALUES (${userId}, ${trackId}, ${albumId}, ${discNumber}, ${trackNumber})
    ON CONFLICT (user_id, track_id) DO UPDATE SET album_id = excluded.album_id,
      disc_number = excluded.disc_number, track_number = excluded.track_number
  `);
}

export function clearTrackMove(db: Db, userId: number, trackId: string): void {
  db.run(sql`DELETE FROM track_album_overrides WHERE user_id = ${userId} AND track_id = ${trackId}`);
}
