import { eq } from 'drizzle-orm';
import type { Db, AggregateRow } from './helpers.js';
import type { FormattedArtist, FormattedAlbum } from '@sis/shared';
import { artists, albums } from '../schema.js';
import { enrichTracksBatch } from './track.js';
import { getAlbumArtists } from './album.js';

// --- formatters para filas de top-* endpoints ---
// `userId` decide qué créditos lleva cada fila (los corregidos de ese usuario, ver
// trackArtistsFor); `null` = los del catálogo, para las superficies sin sesión.

/** Buscar y formatear un artista por spotifyId */
export function lookupArtist(db: Db, spotifyId: string): FormattedArtist | null {
  const artist = db.select().from(artists).where(eq(artists.spotifyId, spotifyId)).get();
  if (!artist) return null;
  return { name: artist.name, imageUrl: artist.imageUrl, genres: artist.genres as string[] };
}

/** Buscar y formatear un álbum por spotifyId (un álbum lógico tiene su fila como
 *  cualquier otro: ver queries/collections.ts). */
export function lookupAlbum(db: Db, spotifyId: string): FormattedAlbum | null {
  const album = db.select().from(albums).where(eq(albums.spotifyId, spotifyId)).get();
  if (!album) return null;
  return { name: album.name, imageUrl: album.imageUrl, releaseDate: album.releaseDate, albumType: album.albumType, color: album.color };
}

/** Formatear múltiples filas de top-tracks en batch (2 queries en vez de N*5) */
export function formatTopTrackRows(db: Db, rows: { entity_id: string; play_count: number; total_ms: number }[], userId: number | null) {
  const trackMap = enrichTracksBatch(db, rows.map(r => r.entity_id), userId);
  return rows.map(row => {
    // el EnrichedTrack se pasa entero (igual que en formatRecentPlays): recortarlo a mano
    // dejaba fuera el `id` que TrackInfo declara, y los consumidores que lo leen —el
    // generador de rerank arma URIs spotify:track:<id>— recibían undefined
    return {
      trackId: row.entity_id,
      playCount: row.play_count,
      totalMs: row.total_ms,
      track: trackMap.get(row.entity_id) ?? null,
    };
  });
}

/** Formatear fila de top-artists. Un grupo (top con `groups`) se pinta como quien lo
 *  encabeza, su primer miembro, y lleva la clave y los miembros en `group` */
export function formatTopArtistRow(db: Db, row: AggregateRow) {
  const lead = row.members?.[0]?.entity_id ?? row.entity_id;
  return {
    artistId: lead,
    playCount: row.play_count,
    totalMs: row.total_ms,
    artist: lookupArtist(db, lead),
    ...(row.members && {
      group: {
        id: row.entity_id,
        members: row.members.map(m => {
          const artist = lookupArtist(db, m.entity_id);
          return { id: m.entity_id, name: artist?.name ?? m.entity_id, imageUrl: artist?.imageUrl ?? null, playCount: m.play_count, totalMs: m.total_ms };
        }),
      },
    }),
  };
}

/** Formatear fila de top-albums */
// los artistas van en la fila: fuera del detalle de un artista, un álbum sin
// su artista debajo del nombre no se sabe de quién es
export function formatTopAlbumRow(db: Db, row: { entity_id: string; play_count: number; total_ms: number }, userId: number | null) {
  return {
    albumId: row.entity_id,
    playCount: row.play_count,
    totalMs: row.total_ms,
    album: lookupAlbum(db, row.entity_id),
    artists: getAlbumArtists(db, row.entity_id, undefined, userId).map(a => ({ id: a.artist_id, name: a.name })),
  };
}

/** Formatear múltiples recent plays en batch */
export function formatRecentPlays(db: Db, rows: { id: number; played_at: string; track_id: string }[], userId: number | null) {
  const trackMap = enrichTracksBatch(db, rows.map(r => r.track_id), userId);
  return rows.map(row => ({
    id: row.id,
    playedAt: row.played_at,
    track: trackMap.get(row.track_id) ?? null,
  }));
}

/** Formatear múltiples artist top-tracks en batch */
export function formatArtistTrackRows(db: Db, rows: { track_id: string; play_count: number; total_ms: number }[], userId: number | null) {
  const trackMap = enrichTracksBatch(db, rows.map(r => r.track_id), userId);
  // mismo criterio que formatTopTrackRows: EnrichedTrack entero, sin recortes
  return rows.map(row => ({
    trackId: row.track_id,
    playCount: row.play_count,
    totalMs: row.total_ms,
    track: trackMap.get(row.track_id) ?? null,
  }));
}

/** Formatear fila de artist top-albums */
export function formatArtistAlbumRow(db: Db, row: { album_id: string; play_count: number; total_ms: number }) {
  return {
    albumId: row.album_id,
    playCount: row.play_count,
    totalMs: row.total_ms,
    album: lookupAlbum(db, row.album_id),
  };
}
