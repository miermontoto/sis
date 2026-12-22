import { START_STAMPED_SOURCES } from '../../db/queries/sweeps.js';
import { sql } from 'drizzle-orm';
import { getDb } from '../../db/connection.js';
import { artists, albums, tracks, trackArtists, listeningHistory } from '../../db/schema.js';
import { syntheticId, syntheticIdPredicate, syntheticPreference } from '../ids.js';
import { sourceNameIs, upsertName, upsertOriginalName } from '../entity-names.js';
import { rewriteMergeRules } from './merge-rules.js';
import { creditGuests, hasGuests } from './guest-credits.js';
import { TRACK_DEDUP_DURATION_TOLERANCE_MS, DEDUP_WINDOW_S, FULL_PLAY_TOLERANCE_MS } from '../../constants.js';
import type { SpotifyTrack, SpotifyPlayHistoryItem, SpotifyImage } from '../../types/spotify.js';
import type { SongEvidence } from '../../db/queries/playlist-library.js';

const now = () => new Date().toISOString();
const LOCAL_PREFIX = 'local:';

// spotify sirve dos tipos de portada: el arte cuadrado del álbum (tipo de imagen
// 'ab67616d') y una miniatura de vídeo/clip 16:9 (tipo 'ab6742d3'), esta última en
// las variantes "vídeo" de un single. no queremos la de vídeo como portada del álbum.
export const SPOTIFY_VIDEO_IMAGE_TYPE = 'ab6742d3';

export function isVideoCover(url: string | null | undefined): boolean {
  return !!url && url.includes('/image/' + SPOTIFY_VIDEO_IMAGE_TYPE);
}

// elegir la portada del álbum: primera imagen cuadrada que no sea miniatura de vídeo.
// null si solo hay portadas de vídeo (mejor sin portada que una de vídeo)
export function pickAlbumCover(images: SpotifyImage[] | undefined | null): string | null {
  if (!images?.length) return null;
  const proper = images.find(im =>
    !isVideoCover(im.url) && (im.width == null || im.height == null || im.width === im.height));
  return proper?.url ?? null;
}

// resuelve IDs para archivos locales, mutando el track in-place
// artistas: busca por nombre en DB, si existe usa su ID, si no genera local:hash
// álbum y track: siempre synthetic local:hash
export function resolveLocalFileIds(track: SpotifyTrack) {
  if (!track.is_local) return;

  const db = getDb();
  const primaryArtist = track.artists[0]?.name ?? 'Unknown Artist';

  // resolver artistas: preferir IDs reales de spotify sobre sintéticos (import:/local:)
  // para evitar vincular el local a un placeholder pendiente de resolver
  for (const artist of track.artists) {
    const existing = db.get(
      sql`SELECT spotify_id FROM artists WHERE LOWER(name) = LOWER(${artist.name})
          ORDER BY CASE
            WHEN spotify_id LIKE 'local:%' THEN 2
            WHEN spotify_id LIKE 'import:%' THEN 1
            ELSE 0
          END
          LIMIT 1`
    ) as { spotify_id: string } | undefined;

    artist.id = existing?.spotify_id ?? syntheticId(LOCAL_PREFIX, artist.name, artist.name);
  }

  // álbum: busca por nombre + artista en DB para reusar IDs existentes.
  // el lookup barre TODO el espacio sintético (local: e import:), no sólo local:.
  // los dos caminos acuñan el álbum como syntheticId(prefix, artista, álbum), así que
  // el cuerpo del hash es idéntico y sólo cambia el prefijo: en prod había 8 álbumes
  // partidos en import:<h> y local:<h> con el MISMO <h> ("2008 - Louis Vuitton Runway
  // Show Mix" = 65c4c03f7adeaab7 por duplicado) sólo porque cada lookup miraba el suyo.
  const albumName = track.album.name || 'Unknown Album';
  const primaryArtistId = track.artists[0]?.id;
  const existingAlbum = primaryArtistId ? db.get(
    sql`SELECT a.spotify_id FROM albums a
        WHERE ${sourceNameIs('a', albumName)} AND ${syntheticIdPredicate('a.spotify_id')}
          AND EXISTS (
            SELECT 1 FROM tracks t
            JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.position = 0
            WHERE t.album_id = a.spotify_id AND ta.artist_id = ${primaryArtistId}
          )
        ORDER BY ${syntheticPreference('a.spotify_id')}
        LIMIT 1`
  ) as { spotify_id: string } | undefined : undefined;
  track.album.id = existingAlbum?.spotify_id ?? syntheticId(LOCAL_PREFIX, primaryArtist, albumName);

  // track: busca por nombre+álbum en DB; fallback incluye álbum en el hash
  // para que tracks homónimos en álbumes distintos no colisionen.
  // mismo barrido sintético que el álbum, y con guard de duración: mismo título en el
  // mismo álbum puede ser otra grabación (una reprise, un corte alternativo), así que
  // sólo se reusa la fila si la duración cuadra. duración desconocida (<= 0, sintético
  // sin enriquecer) no bloquea — el nombre + artista + álbum ya son tres componentes.
  const existingTrack = db.get(
    sql`SELECT spotify_id FROM tracks
        WHERE ${sourceNameIs('tracks', track.name)} AND album_id = ${track.album.id}
          AND ${syntheticIdPredicate('spotify_id')}
          AND (duration_ms <= 0 OR ${track.duration_ms} <= 0
               OR ABS(duration_ms - ${track.duration_ms}) <= ${TRACK_DEDUP_DURATION_TOLERANCE_MS})
        ORDER BY ${syntheticPreference('spotify_id')}
        LIMIT 1`
  ) as { spotify_id: string } | undefined;
  track.id = existingTrack?.spotify_id ?? syntheticId(LOCAL_PREFIX, `${primaryArtist}\0${albumName}`, track.name);
}

