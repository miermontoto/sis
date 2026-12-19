import { sql, inArray } from 'drizzle-orm';
import fs from 'fs';
import path from 'path';
import { getDb } from '../../db/connection.js';
import { artists, albums, tracks } from '../../db/schema.js';
import { reconcileTrackArtists, pickAlbumCover, SPOTIFY_VIDEO_IMAGE_TYPE } from './upsert.js';
import { spotifyFetch } from '../spotify-client.js';
import type { SpotifyArtistsBatchResponse, SpotifyAlbumsBatchResponse, SpotifyAlbumTracksResponse, SpotifyArtistAlbumsResponse } from '../../types/spotify.js';
import { MB_DELAY_MS, MB_MIN_SCORE, TRACK_DURATION_PENDING, TRACK_DURATION_NOT_FOUND, ARTIST_IMAGE_MAX_PER_CYCLE, ARTIST_BATCH_SIZE, ALBUM_TRACKLIST_RECHECK_MS } from '../../constants.js';
import { withoutRemasterSuffix } from '@sis/shared';
import { createLogger } from '../logger.js';
import { isTransientStatus } from '../http-retry.js';
import { syntheticIdPredicate } from '../ids.js';
import { upsertName, upsertOriginalName } from '../entity-names.js';
import { mbFetch, searchVerifiedRecording } from './identity.js';

const log = createLogger('metadata');
const now = () => new Date().toISOString();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// directorio para portadas descargadas
const COVERS_DIR = path.resolve(process.env.DATABASE_PATH || './data/sis.db', '..', 'covers');
fs.mkdirSync(COVERS_DIR, { recursive: true });

// asegurar que todos los tracks de un álbum están en la DB (fetch de Spotify si faltan).
// `force` se salta el plazo de ALBUM_TRACKLIST_RECHECK_MS: lo usan los caminos que actúan
// sobre el tracklist local entero (encolar el disco, el Play de una colección), donde
// un hueco es un tema que no suena; la página del álbum sólo lo enseña
export async function ensureFullAlbumTracks(albumId: string, totalTracks: number | null, userId: number, { force = false } = {}): Promise<void> {
  if (!totalTracks || albumId.startsWith('local:') || albumId.startsWith('import:')) return;

  const db = getDb();
  // los tracks sintéticos (import:/local:) no cuentan como "disc pendiente": nunca vienen
  // en el tracklist de Spotify, así que contarlos hacía refetch en CADA visita del álbum
  const row = db.all(sql`
    SELECT count(*) as c,
           sum(CASE WHEN disc_number IS NULL
                     AND spotify_id NOT LIKE 'local:%' AND spotify_id NOT LIKE 'import:%'
               THEN 1 ELSE 0 END) as missing_disc
    FROM tracks
    WHERE album_id = ${albumId}
  `)[0] as { c: number; missing_disc: number | null };
  if (row.c >= totalTracks && (row.missing_disc ?? 0) === 0) return;

  // el recuento sólo dice que faltan filas, no que spotify vaya a traer otras: en las
  // ediciones aniversario/deluxe los barridos de gemelos isrc+duración vuelven a plegar
  // en el álbum original lo que se inserta aquí, y cada visita repetía el fetch y las
  // escrituras (la de 10-07 de RAM 10th Anniversary, 11.8s). Un tracklist terminado vale
  // ALBUM_TRACKLIST_RECHECK_MS
  const checked = db.get(sql`SELECT tracklist_checked_at as at FROM albums WHERE spotify_id = ${albumId}`) as { at: string | null } | undefined;
  if (!force && checked?.at && Date.now() - Date.parse(checked.at) < ALBUM_TRACKLIST_RECHECK_MS) return;

  const data = await spotifyFetch<SpotifyAlbumTracksResponse>(`/albums/${albumId}/tracks`, {
    userId, params: { limit: '50' },
  });
  if (!data?.items) return;

  for (const item of data.items) {
    for (const artist of item.artists) {
      if (!artist.name) continue;
      db.insert(artists)
        .values({ spotifyId: artist.id, name: artist.name, updatedAt: now() })
        .onConflictDoUpdate({ target: artists.spotifyId, set: { name: artist.name, updatedAt: now() } })
        .run();
    }

    db.insert(tracks)
      .values({
        spotifyId: item.id, name: item.name, albumId,
        durationMs: item.duration_ms, trackNumber: item.track_number, discNumber: item.disc_number,
        explicit: item.explicit, updatedAt: now(),
      })
      .onConflictDoUpdate({
        target: tracks.spotifyId,
        set: { name: upsertName('tracks', item.name), originalName: upsertOriginalName('tracks', item.name), trackNumber: item.track_number, discNumber: item.disc_number, durationMs: item.duration_ms, updatedAt: now() },
      })
      .run();

    reconcileTrackArtists(db, item.id, item.artists.filter(a => a.id).map(a => a.id));
  }

  let next = data.next;
  while (next) {
    const url = new URL(next);
    // `endpoint`, no `path`: ese nombre es el módulo 'path' importado arriba
    const endpoint = url.pathname.replace(/^\/v1/, '') + url.search;
    const page = await spotifyFetch<SpotifyAlbumTracksResponse>(endpoint, { userId });
    // una página fallida deja el tracklist a medias: sin sello, la próxima visita reintenta
    if (!page?.items) return;
    for (const item of page.items) {
      for (const artist of item.artists) {
        if (!artist.name) continue;
        db.insert(artists)
          .values({ spotifyId: artist.id, name: artist.name, updatedAt: now() })
          .onConflictDoUpdate({ target: artists.spotifyId, set: { name: artist.name, updatedAt: now() } })
          .run();
      }
      db.insert(tracks)
        .values({
          spotifyId: item.id, name: item.name, albumId,
          durationMs: item.duration_ms, trackNumber: item.track_number, discNumber: item.disc_number,
          explicit: item.explicit, updatedAt: now(),
        })
        .onConflictDoUpdate({
          target: tracks.spotifyId,
          set: { name: upsertName('tracks', item.name), originalName: upsertOriginalName('tracks', item.name), trackNumber: item.track_number, discNumber: item.disc_number, durationMs: item.duration_ms, updatedAt: now() },
        })
        .run();
      reconcileTrackArtists(db, item.id, item.artists.filter(a => a.id).map(a => a.id));
    }
    next = page.next;
  }

  db.run(sql`UPDATE albums SET tracklist_checked_at = ${now()} WHERE spotify_id = ${albumId}`);
}

