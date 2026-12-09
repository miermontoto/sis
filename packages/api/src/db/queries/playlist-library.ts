import { sql } from 'drizzle-orm';
import type { Db } from './helpers.js';
import { playDuration, trackArtistsFor, trackArtistsWhere, trackMergeMembers } from './helpers.js';
import type { PlaylistPresenceItem } from '@sis/shared';

export interface LibraryPlaylistRow {
  id: number;
  spotify_id: string;
  name: string;
  image_url: string | null;
  owner_name: string | null;
  is_owned: number;
  is_algorithmic: number;
  track_count: number;
  last_synced_at: string | null;
  created_at: string;
}

/** Playlists del usuario (metadata ligera, sin stats pesados) */
export function getLibraryPlaylists(db: Db, userId: number, limit: number, offset: number): { items: LibraryPlaylistRow[]; total: number } {
  const items = db.all(sql`
    SELECT id, spotify_id, name, image_url, owner_name,
           is_owned, is_algorithmic, track_count,
           last_synced_at, created_at
    FROM spotify_playlists sp
    WHERE sp.user_id = ${userId}
      AND EXISTS (SELECT 1 FROM spotify_playlist_tracks spt WHERE spt.playlist_id = sp.id)
    -- lo recién refrescado primero: updated_at sólo se escribe cuando el snapshot
    -- de spotify cambió de verdad (last_synced_at se toca en cada sync para TODAS
    -- las filas, así que no distingue nada). el id desempata para que la paginación
    -- por offset no baraje filas entre páginas
    ORDER BY sp.updated_at DESC, sp.id DESC
    LIMIT ${limit} OFFSET ${offset}
  `) as LibraryPlaylistRow[];

  const totalRow = db.all(sql`
    SELECT COUNT(*) as count FROM spotify_playlists sp
    WHERE sp.user_id = ${userId}
      AND EXISTS (SELECT 1 FROM spotify_playlist_tracks spt WHERE spt.playlist_id = sp.id)
  `)[0] as { count: number };

  return { items, total: totalRow.count };
}

export interface PlaylistTrackStatRow {
  track_id: string;
  position: number;
  added_at: string | null;
  play_count: number;
  total_ms: number;
  last_played: string | null;
}

/** Stats por track de una playlist */
export function getPlaylistTrackStats(db: Db, playlistId: number, userId: number, sort: 'time' | 'plays' = 'time'): PlaylistTrackStatRow[] {
  const orderCol = sort === 'plays' ? 'play_count' : 'total_ms';
  return db.all(sql`
    SELECT
      spt.track_id,
      spt.position,
      spt.added_at,
      COALESCE(stats.play_count, 0) as play_count,
      COALESCE(stats.total_ms, 0) as total_ms,
      stats.last_played
    FROM spotify_playlist_tracks spt
    LEFT JOIN (
      SELECT lh.track_id, COUNT(*) as play_count, SUM(${playDuration()}) as total_ms, MAX(lh.played_at) as last_played
      FROM listening_history lh
      JOIN tracks t ON t.spotify_id = lh.track_id
      WHERE lh.user_id = ${userId}
        -- acotar el agregado a los tracks de la playlist: sin esto se agrega el historial
        -- entero (~350k filas) para luego descartar casi todo en el LEFT JOIN
        AND lh.track_id IN (SELECT track_id FROM spotify_playlist_tracks WHERE playlist_id = ${playlistId})
      GROUP BY lh.track_id
    ) stats ON stats.track_id = spt.track_id
    WHERE spt.playlist_id = ${playlistId}
    ORDER BY ${sql.raw(orderCol)} DESC, spt.position ASC
  `) as PlaylistTrackStatRow[];
}

export interface PlaylistGenreRow {
  genre: string;
  play_count: number;
}

/** Distribución de géneros de una playlist (basado en artistas de los tracks) */
export function getPlaylistGenres(db: Db, playlistId: number, userId: number, limit = 20): PlaylistGenreRow[] {
  return db.all(sql`
    SELECT genre.value as genre, COUNT(*) as play_count
    FROM spotify_playlist_tracks spt
    JOIN ${trackArtistsWhere(userId, col => sql`${col('track_id')} IN (SELECT track_id FROM spotify_playlist_tracks WHERE playlist_id = ${playlistId})`)} ta ON ta.track_id = spt.track_id
    JOIN artists a ON a.spotify_id = ta.artist_id
    JOIN json_each(a.genres) genre
    WHERE spt.playlist_id = ${playlistId}
    GROUP BY genre.value
    ORDER BY play_count DESC
    LIMIT ${limit}
  `) as PlaylistGenreRow[];
}

export interface PlaylistSeriesRow {
  period: string;
  play_count: number;
  total_ms: number;
}