// spotify sirve el mismo máster con un id por cada shell de álbum del lanzamiento
// (mercados, ediciones): "Open Hearts" de Hurry Up Tomorrow existe como 0stJVU… y como
// 0sTBOp… con el mismo isrc, la misma duración y un día de diferencia en release_date.
// cada play desde el shell gemelo acuñaba una fila propia, visible hasta el siguiente
// barrido de deduplicateTracks (y con ella un now playing que se vaciaba a mitad de
// canción). resolver al id ya conocido ANTES de insertar evita que el duplicado exista.
//
// la clave es isrc + duración: el isrc suelto no basta ni para proponer un merge —hay
// isrcs de sellos compartidos por temas distintos ("Saint Laurent" / "777")— y aquí el
// merge es físico. el nombre NO entra: el mismo máster se publica con créditos distintos
// ("CARNIVAL" / "CARNIVAL (feat. Rich The Kid, Playboi Carti)").
//
// muta track.id in-place como resolveLocalFileIds porque el llamante trabaja con ese id:
// pollCurrentlyPlaying lo compara contra polling_state e insertPlay escribe el historial
// con él. devuelve si hubo redirección, que decide qué metadatos puede pisar el upsert.
export function resolveDuplicateTrackId(track: SpotifyTrack): boolean {
  const isrc = track.external_ids?.isrc;
  if (track.is_local || !isrc || !(track.duration_ms > 0)) return false;

  // el propio track entra en la comparación, así que la elección es idempotente: ingerir
  // el canónico no lo desvía a su gemelo. desempate por id para que sea determinista
  const canonical = getDb().get(sql`
    SELECT spotify_id FROM tracks
    WHERE isrc = ${isrc}
      AND duration_ms > 0
      AND abs(duration_ms - ${track.duration_ms}) <= ${TRACK_DEDUP_DURATION_TOLERANCE_MS}
      AND spotify_id NOT LIKE 'import:%' AND spotify_id NOT LIKE 'local:%'
    ORDER BY (SELECT COUNT(*) FROM listening_history WHERE track_id = tracks.spotify_id) DESC,
             spotify_id ASC
    LIMIT 1
  `) as { spotify_id: string } | undefined;

  if (!canonical || canonical.spotify_id === track.id) return false;
  track.id = canonical.spotify_id;
  return true;
}