// refrescar fotos y metadata de artistas consultando /artists en lotes de 50.
// userId: cualquier usuario activo cuyo token se usa para la API
//
// barrido rotatorio, no "solo los que faltan": la foto de un artista cambia con el
// tiempo y la única fuente es este endpoint (recently-played no trae imágenes de
// artista), así que un filtro `image_url IS NULL` pedía cada artista UNA vez en su
// vida y el historial de artist_images se quedaba congelado. se ordena por
// image_checked_at ASC (NULL = nunca comprobado, primero) y se capa por ciclo: el
// catálogo entero rota en unos días sin gastar la cuota de golpe.
//
// image_url sigue con la convención de centinela ('' = consultado y spotify no tiene
// foto), pero ya no decide a quién se pide: los delistados —que spotify devuelve como
// null dentro del lote— también sellan image_checked_at para no atascar la cabeza de
// la cola ciclo tras ciclo.
export async function enrichArtistMetadata(userId: number) {
  const db = getDb();
  const pending = db.all(sql`
    SELECT spotify_id FROM artists
    WHERE spotify_id NOT LIKE 'local:%' AND spotify_id NOT LIKE 'import:%'
    ORDER BY image_checked_at ASC
    LIMIT ${ARTIST_IMAGE_MAX_PER_CYCLE}
  `) as { spotify_id: string }[];

  if (pending.length === 0) return;
  log.info(`refrescando fotos de ${pending.length} artistas...`);

  let changed = 0;

  for (let i = 0; i < pending.length; i += ARTIST_BATCH_SIZE) {
    const batch = pending.slice(i, i + ARTIST_BATCH_SIZE).map(a => a.spotify_id);
    const data = await spotifyFetch<SpotifyArtistsBatchResponse>('/artists', { userId, params: { ids: batch.join(',') } });

    // sin respuesta no se sella nada: el lote entero vuelve a la cola del siguiente ciclo
    if (!data?.artists) continue;
    db.update(artists).set({ imageCheckedAt: now() }).where(inArray(artists.spotifyId, batch)).run();

    for (const artist of data.artists) {
      if (!artist) continue;
      const image = artist.images[0]?.url ?? '';
      // historial: el UNIQUE(artist_id, image_url) hace la deduplicación, así que solo
      // deja fila cuando spotify sirve una foto que no habíamos visto nunca
      if (image) {
        const inserted = db.run(sql`INSERT OR IGNORE INTO artist_images (artist_id, image_url, source) VALUES (${artist.id}, ${image}, 'spotify')`);
        if (inserted.changes) changed++;
      }
      db.update(artists)
        .set({
          // una foto elegida a mano manda sobre la de spotify: sin esto el barrido
          // revertiría el pick del usuario en cuanto le tocara turno
          imageUrl: sql`CASE WHEN image_pinned = 1 THEN image_url ELSE ${image} END`,
          genres: artist.genres,
          popularity: artist.popularity,
          updatedAt: now(),
        })
        .where(sql`spotify_id = ${artist.id}`)
        .run();
    }
  }

  log.info(`${changed} fotos de artista nuevas`);
}