/** Serie temporal de escuchas para una playlist */
export function getPlaylistSeries(db: Db, playlistId: number, userId: number, granularity = 'month'): PlaylistSeriesRow[] {
  const dateTrunc = granularity === 'month'
    ? sql`strftime('%Y-%m', lh.played_at)`
    : granularity === 'week'
    ? sql`strftime('%Y-W%W', lh.played_at)`
    : sql`date(lh.played_at)`;

  return db.all(sql`
    SELECT ${dateTrunc} as period, COUNT(*) as play_count, SUM(${playDuration()}) as total_ms
    FROM listening_history lh
    JOIN tracks t ON t.spotify_id = lh.track_id
    WHERE lh.user_id = ${userId}
      AND lh.track_id IN (SELECT track_id FROM spotify_playlist_tracks WHERE playlist_id = ${playlistId})
    GROUP BY period
    ORDER BY period ASC
  `) as PlaylistSeriesRow[];
}

/** En qué playlists aparece un track (o cualquier tema de su grupo de merge) */
export function getTrackPlaylistPresence(db: Db, trackId: string, userId: number): PlaylistPresenceItem[] {
  return getTracksPlaylistPresence(db, [trackId], userId)[trackId];
}

/** Pertenencia de un LOTE de temas, para pintar un badge por fila de lista sin
 *  una consulta por fila. La respuesta trae TODOS los ids preguntados —los
 *  vacíos incluidos— porque el cliente distingue "en ninguna" de "aún no lo sé".
 *  Un tema está en la playlist si lo está cualquiera de su grupo de merge: los
 *  gemelos isrc ya los resuelve el sync (upsertTrack redirige el id antes de guardarlo) */
export function getTracksPlaylistPresence(db: Db, trackIds: string[], userId: number): Record<string, PlaylistPresenceItem[]> {
  const byTrack: Record<string, PlaylistPresenceItem[]> = Object.fromEntries(trackIds.map(id => [id, []]));
  if (trackIds.length === 0) return byTrack;

  const rows = db.all(sql`
    SELECT DISTINCT m.asked as trackId, sp.id, sp.spotify_id as spotifyId, sp.name,
           sp.image_url as imageUrl, sp.is_owned as isOwned
    FROM ${trackMergeMembers(userId, trackIds)} m
    CROSS JOIN spotify_playlist_tracks spt CROSS JOIN spotify_playlists sp
    WHERE spt.track_id = m.member AND sp.id = spt.playlist_id AND sp.user_id = ${userId}
    ORDER BY sp.name ASC
  `) as Array<PlaylistPresenceItem & { trackId: string }>;
  // CROSS JOIN fija el orden (el grupo no tiene estadísticas): con JOIN recorría todas
  // las playlists del usuario en vez de ir por idx_spt_track

  for (const { trackId, ...playlist } of rows) byTrack[trackId]?.push(playlist);
  return byTrack;
}

export interface SongEvidence { id: string; isrc: string | null; durationMs: number | null }

/** El grupo de merge de un tema con su evidencia de identidad: con qué se reconoce la
 *  canción entre los temas que tiene spotify (isSameSong, ingestion/upsert.ts). */
export function getTrackSongEvidence(db: Db, trackId: string, userId: number): SongEvidence[] {
  return db.all(sql`
    SELECT m.member AS id, NULLIF(t.isrc, '') AS isrc, t.duration_ms AS durationMs
    FROM ${trackMergeMembers(userId, [trackId])} m
    LEFT JOIN tracks t ON t.spotify_id = m.member
  `) as SongEvidence[];
}

/** En qué playlists aparece un artista (por tracks, position 0) */
export function getArtistPlaylistPresence(db: Db, artistId: string, userId: number): PlaylistPresenceItem[] {
  return db.all(sql`
    SELECT DISTINCT sp.id, sp.spotify_id as spotifyId, sp.name, sp.image_url as imageUrl
    FROM spotify_playlist_tracks spt
    JOIN spotify_playlists sp ON sp.id = spt.playlist_id AND sp.user_id = ${userId}
    JOIN ${trackArtistsFor(userId)} ta ON ta.track_id = spt.track_id AND ta.artist_id = ${artistId}
    ORDER BY sp.name ASC
  `) as PlaylistPresenceItem[];
}

/** En qué playlists aparece un álbum (por tracks) */
export function getAlbumPlaylistPresence(db: Db, albumId: string, userId: number): PlaylistPresenceItem[] {
  return db.all(sql`
    SELECT DISTINCT sp.id, sp.spotify_id as spotifyId, sp.name, sp.image_url as imageUrl
    FROM spotify_playlist_tracks spt
    JOIN spotify_playlists sp ON sp.id = spt.playlist_id AND sp.user_id = ${userId}
    JOIN tracks t ON t.spotify_id = spt.track_id AND t.album_id = ${albumId}
    ORDER BY sp.name ASC
  `) as PlaylistPresenceItem[];
}