/** ¿Es este tema de spotify la canción de `song` (un grupo de merge con su evidencia)? El
 *  mismo id o un gemelo exacto con la regla de arriba, isrc + duración: lo que el sync de
 *  playlists habría redirigido al mismo canónico */
export function isSameSong(track: SpotifyTrack, song: SongEvidence[]): boolean {
  const isrc = track.external_ids?.isrc;
  return song.some(s => s.id === track.id || (!!isrc && s.isrc === isrc && !!s.durationMs && s.durationMs > 0
    && Math.abs(s.durationMs - track.duration_ms) <= TRACK_DEDUP_DURATION_TOLERANCE_MS));
}

// upsert de artistas, álbum y track, retornando si hubo inserción nueva
export function upsertTrack(track: SpotifyTrack) {
  resolveLocalFileIds(track);
  const redirected = resolveDuplicateTrackId(track);
  const db = getDb();

  // dedupe: si ya existe un álbum con mismo nombre + mismo artista primario, reusar su ID
  // en vez de crear un registro nuevo (evita álbumes duplicados entre mercados/ediciones
  // y entre fuentes sintéticas —import:/local:— y las reales de spotify)
  const primaryArtistId = track.album.artists?.[0]?.id;
  if (primaryArtistId && track.album.id) {
    const existing = db.get(sql`
      SELECT spotify_id FROM albums
      WHERE ${sourceNameIs('albums', track.album.name)}
        AND spotify_id != ${track.album.id}
        AND (
          json_extract(artist_ids, '$[0]') = ${primaryArtistId}
          OR EXISTS (
            SELECT 1 FROM tracks t
            JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.position = 0
            WHERE t.album_id = albums.spotify_id AND ta.artist_id = ${primaryArtistId}
          )
        )
      ORDER BY
        (SELECT COUNT(*) FROM tracks WHERE album_id = albums.spotify_id) DESC,
        (SELECT COUNT(*) FROM listening_history lh JOIN tracks tr ON tr.spotify_id = lh.track_id WHERE tr.album_id = albums.spotify_id) DESC,
        spotify_id ASC
      LIMIT 1
    `) as { spotify_id: string } | undefined;
    if (existing) track.album.id = existing.spotify_id;
  }

  // upsert álbum (incluye artist_ids del album-level de spotify)
  const albumArtistIds = track.album.artists?.map(a => a.id) ?? null;
  const albumCover = pickAlbumCover(track.album.images);
  db.insert(albums)
    .values({
      spotifyId: track.album.id,
      name: track.album.name,
      imageUrl: albumCover,
      artistIds: albumArtistIds,
      releaseDate: track.album.release_date,
      totalTracks: track.album.total_tracks,
      albumType: track.album.album_type,
      updatedAt: now(),
    })
    .onConflictDoUpdate({
      target: albums.spotifyId,
      set: {
        // un álbum renombrado a mano conserva su nombre (ver services/entity-names.ts)
        name: upsertName('albums', track.album.name),
        originalName: upsertOriginalName('albums', track.album.name),
        // solo sobrescribir con una portada propia; nunca degradar a una de vídeo ni
        // borrar la existente si este play solo trae miniatura de vídeo
        imageUrl: sql`COALESCE(${albumCover}, albums.image_url)`,
        artistIds: albumArtistIds ?? sql`albums.artist_ids`,
        updatedAt: now(),
      },
    })
    .run();

  // registrar portada observada (solo portadas propias, nunca miniaturas de vídeo)
  if (albumCover) {
    db.run(sql`INSERT OR IGNORE INTO album_covers (album_id, image_url, source) VALUES (${track.album.id}, ${albumCover}, 'spotify')`);
  }

  // un archivo local ya repartido conserva sus créditos: volver a acreditar lo que manda la
  // fuente devolvería el artista compuesto ("Daft Punk, Giorgio Moroder")
  const guestsCredited = !!track.is_local && hasGuests(track.id);

  // upsert artistas (ignorar nombres vacíos)
  for (const artist of guestsCredited ? [] : track.artists) {
    if (!artist.name) continue;
    db.insert(artists)
      .values({
        spotifyId: artist.id,
        name: artist.name,
        updatedAt: now(),
      })
      .onConflictDoUpdate({
        target: artists.spotifyId,
        set: { name: artist.name, updatedAt: now() },
      })
      .run();
  }

  // upsert track. isrc: evidencia de identidad multi-fuente — una observación fresca
  // de spotify gana siempre; sin isrc en la respuesta se conserva el valor previo
  // (incluido el centinela '' del harvest)
  const isrc = track.external_ids?.isrc ?? null;
  db.insert(tracks)
    .values({
      spotifyId: track.id,
      name: track.name,
      albumId: track.album.id,
      durationMs: track.duration_ms,
      trackNumber: track.track_number,
      discNumber: track.disc_number ?? 1,
      explicit: track.explicit,
      popularity: track.popularity,
      isrc,
      updatedAt: now(),
    })
    .onConflictDoUpdate({
      target: tracks.spotifyId,
      set: {
        // tras redirigir a un gemelo exacto, los metadatos del shell perdedor no pueden
        // pisar los del canónico: título y numeración son los de SU edición, y el título
        // parpadearía entre créditos según desde qué shell se reprodujese
        ...(redirected ? {} : {
          name: upsertName('tracks', track.name),
          originalName: upsertOriginalName('tracks', track.name),
          trackNumber: track.track_number,
          discNumber: track.disc_number ?? 1,
        }),
        durationMs: track.duration_ms,
        explicit: track.explicit,
        popularity: track.popularity,
        isrc: sql`COALESCE(${isrc}, tracks.isrc)`,
        updatedAt: now(),
      },
    })
    .run();

  // relación track-artistas: para tracks reales la respuesta de la API es autoritativa
  // (reconciliar, borrando créditos obsoletos); para archivos locales los ids se
  // resuelven por nombre y pueden variar entre plays, así que solo se acumulan.
  // tras redirigir a un gemelo tampoco es autoritativa: los créditos del shell perdedor
  // borrarían los del canónico ("CARNIVAL" a secas dejaría sin feats a "CARNIVAL
  // (feat. Rich The Kid, Playboi Carti)"), así que solo se siembran si no tiene ninguno
  const creditIds = track.artists.filter(a => a.id).map(a => a.id);
  const accreteCredits = () => creditIds.forEach((artistId, i) => {
    db.insert(trackArtists)
      .values({ trackId: track.id, artistId, position: i })
      .onConflictDoNothing()
      .run();
  });

  if (track.is_local) {
    if (guestsCredited) return;
    accreteCredits();
    creditGuests([track.id]);
  }
  else if (!redirected) reconcileTrackArtists(db, track.id, creditIds);
  else if (!db.get(sql`SELECT 1 FROM track_artists WHERE track_id = ${track.id} LIMIT 1`)) accreteCredits();
}