// enriquecer álbumes sin artist_ids consultando /albums en lotes de 20 (límite del
// endpoint). la atribución de artista es imprescindible para ligar singles a sus
// álbumes/artistas en las gráficas de detalle y para el dedupe de álbumes; de paso
// se rellenan fecha/tipo/tracks/portada si faltan. los álbumes que spotify ya no
// devuelve (delistados) conservan artist_ids NULL y se reintentan en el siguiente ciclo.
export async function enrichAlbumMetadata(userId: number) {
  const db = getDb();
  // el NOT LIKE 'collection:%' es por los álbumes lógicos: viven en albums con
  // artist_ids NULL a propósito (ver db/queries/collections.ts), así que caerían justo
  // en este barrido y preguntarle a spotify por uno de sus ids es un 400 seguro
  const missing = db.all(
    sql`SELECT spotify_id FROM albums WHERE artist_ids IS NULL
      AND spotify_id NOT LIKE 'local:%' AND spotify_id NOT LIKE 'import:%'
      AND spotify_id NOT LIKE 'collection:%'`
  ) as { spotify_id: string }[];

  if (missing.length === 0) return;
  log.info(`${missing.length} álbumes sin artist_ids, enriqueciendo...`);

  const BATCH_SIZE = 20;
  let updated = 0;

  for (let i = 0; i < missing.length; i += BATCH_SIZE) {
    const ids = missing.slice(i, i + BATCH_SIZE).map(a => a.spotify_id).join(',');
    const data = await spotifyFetch<SpotifyAlbumsBatchResponse>('/albums', { userId, params: { ids } });

    if (!data?.albums) continue;

    for (const album of data.albums) {
      if (!album?.artists?.length) continue;
      db.update(albums)
        .set({
          artistIds: album.artists.map(a => a.id),
          releaseDate: sql`COALESCE(release_date, ${album.release_date ?? null})`,
          albumType: sql`COALESCE(album_type, ${album.album_type ?? null})`,
          totalTracks: sql`COALESCE(total_tracks, ${album.total_tracks ?? null})`,
          imageUrl: sql`COALESCE(image_url, ${pickAlbumCover(album.images)})`,
          updatedAt: now(),
        })
        .where(sql`spotify_id = ${album.id}`)
        .run();
      // asegurar filas de artista para los acreditados (enrichArtistMetadata les pone imagen)
      for (const a of album.artists) {
        if (!a.id || !a.name) continue;
        db.insert(artists)
          .values({ spotifyId: a.id, name: a.name, updatedAt: now() })
          .onConflictDoNothing()
          .run();
      }
      updated++;
    }
  }

  log.info(`${updated} álbumes con artist_ids completados`);
}

