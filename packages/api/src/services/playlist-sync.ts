import { sql } from 'drizzle-orm';
import { getDb } from '../db/connection.js';
import { spotifyPlaylists } from '../db/schema.js';
import { rebuildPlaylistSearchIndex } from '../db/queries/index.js';
import { spotifyFetch } from './spotify-client.js';
import { upsertTrack } from './ingestion.js';
import { getAllActiveUsersWithTokens } from './user-manager.js';
import type { SpotifyPlaylistsResponse, SpotifyPlaylistTracksResponse, SpotifyTrack } from '../types/spotify.js';
import { createLogger } from './logger.js';
import { PLAYLIST_PAGE_SIZE } from '../constants.js';

const log = createLogger('playlist-sync');
function isAlgorithmic(ownerId: string): boolean {
  return ownerId === 'spotify';
}

export function syncCreatedPlaylistToLibrary(input: {
  userId: number;
  spotifyPlaylistId: string;
  name: string;
  ownerName: string | null;
  imageUrl?: string | null;
  snapshotId?: string | null;
  trackIds: string[];
}): number {
  const db = getDb();
  const now = new Date().toISOString();
  const existing = db.all(sql`
    SELECT id FROM spotify_playlists
    WHERE user_id = ${input.userId} AND spotify_id = ${input.spotifyPlaylistId}
  `)[0] as { id: number } | undefined;

  let playlistId: number;
  if (existing) {
    playlistId = existing.id;
    db.run(sql`
      UPDATE spotify_playlists SET
        name = ${input.name},
        image_url = ${input.imageUrl ?? null},
        owner_name = ${input.ownerName},
        is_owned = 1,
        is_algorithmic = 0,
        track_count = ${input.trackIds.length},
        snapshot_id = ${input.snapshotId ?? null},
        last_synced_at = ${now},
        updated_at = ${now}
      WHERE id = ${playlistId}
    `);
  } else {
    const row = db.insert(spotifyPlaylists).values({
      userId: input.userId,
      spotifyId: input.spotifyPlaylistId,
      name: input.name,
      imageUrl: input.imageUrl ?? null,
      ownerName: input.ownerName,
      isOwned: true,
      isAlgorithmic: false,
      trackCount: input.trackIds.length,
      snapshotId: input.snapshotId ?? null,
      lastSyncedAt: now,
    }).returning().get();
    playlistId = row.id;
  }

  db.run(sql`DELETE FROM spotify_playlist_tracks WHERE playlist_id = ${playlistId}`);
  for (let i = 0; i < input.trackIds.length; i++) {
    db.run(sql`
      INSERT OR IGNORE INTO spotify_playlist_tracks (playlist_id, track_id, position, added_at)
      VALUES (${playlistId}, ${input.trackIds[i]}, ${i}, ${now})
    `);
  }

  return playlistId;
}

/** Los temas de una playlist tal como los tiene spotify (sin ficheros locales). null =
 *  spotify falló a mitad: una lista truncada se leería como temas que ya no están */
export async function fetchPlaylistTracks(userId: number, spotifyPlaylistId: string): Promise<{ track: SpotifyTrack; addedAt: string | null }[] | null> {
  const items: { track: SpotifyTrack; addedAt: string | null }[] = [];
  let offset = 0;
  while (true) {
    const res = await spotifyFetch<SpotifyPlaylistTracksResponse>(
      `/playlists/${spotifyPlaylistId}/tracks`,
      { userId, params: { limit: String(PLAYLIST_PAGE_SIZE), offset: String(offset) } },
    );
    if (!res) return null;
    if (res.items.length === 0) break;
    for (const item of res.items) {
      if (item.track && !item.is_local) items.push({ track: item.track, addedAt: item.added_at || null });
    }
    offset += res.items.length;
    if (!res.next) break;
  }
  return items;
}