// reconcilia los créditos de un track con la lista autoritativa de spotify: upsert de
// cada artista en su posición y borrado de los que ya no figuran. spotify a veces
// migra un track a otra entidad homónima del mismo artista; acumular sin borrar
// (PK (track_id, artist_id), posición no única) deja dos artistas en la misma
// posición y el artista obsoleto duplica filas en los charts
export function reconcileTrackArtists(db: ReturnType<typeof getDb>, trackId: string, artistIds: string[]) {
  if (artistIds.length === 0) return;
  artistIds.forEach((artistId, i) => {
    db.insert(trackArtists)
      .values({ trackId, artistId, position: i })
      .onConflictDoUpdate({ target: [trackArtists.trackId, trackArtists.artistId], set: { position: i } })
      .run();
  });
  const ph = sql.join(artistIds.map(id => sql`${id}`), sql`, `);
  db.run(sql`DELETE FROM track_artists WHERE track_id = ${trackId} AND artist_id NOT IN (${ph})`);
}

// fusiona la relación track-artistas de un track origen en uno destino al unificar
// duplicados. el destino (canónico) es la fuente de verdad de sus artistas: solo se
// heredan los del origen si el destino no tiene ninguno (defensivo). así se evita el
// bug de arrastrar artistas de grabaciones homónimas distintas (p.ej. una versión en
// directo con feats. distintos) al canónico —que además colisionaban en la posición,
// no única en la PK (track_id, artist_id)—. reutiliza la conexión/transacción del
// llamante (no llama a getDb).
export function mergeTrackArtists(db: ReturnType<typeof getDb>, sourceTrackId: string, targetTrackId: string) {
  const targetCount = (db.get(
    sql`SELECT COUNT(*) as c FROM track_artists WHERE track_id = ${targetTrackId}`
  ) as { c: number }).c;

  // destino sin artistas: heredar los del origen con posiciones consecutivas limpias
  if (targetCount === 0) {
    const sourceArtists = db.all(
      sql`SELECT artist_id FROM track_artists WHERE track_id = ${sourceTrackId} ORDER BY position`
    ) as { artist_id: string }[];
    sourceArtists.forEach((a, i) => {
      db.run(sql`INSERT OR IGNORE INTO track_artists (track_id, artist_id, position)
        VALUES (${targetTrackId}, ${a.artist_id}, ${i})`);
    });
  }

  db.run(sql`DELETE FROM track_artists WHERE track_id = ${sourceTrackId}`);
}