// reemplazar portadas de vídeo por el arte cuadrado del álbum. las variantes "vídeo"
// de un single traen una miniatura 16:9 (tipo de imagen ab6742d3) que se colaba como
// portada; se detectan por la URL y se refresca la portada propia vía /albums (en
// lotes de 20). si spotify solo ofrece miniatura de vídeo, se deja NULL (mejor sin
// portada que una de vídeo). limpia además el historial de portadas observadas.
export async function fixVideoCovers(userId: number) {
  const db = getDb();
  const likeVideo = `%/image/${SPOTIFY_VIDEO_IMAGE_TYPE}%`;

  // el historial de portadas nunca debe conservar miniaturas de vídeo
  db.run(sql`DELETE FROM album_covers WHERE image_url LIKE ${likeVideo}`);

  const affected = db.all(sql`
    SELECT spotify_id FROM albums
    WHERE image_url LIKE ${likeVideo}
      AND spotify_id NOT LIKE 'local:%' AND spotify_id NOT LIKE 'import:%'
  `) as { spotify_id: string }[];

  if (affected.length === 0) return;
  log.info(`${affected.length} álbumes con portada de vídeo, corrigiendo...`);

  const BATCH_SIZE = 20;
  let fixed = 0;

  for (let i = 0; i < affected.length; i += BATCH_SIZE) {
    const ids = affected.slice(i, i + BATCH_SIZE).map(a => a.spotify_id).join(',');
    const data = await spotifyFetch<SpotifyAlbumsBatchResponse>('/albums', { userId, params: { ids } });
    if (!data?.albums) continue;

    for (const album of data.albums) {
      if (!album?.id) continue;
      const cover = pickAlbumCover(album.images);
      db.update(albums)
        .set({ imageUrl: cover, updatedAt: now() })
        .where(sql`spotify_id = ${album.id}`)
        .run();
      if (cover) {
        db.run(sql`INSERT OR IGNORE INTO album_covers (album_id, image_url, source) VALUES (${album.id}, ${cover}, 'spotify')`);
        fixed++;
      }
    }
  }

  log.info(`${fixed} portadas de vídeo reemplazadas por arte del álbum`);
}

// paginación de /artists/{id}/albums
const ARTIST_ALBUMS_PAGE = 50;
const ARTIST_ALBUMS_MAX_PAGES = 10;

// artista principal (primer id) del JSON artist_ids de un álbum
function primaryArtistId(artistIdsJson: string | null): string | null {
  if (!artistIdsJson) return null;
  try {
    const arr = JSON.parse(artistIdsJson);
    return Array.isArray(arr) && arr[0] ? String(arr[0]) : null;
  } catch { return null; }
}

// clave de emparejamiento de lanzamientos hermanos: (nombre, fecha)
const coverKey = (name: string | null, date: string | null) => `${(name ?? '').toLowerCase()}|${date ?? ''}`;

// recuperar la portada de singles sin arte desde la discografía del artista. tras
// descartar las miniaturas de vídeo, un single "vídeo" queda sin portada aunque su
// variante de audio (mismo nombre y fecha) tenga arte cuadrado; se piden los álbumes
// del artista y se casa por (nombre, fecha). los que no tengan hermano con arte propio
// se marcan con image_url='' (buscado sin resultado, != NULL) para no reintentarlos
// cada ciclo (misma convención que enrichLocalAlbumCovers).
export async function recoverSingleCovers(userId: number) {
  const db = getDb();
  const missing = db.all(sql`
    SELECT spotify_id, name, release_date, artist_ids FROM albums
    WHERE album_type = 'single' AND image_url IS NULL AND artist_ids IS NOT NULL
      AND spotify_id NOT LIKE 'local:%' AND spotify_id NOT LIKE 'import:%'
  `) as { spotify_id: string; name: string | null; release_date: string | null; artist_ids: string }[];

  if (missing.length === 0) return;

  // agrupar por artista principal: una consulta de discografía por artista
  const byArtist = new Map<string, typeof missing>();
  for (const m of missing) {
    const artistId = primaryArtistId(m.artist_ids);
    if (!artistId) continue;
    const list = byArtist.get(artistId);
    if (list) list.push(m); else byArtist.set(artistId, [m]);
  }

  log.info(`recuperando portadas de ${missing.length} singles sin arte (${byArtist.size} artistas)...`);
  let recovered = 0;

  for (const [artistId, items] of byArtist) {
    // mapa (nombre|fecha) -> primera portada cuadrada hallada en la discografía
    const coverByKey = new Map<string, string>();
    let offset = 0;
    let fetchedOk = false;

    for (let page = 0; page < ARTIST_ALBUMS_MAX_PAGES; page++) {
      const res = await spotifyFetch<SpotifyArtistAlbumsResponse>(`/artists/${artistId}/albums`, {
        userId,
        params: { include_groups: 'album,single,compilation', limit: String(ARTIST_ALBUMS_PAGE), offset: String(offset) },
      });
      if (res === null) break; // error/rate-limit: no marcamos '' para reintentar luego
      fetchedOk = true;
      if (!res.items?.length) break;
      for (const al of res.items) {
        const cover = pickAlbumCover(al.images);
        if (!cover) continue;
        const k = coverKey(al.name, al.release_date);
        if (!coverByKey.has(k)) coverByKey.set(k, cover);
      }
      if (!res.next) break;
      offset += res.items.length;
    }

    if (!fetchedOk) continue; // no se pudo consultar: dejar NULL (reintento próximo ciclo)

    for (const m of items) {
      const cover = coverByKey.get(coverKey(m.name, m.release_date));
      if (cover) {
        db.update(albums).set({ imageUrl: cover, updatedAt: now() }).where(sql`spotify_id = ${m.spotify_id}`).run();
        db.run(sql`INSERT OR IGNORE INTO album_covers (album_id, image_url, source) VALUES (${m.spotify_id}, ${cover}, 'spotify')`);
        recovered++;
      } else {
        // sin hermano con arte propio: marcar buscado-sin-resultado para no reintentar
        db.update(albums).set({ imageUrl: '', updatedAt: now() }).where(sql`spotify_id = ${m.spotify_id}`).run();
      }
    }
  }

  log.info(`${recovered}/${missing.length} portadas de single recuperadas de la discografía del artista`);
}