// null = spotify falló a mitad de la paginación: reemplazar con lo recogido dejaría la
// playlist truncada (y con el snapshot nuevo ya guardado, no se volvería a sincronizar
// hasta que cambiase en spotify), así que no se toca nada
async function syncPlaylistTracks(userId: number, spotifyPlaylistId: string, dbPlaylistId: number): Promise<number | null> {
  const items = await fetchPlaylistTracks(userId, spotifyPlaylistId);
  if (!items) return null;
  // upsert track/album/artists en nuestra DB; upsertTrack redirige el id al canónico
  // (gemelo isrc) antes de guardarlo, así que se lee después. Por tramos y cediendo el
  // main thread entre ellos: una playlist de miles de temas lo congelaría de un golpe
  const collected: { trackId: string; position: number; addedAt: string | null }[] = [];
  for (const [position, { track, addedAt }] of items.entries()) {
    if (position > 0 && position % PLAYLIST_PAGE_SIZE === 0) await new Promise(setImmediate);
    upsertTrack(track);
    collected.push({ trackId: track.id, position, addedAt });
  }

  // reemplazar todos los tracks de esta playlist
  const db = getDb();
  db.run(sql`DELETE FROM spotify_playlist_tracks WHERE playlist_id = ${dbPlaylistId}`);
  for (const t of collected) {
    db.run(sql`
      INSERT OR IGNORE INTO spotify_playlist_tracks (playlist_id, track_id, position, added_at)
      VALUES (${dbPlaylistId}, ${t.trackId}, ${t.position}, ${t.addedAt})
    `);
  }

  return collected.length;
}

// snapshot a NULL = el siguiente sync la ve como cambiada y vuelve a pedir sus tracks
function resetPlaylistSnapshot(dbPlaylistId: number): void {
  getDb().run(sql`UPDATE spotify_playlists SET snapshot_id = NULL WHERE id = ${dbPlaylistId}`);
}

// refresco manual de UNA playlist desde su detalle: re-sincroniza los tracks aunque
// el snapshot no haya cambiado (lo pide el usuario) sin paginar la biblioteca entera.
// devuelve false si la playlist no es del usuario o spotify no la sirve
export async function syncLibraryPlaylist(userId: number, dbPlaylistId: number): Promise<boolean> {
  const db = getDb();
  const row = db.get(sql`
    SELECT spotify_id FROM spotify_playlists WHERE id = ${dbPlaylistId} AND user_id = ${userId}
  `) as { spotify_id: string } | undefined;
  if (!row) return false;

  const pl = await spotifyFetch<SpotifyPlaylistsResponse['items'][number]>(`/playlists/${row.spotify_id}`, { userId });
  if (!pl) return false;

  const now = new Date().toISOString();
  db.run(sql`
    UPDATE spotify_playlists SET
      name = ${pl.name},
      image_url = ${pl.images?.[0]?.url ?? null},
      owner_name = ${pl.owner.display_name},
      is_algorithmic = ${isAlgorithmic(pl.owner.id) ? 1 : 0},
      track_count = ${pl.tracks.total},
      snapshot_id = ${pl.snapshot_id},
      last_synced_at = ${now},
      updated_at = ${now}
    WHERE id = ${dbPlaylistId}
  `);
  const count = await syncPlaylistTracks(userId, row.spotify_id, dbPlaylistId);
  if (count === null) {
    resetPlaylistSnapshot(dbPlaylistId);
    return false;
  }
  rebuildPlaylistSearchIndex(db, userId);
  log.info(`~ ${pl.name} (${count} tracks, manual refresh)`);
  return true;
}