// re-apunta TODAS las referencias de un track origen al destino y borra el origen:
// historial (ignorando colisiones del UNIQUE por played_at), créditos de artistas
// (via mergeTrackArtists), playlists, setlists, now playing y merge_rules. antes de
// borrar, hereda al destino la evidencia de identidad (isrc/mbid) que el origen tenga y
// al destino le falte (NULLIF trata el centinela '' como hueco rellenable). cuerpo común
// de todos los merges de tracks (dedup, import→real, identidad); reutiliza la conexión
// del llamante. cualquier tabla nueva con un track_id se añade AQUÍ: no hay FK que lo
// obligue y la referencia rota no da error, solo desaparece de donde se veía.
export function reassignTrackRefs(db: ReturnType<typeof getDb>, sourceTrackId: string, targetTrackId: string) {
  db.run(sql`
    UPDATE tracks SET
      isrc = COALESCE(NULLIF(isrc, ''), (SELECT NULLIF(isrc, '') FROM tracks WHERE spotify_id = ${sourceTrackId})),
      mbid = COALESCE(NULLIF(mbid, ''), (SELECT NULLIF(mbid, '') FROM tracks WHERE spotify_id = ${sourceTrackId}))
    WHERE spotify_id = ${targetTrackId}
  `);
  db.run(sql`UPDATE OR IGNORE listening_history SET track_id = ${targetTrackId} WHERE track_id = ${sourceTrackId}`);
  db.run(sql`DELETE FROM listening_history WHERE track_id = ${sourceTrackId}`);
  mergeTrackArtists(db, sourceTrackId, targetTrackId);
  db.run(sql`UPDATE OR IGNORE generated_playlist_tracks SET track_id = ${targetTrackId} WHERE track_id = ${sourceTrackId}`);
  db.run(sql`DELETE FROM generated_playlist_tracks WHERE track_id = ${sourceTrackId}`);
  db.run(sql`UPDATE OR IGNORE spotify_playlist_tracks SET track_id = ${targetTrackId} WHERE track_id = ${sourceTrackId}`);
  db.run(sql`DELETE FROM spotify_playlist_tracks WHERE track_id = ${sourceTrackId}`);
  // liked_tracks NO se repunta a propósito: guarda el id que tiene spotify (el unlike lo
  // necesita) y se cruza con el catálogo al leer por isrc + duración (liked-sync.ts)
  // atribución de setlists: es evidencia del usuario sobre el catálogo y el borrado
  // físico la perdía. sin OR IGNORE porque track_id no es único en concert_songs
  db.run(sql`UPDATE concert_songs SET track_id = ${targetTrackId} WHERE track_id = ${sourceTrackId}`);
  // el now playing guarda el id crudo que sirvió spotify: sin repuntarlo, fusionar el
  // track que está sonando vaciaba la tarjeta a mitad de canción (now-playing.ts busca
  // la fila y devuelve playing:false si no está) y sacaba al usuario del feed social
  db.run(sql`UPDATE polling_state SET last_currently_playing_track_id = ${targetTrackId}
    WHERE last_currently_playing_track_id = ${sourceTrackId}`);
  inheritRename(db, 'tracks', sourceTrackId, targetTrackId);
  reassignCreditOverrides(db, 'track', sourceTrackId, targetTrackId);
  reassignHidden(db, 'track', sourceTrackId, targetTrackId);
  reassignCollectionMembers(db, 'track', sourceTrackId, targetTrackId);
  reassignFavouriteItems(db, 'track', sourceTrackId, targetTrackId);
  // el tema movido de álbum: el movimiento sigue a la fila que sobrevive, salvo que el
  // usuario ya hubiera movido el destino (manda ése)
  db.run(sql`UPDATE OR IGNORE track_album_overrides SET track_id = ${targetTrackId} WHERE track_id = ${sourceTrackId}`);
  db.run(sql`DELETE FROM track_album_overrides WHERE track_id = ${sourceTrackId}`);
  rewriteMergeRules(db, 'track', sourceTrackId, targetTrackId);
  db.run(sql`DELETE FROM tracks WHERE spotify_id = ${sourceTrackId}`);
}