// --- MusicBrainz + Cover Art Archive (portadas de álbumes locales / importados) ---

const CAA_BASE = 'https://coverartarchive.org';

// devuelve el valor de albums.image_url: la portada, '' = buscada sin resultado, o null =
// sin respuesta. un fallo transitorio no puede ser '': es definitivo y el álbum no volvía a buscarse
async function fetchMusicBrainzCover(artistName: string, albumName: string, albumId: string): Promise<string | null> {
  // buscar release en MusicBrainz
  const query = `release:${albumName} AND artist:${artistName}`;
  const data = await mbFetch<{ releases?: { id: string; score: number }[] }>(`/release?query=${encodeURIComponent(query)}&fmt=json&limit=1`);
  if (!data) return null;

  const release = data.releases?.[0];
  if (!release || release.score < MB_MIN_SCORE) return '';

  // descargar portada desde Cover Art Archive
  const caaUrl = `${CAA_BASE}/release/${release.id}/front`;
  const caaRes = await fetch(caaUrl, { redirect: 'follow' });
  if (!caaRes.ok) return isTransientStatus(caaRes.status) ? null : '';

  const contentType = caaRes.headers.get('content-type') ?? 'image/jpeg';
  const ext = contentType.includes('png') ? 'png' : 'jpg';
  const safeId = albumId.replace(/[^a-zA-Z0-9_:-]/g, '_');
  const filename = `${safeId}.${ext}`;

  const buffer = Buffer.from(await caaRes.arrayBuffer());
  fs.writeFileSync(path.join(COVERS_DIR, filename), buffer);

  return `/api/covers/${filename}`;
}

export async function enrichLocalAlbumCovers() {
  const db = getDb();
  // image_url NULL = no buscado aún, '' = buscado sin resultado. sólo álbumes con algún tema
  // acreditado: sin artista no hay búsqueda posible, y contarlos repetía el aviso cada pasada
  const missing = db.all(sql`
    SELECT al.spotify_id, al.name, a.name AS artist_name
    FROM albums al
    JOIN tracks t ON t.album_id = al.spotify_id
    JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.position = 0
    JOIN artists a ON a.spotify_id = ta.artist_id
    WHERE al.image_url IS NULL AND ${syntheticIdPredicate('al.spotify_id')}
    GROUP BY al.spotify_id
  `) as { spotify_id: string; name: string; artist_name: string }[];

  if (missing.length === 0) return;
  log.info(`${missing.length} álbumes locales sin portada, buscando en MusicBrainz...`);

  let updated = 0;

  for (const album of missing) {
    try {
      const coverUrl = await fetchMusicBrainzCover(album.artist_name, album.name, album.spotify_id);
      // guardar resultado (URL o '' para marcar como buscado sin resultado). sin respuesta
      // sigue en NULL y vuelve en la siguiente pasada
      if (coverUrl !== null) {
        db.update(albums)
          .set({ imageUrl: coverUrl, updatedAt: now() })
          .where(sql`spotify_id = ${album.spotify_id}`)
          .run();
      }
      if (coverUrl) {
        db.run(sql`INSERT OR IGNORE INTO album_covers (album_id, image_url, source) VALUES (${album.spotify_id}, ${coverUrl}, 'musicbrainz')`);
        updated++;
        log.info(`portada encontrada: ${album.artist_name} - ${album.name}`);
      }
    } catch (err) {
      log.error(`error buscando portada de "${album.name}":`, err);
    }

    await sleep(MB_DELAY_MS);
  }

  log.info(`${updated} álbumes locales actualizados con portada`);
}