export async function syncUserPlaylists(userId: number): Promise<void> {
  const db = getDb();
  const seenSpotifyIds = new Set<string>();
  let offset = 0;
  // la fase de borrado sólo es segura con la biblioteca ENTERA vista: una página fallida
  // (spotifyFetch devuelve null) cortaba la paginación y se borraban todas las playlists
  // no vistas — con sus generated_playlists — para re-añadirlas en el siguiente tick
  // (2026-10-08: 116 borradas; 2026-10-10: 208)
  let listingComplete = true;
  let libraryTotal = 0;

  log.info(`sincronizando playlists para usuario ${userId}...`);

  // paginar todas las playlists del usuario
  while (true) {
    const res = await spotifyFetch<SpotifyPlaylistsResponse>(
      '/me/playlists',
      { userId, params: { limit: '50', offset: String(offset) } },
    );
    if (!res) {
      listingComplete = false;
      break;
    }
    libraryTotal = res.total;
    if (res.items.length === 0) break;

    for (const pl of res.items) {
      seenSpotifyIds.add(pl.id);

      // ignorar playlists sin tracks
      if (pl.tracks.total === 0) continue;

      const now = new Date().toISOString();

      // buscar en DB
      const existing = db.all(sql`
        SELECT id, snapshot_id FROM spotify_playlists
        WHERE user_id = ${userId} AND spotify_id = ${pl.id}
      `)[0] as { id: number; snapshot_id: string | null } | undefined;

      if (!existing) {
        // nueva playlist — insertar y sincronizar tracks
        const row = db.insert(spotifyPlaylists).values({
          userId,
          spotifyId: pl.id,
          name: pl.name,
          imageUrl: pl.images?.[0]?.url ?? null,
          ownerName: pl.owner.display_name,
          isOwned: pl.owner.id !== 'spotify' && pl.tracks.total > 0, // heuristic: si no es de spotify
          isAlgorithmic: isAlgorithmic(pl.owner.id),
          trackCount: pl.tracks.total,
          snapshotId: pl.snapshot_id,
          lastSyncedAt: now,
        }).returning().get();

        const count = await syncPlaylistTracks(userId, pl.id, row.id);
        if (!count) {
          // solo tenía tracks locales, o spotify falló a mitad (el siguiente tick la
          // vuelve a dar de alta) — eliminar
          db.run(sql`DELETE FROM spotify_playlist_tracks WHERE playlist_id = ${row.id}`);
          db.run(sql`DELETE FROM spotify_playlists WHERE id = ${row.id}`);
          continue;
        }
        log.info(`+ ${pl.name} (${count} tracks)`);
      } else if (existing.snapshot_id !== pl.snapshot_id) {
        // snapshot cambió — actualizar metadata y re-sincronizar tracks
        db.run(sql`
          UPDATE spotify_playlists SET
            name = ${pl.name},
            image_url = ${pl.images?.[0]?.url ?? null},
            owner_name = ${pl.owner.display_name},
            is_algorithmic = ${isAlgorithmic(pl.owner.id) ? 1 : 0},
            track_count = ${pl.tracks.total},
            snapshot_id = ${pl.snapshot_id},
            last_synced_at = ${now},
            updated_at = ${now}
          WHERE id = ${existing.id}
        `);

        const count = await syncPlaylistTracks(userId, pl.id, existing.id);
        if (count === null) {
          resetPlaylistSnapshot(existing.id);
          log.warn(`~ ${pl.name}: spotify falló a mitad de los tracks, se reintenta en el próximo sync`);
        } else {
          log.info(`~ ${pl.name} (${count} tracks, snapshot changed)`);
        }
      } else {
        // sin cambios — solo actualizar timestamp
        db.run(sql`UPDATE spotify_playlists SET last_synced_at = ${now} WHERE id = ${existing.id}`);
      }
    }

    offset += res.items.length;
    if (!res.next) break;
  }

  if (!listingComplete || seenSpotifyIds.size < libraryTotal) {
    log.warn(`usuario ${userId}: biblioteca incompleta (${seenSpotifyIds.size}/${libraryTotal}), no se borra ninguna playlist`);
    rebuildPlaylistSearchIndex(db, userId);
    return;
  }

  // eliminar playlists que ya no están en spotify
  const dbPlaylists = db.all(sql`
    SELECT id, spotify_id, name FROM spotify_playlists WHERE user_id = ${userId}
  `) as { id: number; spotify_id: string; name: string }[];

  for (const dbPl of dbPlaylists) {
    if (!seenSpotifyIds.has(dbPl.spotify_id)) {
      db.run(sql`DELETE FROM spotify_playlist_tracks WHERE playlist_id = ${dbPl.id}`);
      db.run(sql`DELETE FROM spotify_playlists WHERE id = ${dbPl.id}`);
      db.run(sql`DELETE FROM generated_playlist_tracks WHERE playlist_id IN (
        SELECT id FROM generated_playlists WHERE spotify_playlist_id = ${dbPl.spotify_id} AND user_id = ${userId}
      )`);
      db.run(sql`DELETE FROM generated_playlists WHERE spotify_playlist_id = ${dbPl.spotify_id} AND user_id = ${userId}`);
      log.info(`- ${dbPl.name} (removed)`);
    }
  }

  rebuildPlaylistSearchIndex(db, userId);
  log.info(`usuario ${userId}: ${seenSpotifyIds.size} playlists sincronizadas`);
}

export async function syncAllUsersPlaylists(): Promise<void> {
  const users = getAllActiveUsersWithTokens();
  for (const { userId } of users) {
    try {
      await syncUserPlaylists(userId);
    } catch (err) {
      log.error(`error usuario ${userId}:`, err);
    }
  }
}