/** Pertenencia a una colección (álbum entero o tema suelto): sin repuntarla, el miembro
 *  se queda nombrando una fila borrada, sus plays —ya en el destino— dejan de contar para
 *  la colección y nada lo avisa. Si el usuario ya tenía el destino en una colección gana
 *  ésa (un miembro, una colección: el UNIQUE descarta el repunte y la fila vieja se va). */
function reassignCollectionMembers(db: ReturnType<typeof getDb>, type: 'album' | 'track', sourceId: string, targetId: string) {
  db.run(sql`UPDATE OR IGNORE album_collection_members SET member_id = ${targetId} WHERE member_type = ${type} AND member_id = ${sourceId}`);
  db.run(sql`DELETE FROM album_collection_members WHERE member_type = ${type} AND member_id = ${sourceId}`);
}

/** Puestos de las listas de favoritos: sin repuntarlos, el ítem nombra una fila borrada
 *  y desaparece de la lista (y del perfil) sin avisar. Si la lista ya tenía el destino se
 *  queda en su puesto y el del origen se va (el índice único descarta el repunte). */
export function reassignFavouriteItems(db: ReturnType<typeof getDb>, type: 'track' | 'album' | 'artist', sourceId: string, targetId: string) {
  db.run(sql`UPDATE OR IGNORE favourite_items SET item_id = ${targetId} WHERE item_type = ${type} AND item_id = ${sourceId}`);
  db.run(sql`DELETE FROM favourite_items WHERE item_type = ${type} AND item_id = ${sourceId}`);
}