// la cola de duraciones, una sola para last.fm y musicbrainz. estaba escrita dos veces y sólo
// la de last.fm (2026-07) excluía el -1: la de musicbrainz, de mayo, volvía a preguntar en
// cada pasada por todo lo que ya había dado por perdido
export function tracksPendingDuration() {
  return getDb().all(sql`
    SELECT t.spotify_id, t.name, a.name as artist_name
    FROM tracks t
    JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.position = 0
    JOIN artists a ON a.spotify_id = ta.artist_id
    WHERE t.duration_ms = ${TRACK_DURATION_PENDING} AND ${syntheticIdPredicate('t.spotify_id')}
  `) as { spotify_id: string; name: string; artist_name: string }[];
}

// null = sin respuesta. la segunda búsqueda, por el título sin remasterizar, no aporta mbid:
// en musicbrainz la remasterización suele ser otra grabación y un mbid de más acaba en un
// merge físico, pero su duración sí vale para la misma toma
async function searchTrackDuration(name: string, artistName: string): Promise<{ mbid?: string; lengthMs?: number } | null> {
  const exact = await searchVerifiedRecording(name, artistName);
  if (!exact) return null;
  if (exact.recording) return { mbid: exact.recording.id, lengthMs: exact.recording.length };

  const base = withoutRemasterSuffix(name);
  if (base === name) return {};
  await sleep(MB_DELAY_MS);
  const remaster = await searchVerifiedRecording(base, artistName);
  return remaster && { lengthMs: remaster.recording?.length };
}

export async function enrichImportTrackDurations() {
  const db = getDb();
  const missing = tracksPendingDuration();

  if (missing.length === 0) return;
  log.info(`${missing.length} tracks importados sin duración, buscando en MusicBrainz...`);

  let updated = 0;
  let unanswered = 0;
  for (const track of missing) {
    try {
      // la misma búsqueda verificada que la identidad (título Y crédito, frases citadas):
      // el top hit por score era a menudo otro tema, y su mbid acababa en un merge físico
      const found = await searchTrackDuration(track.name, track.artist_name);

      if (found) {
        // identidad gratis: la búsqueda ya está pagada, capturar el mbid del match
        // aunque no traiga length (la acreción nunca pisa un mbid previo)
        if (found.mbid) {
          db.run(sql`UPDATE tracks SET mbid = COALESCE(mbid, ${found.mbid}) WHERE spotify_id = ${track.spotify_id}`);
        }
        if (found.lengthMs) {
          db.run(sql`UPDATE tracks SET duration_ms = ${found.lengthMs}, updated_at = ${now()} WHERE spotify_id = ${track.spotify_id}`);
          updated++;
          log.info(`duración encontrada: ${track.artist_name} - ${track.name} (${Math.round(found.lengthMs / 1000)}s)`);
        } else {
          db.run(sql`UPDATE tracks SET duration_ms = ${TRACK_DURATION_NOT_FOUND}, updated_at = ${now()} WHERE spotify_id = ${track.spotify_id}`);
        }
      } else {
        // sin respuesta: sigue pendiente, sin marcar, para la siguiente pasada
        unanswered++;
      }
    } catch (err) {
      log.error(`error buscando duración de "${track.name}":`, err);
    }

    await sleep(MB_DELAY_MS);
  }

  log.info(`${updated} tracks importados actualizados con duración${unanswered ? `, ${unanswered} sin respuesta de musicbrainz` : ''}`);
}