// re-apunta al álbum destino todo lo que cuelga del origen y lo borra: tracks, historial
// de portadas, valoraciones y merge_rules. portadas y valoraciones son únicas por álbum
// (UNIQUE(album_id,image_url) y PK(user_id,album_id)), de ahí el OR IGNORE + limpieza.
// el color manual se hereda solo si el destino no tiene uno propio. cuerpo común de los
// dedup de álbum; reutiliza la conexión/transacción del llamante (no llama a getDb).
export function reassignAlbumRefs(db: ReturnType<typeof getDb>, sourceAlbumId: string, targetAlbumId: string) {
  db.run(sql`UPDATE tracks SET album_id = ${targetAlbumId} WHERE album_id = ${sourceAlbumId}`);
  db.run(sql`UPDATE albums SET color = COALESCE(color, (SELECT color FROM albums WHERE spotify_id = ${sourceAlbumId}))
    WHERE spotify_id = ${targetAlbumId}`);
  db.run(sql`UPDATE OR IGNORE album_covers SET album_id = ${targetAlbumId} WHERE album_id = ${sourceAlbumId}`);
  db.run(sql`DELETE FROM album_covers WHERE album_id = ${sourceAlbumId}`);
  db.run(sql`UPDATE OR IGNORE album_ratings SET album_id = ${targetAlbumId} WHERE album_id = ${sourceAlbumId}`);
  db.run(sql`DELETE FROM album_ratings WHERE album_id = ${sourceAlbumId}`);
  // la memoria del plegado automático de singles (PK user_id + single_id) sigue a la
  // fila: sin ella, deshacer un plegado no sobreviviría a un dedup del shell del single
  db.run(sql`UPDATE OR IGNORE single_folds SET single_id = ${targetAlbumId} WHERE single_id = ${sourceAlbumId}`);
  db.run(sql`DELETE FROM single_folds WHERE single_id = ${sourceAlbumId}`);
  db.run(sql`UPDATE single_folds SET album_id = ${targetAlbumId} WHERE album_id = ${sourceAlbumId}`);
  // el álbum del que suena el tema actual: sin repuntarlo, la tarjeta volvería al del tema
  db.run(sql`UPDATE polling_state SET last_currently_playing_album_id = ${targetAlbumId}
    WHERE last_currently_playing_album_id = ${sourceAlbumId}`);
  inheritRename(db, 'albums', sourceAlbumId, targetAlbumId);
  reassignCreditOverrides(db, 'album', sourceAlbumId, targetAlbumId);
  reassignHidden(db, 'album', sourceAlbumId, targetAlbumId);
  reassignCollectionMembers(db, 'album', sourceAlbumId, targetAlbumId);
  reassignFavouriteItems(db, 'album', sourceAlbumId, targetAlbumId);
  // los temas que el usuario movió A este álbum se van con él al que sobrevive
  db.run(sql`UPDATE track_album_overrides SET album_id = ${targetAlbumId} WHERE album_id = ${sourceAlbumId}`);
  rewriteMergeRules(db, 'album', sourceAlbumId, targetAlbumId);
  db.run(sql`DELETE FROM albums WHERE spotify_id = ${sourceAlbumId}`);
}

// un rename a mano (services/entity-names.ts) se va con la fila que sobrevive si ella no
// trae uno propio: el caso típico es el tema `import:` renombrado que acaba fundido en su
// gemelo de spotify, y sin esto el nombre que eligió el usuario desaparecía con el merge.
// el destino guarda el suyo como original, que es el que seguirá llegando de la fuente
function inheritRename(db: ReturnType<typeof getDb>, table: 'tracks' | 'albums', sourceId: string, targetId: string) {
  const t = sql.raw(table);
  db.run(sql`UPDATE ${t} SET original_name = name,
      name = (SELECT name FROM ${t} WHERE spotify_id = ${sourceId})
    WHERE spotify_id = ${targetId} AND original_name IS NULL
      AND EXISTS (SELECT 1 FROM ${t} WHERE spotify_id = ${sourceId} AND original_name IS NOT NULL)`);
}

// créditos corregidos (credit_overrides): la lista de cada usuario se va con la fila
// que sobrevive, salvo que ese usuario ya tenga una propia en el destino —manda la
// suya y la del origen se descarta: mezclarlas daría una lista que nadie escribió—.
// Barrido global a propósito, como el resto del cuerpo: la fila desaparece para todos.
function reassignCreditOverrides(db: ReturnType<typeof getDb>, type: 'track' | 'album', sourceId: string, targetId: string) {
  db.run(sql`UPDATE credit_overrides SET subject_id = ${targetId}
    WHERE subject_type = ${type} AND subject_id = ${sourceId}
      AND user_id NOT IN (SELECT user_id FROM credit_overrides WHERE subject_type = ${type} AND subject_id = ${targetId})`);
  db.run(sql`DELETE FROM credit_overrides WHERE subject_type = ${type} AND subject_id = ${sourceId}`);
}

// entidades ocultas (hidden_entities): el oculto sigue a la fila que sobrevive. OR
// IGNORE + limpieza, porque el usuario puede tenerlas ocultas las dos
export function reassignHidden(db: ReturnType<typeof getDb>, type: 'track' | 'album' | 'artist', sourceId: string, targetId: string) {
  db.run(sql`UPDATE OR IGNORE hidden_entities SET hidden_id = ${targetId} WHERE hidden_type = ${type} AND hidden_id = ${sourceId}`);
  db.run(sql`DELETE FROM hidden_entities WHERE hidden_type = ${type} AND hidden_id = ${sourceId}`);
}

function findNearbyPlay(db: ReturnType<typeof getDb>, trackId: string, playedAt: string, userId: number, only = sql``) {
  return db.get(sql`
    SELECT id, duration_played_ms FROM listening_history
    WHERE user_id = ${userId} AND track_id = ${trackId}
      AND abs(strftime('%s', played_at) - strftime('%s', ${playedAt})) <= ${DEDUP_WINDOW_S} ${only}
    LIMIT 1
  `) as { id: number; duration_played_ms: number | null } | undefined;
}

// recently-played marca el FIN: un scrobble pegado a esa marca es el arranque de la
// repetición siguiente, no este play
const END_STAMPED = sql`AND (source IS NULL OR source NOT IN (${sql.join([...START_STAMPED_SOURCES].map(s => sql`${s}`), sql`, `)}))`;

// Inserción local sobre un tema conocido: archivos locales y scrobbles a mano
// marcan el ARRANQUE, las repeticiones recuperadas de Spotify el FIN (ver playWindow).
export function insertLocalPlay(trackId: string, playedAt: string, userId: number, durationMs?: number, source: 'spotify' | 'manual' = 'spotify'): boolean {
  const db = getDb();

  const existing = findNearbyPlay(db, trackId, playedAt, userId);
  if (existing) {
    if (existing.duration_played_ms === null && durationMs) {
      db.run(sql`UPDATE listening_history SET duration_played_ms = ${durationMs} WHERE id = ${existing.id}`);
    }
    return false;
  }

  try {
    db.insert(listeningHistory)
      .values({
        trackId,
        playedAt,
        userId,
        durationPlayedMs: durationMs ?? null,
        source,
      })
      .run();
    return true;
  } catch (err: any) {
    if (err.message?.includes('UNIQUE')) return false;
    throw err;
  }
}

// un play sin medir cuenta como el tema entero, pero no pudo empezar antes de que acabase el
// anterior: si el hueco es menor que el tema, sonó como mucho el hueco. null = cabe entero.
// sólo contra marcas de spotify: un scrobble marca el arranque, quizá el de la vuelta siguiente
function boundByPreviousPlay(db: ReturnType<typeof getDb>, playedAt: string, trackMs: number, userId: number): number | null {
  const previous = db.get(sql`
    SELECT played_at FROM listening_history
    WHERE user_id = ${userId} AND played_at < ${playedAt} AND source = 'spotify'
    ORDER BY played_at DESC LIMIT 1
  `) as { played_at: string } | undefined;
  const gap = previous ? Date.parse(playedAt) - Date.parse(previous.played_at) : Infinity;
  return gap < trackMs - FULL_PLAY_TOLERANCE_MS ? gap : null;
}

// insertar entrada en el historial, retorna true si se insertó (no duplicado)
export function insertPlay(item: SpotifyPlayHistoryItem, userId: number, durationPlayedMs?: number): boolean {
  const db = getDb();

  upsertTrack(item.track);

  // capar al largo real del track: ms_played nunca debería superar la duración del track
  if (durationPlayedMs != null && item.track.duration_ms > 0) {
    durationPlayedMs = Math.min(durationPlayedMs, item.track.duration_ms);
  }

  const existing = findNearbyPlay(db, item.track.id, item.played_at, userId, END_STAMPED);
  if (existing) {
    if (existing.duration_played_ms === null && durationPlayedMs) {
      db.run(sql`UPDATE listening_history SET duration_played_ms = ${durationPlayedMs} WHERE id = ${existing.id}`);
    }
    return false;
  }

  try {
    db.insert(listeningHistory)
      .values({
        trackId: item.track.id,
        playedAt: item.played_at,
        userId,
        contextType: item.context?.type ?? null,
        contextUri: item.context?.uri ?? null,
        durationPlayedMs: durationPlayedMs ?? boundByPreviousPlay(db, item.played_at, item.track.duration_ms, userId),
        source: 'spotify',
      })
      .run();
    return true;
  } catch (err: any) {
    // UNIQUE constraint = ya existe, no es error
    if (err.message?.includes('UNIQUE')) return false;
    throw err;
  }
}
