import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { getDb } from '../db/connection.js';
import { dbRead } from '../db/read-pool.js';
import { pollingState } from '../db/schema.js';
import { spotifyFetch, spotifyFetchRaw, isRateLimited } from '../services/spotify-client.js';
import { getStoredTokens } from '../services/token-manager.js';
import { triggerCurrentlyPlayingPoll } from '../services/polling.js';
import { ensureFullAlbumTracks, resolveDuplicateTrackId } from '../services/ingestion.js';
import { isNonSpotifyId, syntheticIdPredicate } from '../services/ids.js';
import { hiddenSpotifyIdsSubquery } from '../services/social.js';
import { getTracksPlaylistPresence } from '../db/queries/playlist-library.js';
import { canonicalTrackId, getTrackMoveAlbum } from '../db/queries/track-moves.js';
import { trackArtistsFor } from '../db/queries/helpers.js';
import { enrichTrack, enrichTracksBatch, type EnrichedTrack } from '../db/queries/track.js';
import { getTrackArtists } from '../db/queries/inline.js';
import { isLikedSynced, isTrackLiked, likedTrackIds, setTrackLikedLocal, syncUserLikedTracks } from '../services/liked-sync.js';
import { SOCIAL_NOW_PLAYING_STALE_MS, NOW_PLAYING_STALE_MS, LASTFM_NOW_PLAYING_STALE_MS, NOW_PLAYING_QUEUE_LIMIT, HISTORY_TAIL_LIMIT, LIKED_CONTAINS_MAX_IDS } from '../constants.js';
import type { AppVariables } from '../app.js';
import { collectionPlayOrder } from './collections.js';
import { PLAYLIST_MEMBERSHIP_MAX_IDS, parseCollectionKey } from '@sis/shared';
import type { SpotifyDevice, PlayContextRequest, PlayContextResponse, QueueResponse, LandedPlay } from '@sis/shared';
import type { SpotifyCurrentlyPlayingResponse, SpotifyQueueResponse, SpotifyTrack } from '../types/spotify.js';

const nowPlaying = new Hono<{ Variables: AppVariables }>();

// los artistas de un tema que llega de spotify, que no sabe nada de las correcciones del
// usuario: si tiene fila en la biblioteca mandan los suyos (ver trackArtistsFor), para que
// la lectura en vivo y la cola digan lo mismo que la cacheada y que las cifras. Un tema
// nunca ingestado no tiene más lista que la de spotify
function creditedArtists(known: EnrichedTrack | null | undefined, item: SpotifyTrack) {
  return known?.artists.length ? known.artists : (item.artists ?? []).map(({ id, name }) => ({ id, name }));
}

// de estos álbumes, los que este usuario tiene mergeados, cada uno con la fila de su
// canónico. los grupos son de un nivel: un target nunca es a su vez un alias
function mergedAlbums(albumIds: string[], userId: number) {
  const unique = [...new Set(albumIds)];
  if (!unique.length) return new Map<string, { id: string; name: string; imageUrl: string | null; color: string | null }>();
  const rows = getDb().all(sql`
    SELECT mr.source_id AS sourceId, al.spotify_id AS id, al.name, al.image_url AS imageUrl, al.color
    FROM merge_rules mr
    JOIN albums al ON al.spotify_id = mr.target_id
    WHERE mr.user_id = ${userId} AND mr.entity_type = 'album'
      AND mr.source_id IN (${sql.join(unique.map(id => sql`${id}`), sql`, `)})
  `) as { sourceId: string; id: string; name: string; imageUrl: string | null; color: string | null }[];
  return new Map(rows.map(({ sourceId, ...album }) => [sourceId, album]));
}

// el álbum que enseña la tarjeta: el canónico de su merge, el mismo que rankea. un merge no
// mueve los temas, que siguen repartidos entre los dos álbumes, así que con el del tema la
// carátula y los enlaces alternaban de un tema a otro al escuchar un disco y su deluxe.
// una colección no entra: no es un álbum en el que esté el tema
function canonicalAlbum<A extends { id: string }>(album: A | null, userId: number) {
  return album && (mergedAlbums([album.id], userId).get(album.id) ?? album);
}

// la fila de biblioteca del álbum del que SUENA el tema, que no tiene por qué ser el de su
// fila: el gemelo isrc (resolveDuplicateTrackId) lleva el play al tema canónico, que puede
// vivir en otro shell, y el "Exit" del disco extendido salía como el del single "Fou / Exit".
// el play sigue contando donde cuenta (liveIds); esto es sólo lo que enseña la tarjeta
function libraryAlbum(albumId: string | null | undefined) {
  if (!albumId) return undefined;
  return getDb().get(sql`
    SELECT spotify_id AS id, name, image_url AS imageUrl, color FROM albums WHERE spotify_id = ${albumId}
  `) as NonNullable<EnrichedTrack['album']> | undefined;
}

// un tema que el usuario movió de álbum se enseña en el de destino, suene desde el shell
// que suene: es donde lo ve en su biblioteca y donde cuenta el play
function shownAlbumId(trackId: string | null | undefined, shellAlbumId: string | null | undefined, userId: number) {
  const db = getDb();
  return (trackId && getTrackMoveAlbum(db, canonicalTrackId(db, trackId, userId), userId)) || shellAlbumId;
}

// Cola del historial: la marca de agua (played_at más reciente) y, si el cliente
// manda la suya en `?since=`, los plays que han aterrizado por encima de ella.
//
// La marca sirve de reloj: el cliente detecta el final de un track al instante,
// pero el play tarda unos segundos en aterrizar (scheduleHistoryFlush repolla
// recently-played en escalera). Releer los agregados antes de que aterrice
// recachearía el estado anterior durante otra hora, así que las vistas esperan
// a ver avanzar esta marca.
//
// La lista es la otra mitad, y es la que hace que el refresco no dependa de que
// el cliente haya VISTO empezar el track: un repeat-one, la app en segundo
// plano, otro dispositivo o un scrobble de last.fm/listenbrainz registran plays
// sin que la tarjeta cambie nunca. El servidor dice qué se registró y las vistas
// releen; el cliente ya no tiene que adivinarlo por observación.
//
// Coste: el índice único (user_id, played_at) hace de la marca un seek al final
// del rango, y del delta un rango indexado que casi siempre trae cero filas —
// gratis en un endpoint que se sondea cada 10s.
function readHistoryTail(userId: number | undefined, since: string | undefined) {
  if (!userId) return { historyWatermark: null, landedPlays: [] as LandedPlay[] };
  const db = getDb();
  const row = db.get(
    sql`SELECT MAX(played_at) AS watermark FROM listening_history WHERE user_id = ${userId}`
  ) as { watermark: string | null } | undefined;
  const watermark = row?.watermark ?? null;

  // sin marca del cliente (primer poll) no hay delta que pedir: esa lectura es
  // su línea base. Las marcas son ISO-8601 UTC del servidor, así que compararlas
  // como texto equivale a compararlas como instantes
  if (!since || !watermark || watermark <= since) {
    return { historyWatermark: watermark, landedPlays: [] as LandedPlay[] };
  }

  const rows = db.all(sql`
    SELECT
      lh.track_id AS trackId,
      lh.played_at AS playedAt,
      COALESCE(lh.duration_played_ms, t.duration_ms, 0) AS playedMs,
      t.album_id AS albumId
    FROM listening_history lh
    LEFT JOIN tracks t ON t.spotify_id = lh.track_id
    WHERE lh.user_id = ${userId} AND lh.played_at > ${since}
    ORDER BY lh.played_at DESC
    LIMIT ${HISTORY_TAIL_LIMIT}
  `) as Array<{ trackId: string; playedAt: string; playedMs: number; albumId: string | null }>;

  // los créditos van en una lectura aparte y por lote, no correlados por fila: son los
  // del usuario (trackArtistsFor), y ese UNION dentro de una subconsulta correlada se
  // rematerializaría en cada fila
  const artistsByTrack = new Map<string, string[]>();
  if (rows.length > 0) {
    const credits = db.all(sql`
      SELECT ta.track_id AS trackId, ta.artist_id AS artistId FROM ${trackArtistsFor(userId)} ta
      WHERE ta.track_id IN (${sql.join([...new Set(rows.map(r => r.trackId))].map(id => sql`${id}`), sql`, `)})
      ORDER BY ta.position
    `) as { trackId: string; artistId: string }[];
    credits.forEach(cr => artistsByTrack.set(cr.trackId, [...(artistsByTrack.get(cr.trackId) ?? []), cr.artistId]));
  }

  // el LIMIT se queda con los más NUEVOS (de ahí el DESC), pero la lista se
  // entrega en orden cronológico, como ocurrieron
  const landedPlays: LandedPlay[] = rows.reverse().map(r => ({
    trackId: r.trackId,
    albumId: r.albumId,
    artistIds: artistsByTrack.get(r.trackId) ?? [],
    playedAt: r.playedAt,
    playedMs: r.playedMs,
  }));
  return { historyWatermark: watermark, landedPlays };
}

// retorna el track actual desde polling_state (sin llamada a spotify)
nowPlaying.get('/', async (c) => {
  const userId = c.get('userId');
  const db = getDb();
  const state = userId
    ? db.select().from(pollingState).where(eq(pollingState.userId, userId)).get()
    : null;
  const tail = readHistoryTail(userId, c.req.query('since'));

  // usuarios solo-last.fm (sin token de spotify) no pueden controlar la
  // reproducción (tarjeta read-only) y su estado solo se refresca cada
  // LASTFM_POLL_INTERVAL_MS, así que la ventana de frescura es más amplia.
  // va también sin nada sonando: el cliente lo mira para no pedir /live (que
  // sin token es un 500) al volver a la app
  const controllable = userId ? !!getStoredTokens(userId) : false;
  const idle = { playing: false, isPlaying: false, controllable, ...tail };

  if (!state?.lastCurrentlyPlayingTrackId) return c.json(idle);

  const staleThresholdMs = controllable ? NOW_PLAYING_STALE_MS : LASTFM_NOW_PLAYING_STALE_MS;
  if (state.lastCurrentlyPlayingAt) {
    const lastUpdate = new Date(state.lastCurrentlyPlayingAt).getTime();
    if (Date.now() - lastUpdate > staleThresholdMs) return c.json(idle);
  }

  const track = enrichTrack(db, state.lastCurrentlyPlayingTrackId, userId);
  if (!track) return c.json(idle);

  const isPlayingRow = db.get(sql`SELECT is_playing, progress_ms FROM polling_state WHERE user_id = ${userId}`) as { is_playing: number; progress_ms: number | null } | undefined;

  return c.json({
    playing: true,
    isPlaying: !!(isPlayingRow?.is_playing),
    controllable,
    progressMs: isPlayingRow?.progress_ms ?? null,
    track: { ...track, album: canonicalAlbum(libraryAlbum(shownAlbumId(track.id, state.lastCurrentlyPlayingAlbumId, userId)) ?? track.album, userId) },
    updatedAt: state.lastCurrentlyPlayingAt,
    // en el pool: resuelve por el mapa del catálogo del usuario (catalog-view.ts), que se
    // reconstruye tras cada merge o movimiento y no debe hacerlo en el main thread
    liveIds: (await dbRead('getTrackLiveIds', track.id, userId)) ?? undefined,
    ...tail,
  });
});

nowPlaying.get('/friends', (c) => {
  const userId = c.get('userId');
  const db = getDb();
  // frescura por fuente: los amigos solo-last.fm (sin auth_tokens) se refrescan
  // cada LASTFM_POLL_INTERVAL_MS, así que su ventana es más amplia que la de
  // spotify para que no parpadeen entre ticks
  const spotifyStale = new Date(Date.now() - SOCIAL_NOW_PLAYING_STALE_MS).toISOString();
  const lastfmStale = new Date(Date.now() - LASTFM_NOW_PLAYING_STALE_MS).toISOString();

  const rows = db.all(sql`
    SELECT
      u.id AS userId,
      u.spotify_id AS spotifyId,
      u.display_name AS displayName,
      u.image_url AS imageUrl,
      ps.is_playing AS isPlaying,
      ps.last_currently_playing_at AS updatedAt,
      t.spotify_id AS trackId,
      t.name AS trackName,
      a.image_url AS albumImageUrl
    FROM follows f
    INNER JOIN users u ON u.id = f.followed_id
    INNER JOIN polling_state ps ON ps.user_id = u.id
    LEFT JOIN auth_tokens tok ON tok.user_id = u.id
    LEFT JOIN tracks t ON t.spotify_id = ps.last_currently_playing_track_id
      AND ps.last_currently_playing_at > (CASE WHEN tok.user_id IS NULL THEN ${lastfmStale} ELSE ${spotifyStale} END)
    LEFT JOIN albums a ON a.spotify_id = t.album_id
    WHERE f.follower_id = ${userId}
      AND u.is_active = 1
      AND u.spotify_id NOT IN (${hiddenSpotifyIdsSubquery()})
    ORDER BY ps.is_playing DESC, ps.last_currently_playing_at DESC
  `) as any[];

  return c.json(rows.map((r) => ({
    spotifyId: r.spotifyId,
    displayName: r.displayName,
    imageUrl: r.imageUrl,
    isPlaying: !!(r.isPlaying && r.trackName),
    track: r.trackName ? {
      name: r.trackName,
      // los créditos del que escucha: son sus plays, como en su perfil
      artists: getTrackArtists(db, r.trackId, r.userId).map(a => a.name).join(', '),
      albumImageUrl: r.albumImageUrl,
    } : null,
    updatedAt: r.updatedAt,
  })));
});

// lectura en vivo desde Spotify (no cache) — usado tras acciones de playback y al
// volver a la app con la tarjeta vieja
nowPlaying.get('/live', async (c) => {
  const userId = c.get('userId');
  const data = await spotifyFetch<SpotifyCurrentlyPlayingResponse>('/me/player/currently-playing', { userId });
  const item = data?.item && data.currently_playing_type === 'track' ? data.item : null;

  // spotify puede dar el id de un gemelo (el mismo máster en otro shell de álbum) que la
  // biblioteca guarda bajo el canónico, igual que hace el poller. Sin redirigirlo no se
  // encuentran sus créditos ni su álbum, y el cacheado, que ya trae el canónico, parecería
  // otro tema: el cliente daría éste por terminado y emitiría un play optimista
  if (item) resolveDuplicateTrackId(item);

  // esta lectura no escribe polling_state: si contradice al poller (tema o
  // play/pausa cambiados desde otro dispositivo) se adelanta su ciclo, o el
  // historial y el cacheado siguen con lo viejo hasta su siguiente lectura
  // (hasta 60s sonando, 90s en idle) y la tarjeta vuelve atrás en cuanto caduca
  // el guard de la lectura en vivo del cliente. Un null en castigo de rate limit
  // no es una lectura. Los ficheros locales, cuyo id reescribe el poller, no casan
  // nunca y cuestan un poll de más, nada peor
  if (!isRateLimited()) {
    const state = getDb().get(sql`SELECT last_currently_playing_track_id AS trackId, is_playing AS isPlaying FROM polling_state WHERE user_id = ${userId}`) as { trackId: string | null; isPlaying: number } | undefined;
    if ((state?.trackId ?? null) !== (item?.id ?? null) || !!state?.isPlaying !== !!(item && data?.is_playing)) {
      triggerCurrentlyPlayingPoll(userId);
    }
  }

  const tail = readHistoryTail(userId, c.req.query('since'));
  if (!data || !item) return c.json({ playing: false, isPlaying: false, ...tail });

  const known = enrichTrack(getDb(), item.id, userId);
  return c.json({
    playing: true,
    isPlaying: !!data.is_playing,
    progressMs: data.progress_ms ?? null,
    volumePercent: data.device?.volume_percent ?? null,
    track: {
      id: item.id,
      name: item.name,
      durationMs: item.duration_ms,
      // el álbum del que suena, con su fila de biblioteca si la tiene (portada y color
      // elegidos, la misma que el cacheado), o la tarjeta cambia de carátula cada vez que
      // alterna entre las dos lecturas
      album: canonicalAlbum(libraryAlbum(shownAlbumId(item.id, item.album?.id, userId)) ?? (item.album ? {
        id: item.album.id,
        name: item.album.name,
        imageUrl: item.album.images?.[0]?.url ?? null,
      } : null), userId),
      artists: creditedArtists(known, item),
    },
    updatedAt: new Date().toISOString(),
    // spotify da el id crudo: un tema aún sin ingestar no se resuelve y el cliente se
    // queda con los ids de la respuesta hasta el siguiente poll
    liveIds: (await dbRead('getTrackLiveIds', item.id, userId)) ?? undefined,
    ...tail,
  });
});

// --- controles de reproducción ---

nowPlaying.put('/play', async (c) => {
  const userId = c.get('userId');
  await spotifyFetch('/me/player/play', { userId, method: 'PUT' });
  const db = getDb();
  db.run(sql`UPDATE polling_state SET is_playing = 1 WHERE user_id = ${userId}`);
  triggerCurrentlyPlayingPoll(userId);
  return c.json({ success: true });
});

nowPlaying.put('/pause', async (c) => {
  const userId = c.get('userId');
  await spotifyFetch('/me/player/pause', { userId, method: 'PUT' });
  const db = getDb();
  db.run(sql`UPDATE polling_state SET is_playing = 0 WHERE user_id = ${userId}`);
  triggerCurrentlyPlayingPoll(userId);
  return c.json({ success: true });
});

nowPlaying.post('/next', async (c) => {
  const userId = c.get('userId');
  await spotifyFetch('/me/player/next', { userId, method: 'POST' });
  triggerCurrentlyPlayingPoll(userId);
  return c.json({ success: true });
});

nowPlaying.post('/previous', async (c) => {
  const userId = c.get('userId');
  await spotifyFetch('/me/player/previous', { userId, method: 'POST' });
  triggerCurrentlyPlayingPoll(userId);
  return c.json({ success: true });
});

// --- reproducir contenido específico (track/album/artist) ---

nowPlaying.put('/play-context', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<PlayContextRequest>();

  const spotifyBody: Record<string, unknown> = {};
  if (body.context_uri) spotifyBody.context_uri = body.context_uri;
  if (body.uris) spotifyBody.uris = body.uris;

  const endpoint = body.device_id
    ? `/me/player/play?device_id=${body.device_id}`
    : '/me/player/play';

  const res = await spotifyFetchRaw(endpoint, {
    userId,
    method: 'PUT',
    body: Object.keys(spotifyBody).length > 0 ? spotifyBody : undefined,
  });

  if (!res) return c.json({ success: false, error: 'rate_limited' });

  if (res.status === 404) {
    const text = await res.text();
    if (text.includes('NO_ACTIVE_DEVICE')) {
      return c.json({ success: false, error: 'no_active_device' });
    }
    return c.json({ success: false, error: 'not_found' });
  }

  if (res.status === 204 || res.ok) {
    const db = getDb();
    db.run(sql`UPDATE polling_state SET is_playing = 1 WHERE user_id = ${userId}`);
    triggerCurrentlyPlayingPoll(userId);
    return c.json({ success: true });
  }

  return c.json({ success: false, error: 'spotify_error' });
});

// --- seek ---

nowPlaying.put('/seek', async (c) => {
  const userId = c.get('userId');
  const { position_ms } = await c.req.json<{ position_ms: number }>();
  const clamped = Math.max(0, Math.round(position_ms));

  const res = await spotifyFetchRaw(`/me/player/seek?position_ms=${clamped}`, {
    userId,
    method: 'PUT',
  });

  if (!res) return c.json({ success: false, error: 'rate_limited' }, 429);

  if (res.status === 404) {
    const text = await res.text();
    if (text.includes('NO_ACTIVE_DEVICE')) {
      return c.json({ success: false, error: 'no_active_device' });
    }
    return c.json({ success: false, error: 'not_found' });
  }

  if (res.status === 204 || res.ok) {
    // reflejar el seek en polling_state: sin esto, las lecturas cacheadas
    // retrocederían la barra hasta el siguiente poll de currently-playing
    const db = getDb();
    db.run(sql`UPDATE polling_state SET progress_ms = ${clamped}, last_currently_playing_at = ${new Date().toISOString()} WHERE user_id = ${userId}`);
    // el timer del ciclo se calculó con el progreso anterior: sin re-poll, un
    // seek hacia el final del track deja el cambio sin detectar hasta 60s
    triggerCurrentlyPlayingPoll(userId);
    return c.json({ success: true, position_ms: clamped });
  }

  return c.json({ success: false, error: 'spotify_error' });
});

// --- volumen ---

nowPlaying.put('/volume', async (c) => {
  const userId = c.get('userId');
  const { volume_percent } = await c.req.json<{ volume_percent: number }>();
  const clamped = Math.max(0, Math.min(100, Math.round(volume_percent)));
  await spotifyFetchRaw(`/me/player/volume?volume_percent=${clamped}`, {
    userId,
    method: 'PUT',
  });
  return c.json({ success: true, volume_percent: clamped });
});

// --- dispositivos Spotify Connect ---

nowPlaying.get('/devices', async (c) => {
  const userId = c.get('userId');
  const data = await spotifyFetch<{ devices: SpotifyDevice[] }>('/me/player/devices', { userId });
  return c.json({ devices: data?.devices ?? [] });
});

nowPlaying.put('/device', async (c) => {
  const userId = c.get('userId');
  const { device_id, play } = await c.req.json<{ device_id: string; play?: boolean }>();
  await spotifyFetch('/me/player', {
    userId,
    method: 'PUT',
    body: { device_ids: [device_id], play: play ?? true },
  });
  triggerCurrentlyPlayingPoll(userId);
  return c.json({ success: true });
});

// --- liked songs (Spotify library) ---

// la pertenencia sale del espejo local (services/liked-sync.ts). Mientras no
// exista para este usuario —primer arranque, sync caído— se responde en vivo y
// se lanza el sync, que es exactamente lo que hacía esta ruta siempre.
// La web pregunta por lote (/liked); esta queda para los apks publicados
nowPlaying.get('/like/:trackId', async (c) => {
  const userId = c.get('userId');
  const trackId = c.req.param('trackId');

  if (isLikedSynced(userId)) return c.json({ isLiked: isTrackLiked(userId, trackId) });

  syncUserLikedTracks(userId).catch(() => { /* se reintenta en el ciclo de 6h */ });
  const data = await spotifyFetch<boolean[]>('/me/tracks/contains', {
    userId,
    params: { ids: trackId },
  });
  return c.json({ isLiked: data?.[0] ?? false });
});

// pertenencia a liked songs de un LOTE de temas: el corazón de cada fila de las
// listas, sin una llamada por fila. Del espejo local; mientras no exista para
// este usuario se pregunta a spotify en tandas (el tope de /me/tracks/contains)
// y se lanza el sync, igual que la ruta de un tema suelto
nowPlaying.get('/liked', async (c) => {
  const userId = c.get('userId');
  const ids = (c.req.query('ids') ?? '').split(',').filter(Boolean).slice(0, PLAYLIST_MEMBERSHIP_MAX_IDS);
  if (ids.length === 0) return c.json({ liked: [] });
  if (isLikedSynced(userId)) return c.json({ liked: likedTrackIds(userId, ids) });
  // usuarios solo-last.fm: sin token no hay biblioteca que consultar (misma
  // regla que `controllable` y que la cola)
  if (!getStoredTokens(userId)) return c.json({ liked: [] });

  syncUserLikedTracks(userId).catch(() => { /* se reintenta en el ciclo de 6h */ });
  const liked: string[] = [];
  for (let i = 0; i < ids.length; i += LIKED_CONTAINS_MAX_IDS) {
    const chunk = ids.slice(i, i + LIKED_CONTAINS_MAX_IDS);
    const flags = await spotifyFetch<boolean[]>('/me/tracks/contains', { userId, params: { ids: chunk.join(',') } });
    chunk.forEach((id, idx) => { if (flags?.[idx]) liked.push(id); });
  }
  return c.json({ liked });
});

nowPlaying.put('/like/:trackId', async (c) => {
  const userId = c.get('userId');
  const trackId = c.req.param('trackId');
  const res = await spotifyFetchRaw('/me/tracks', {
    userId,
    method: 'PUT',
    body: { ids: [trackId] },
  });
  if (!res) return c.json({ success: false, error: 'rate_limited' }, 429);
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    return c.json({ success: false, error: 'spotify_rejected', status: res.status, detail }, res.status as 400);
  }
  setTrackLikedLocal(userId, trackId, true);
  return c.json({ success: true });
});

nowPlaying.delete('/like/:trackId', async (c) => {
  const userId = c.get('userId');
  const trackId = c.req.param('trackId');
  const res = await spotifyFetchRaw('/me/tracks', {
    userId,
    method: 'DELETE',
    body: { ids: [trackId] },
  });
  if (!res) return c.json({ success: false, error: 'rate_limited' }, 429);
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    return c.json({ success: false, error: 'spotify_rejected', status: res.status, detail }, res.status as 400);
  }
  setTrackLikedLocal(userId, trackId, false);
  return c.json({ success: true });
});

// --- playlist presence ---

// pertenencia de un LOTE de temas: lo que necesitan las listas de los detalles
// (un badge por fila) sin una petición por fila. Todo sale de las playlists ya
// sincronizadas, así que es una lectura local por muchas filas que traiga
nowPlaying.get('/playlists', (c) => {
  const ids = (c.req.query('ids') ?? '').split(',').filter(Boolean).slice(0, PLAYLIST_MEMBERSHIP_MAX_IDS);
  return c.json(getTracksPlaylistPresence(getDb(), ids, c.get('userId')));
});

// pertenencia de un tema suelto. La sustituye la ruta de lote de arriba, pero
// sigue viva porque la llaman los apks ya publicados
nowPlaying.get('/playlists/:trackId', (c) => {
  const userId = c.get('userId');
  const trackId = c.req.param('trackId');
  const db = getDb();
  const rows = db.all(sql`
    SELECT sp.id, sp.spotify_id as spotifyId, sp.name, sp.image_url as imageUrl
    FROM spotify_playlist_tracks spt
    JOIN spotify_playlists sp ON sp.id = spt.playlist_id AND sp.user_id = ${userId}
    WHERE spt.track_id = ${trackId}
    ORDER BY sp.name ASC
  `) as Array<{ id: number; spotifyId: string; name: string; imageUrl: string | null }>;
  return c.json({ playlists: rows });
});

// --- cola de reproducción ---

// ids de un lote que existen en la tabla. Los PK de la app son spotify ids, así
// que esto es todo lo que hace falta para saber si hay ficha a la que enlazar:
// un álbum o artista de la cola que el usuario no ha escuchado nunca no tiene
// fila y su página respondería 404
function presentIds(table: 'albums' | 'artists', ids: string[]): Set<string> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Set();
  const rows = getDb().all(sql`
    SELECT spotify_id AS id FROM ${sql.raw(table)}
    WHERE spotify_id IN (${sql.join(unique.map(id => sql`${id}`), sql`, `)})
  `) as Array<{ id: string }>;
  return new Set(rows.map(r => r.id));
}

// spotify no expone la cola en ningún sitio que podamos cachear (no viaja en
// currently-playing, así que polling_state no la tiene): es una llamada en vivo
// por petición. Por eso el cliente la pide solo al cambiar de tema (~1 por
// tema), nunca en el tick de 10s del sidebar
nowPlaying.get('/queue', async (c) => {
  const userId = c.get('userId');
  // usuarios solo-last.fm no tienen token de spotify y getValidAccessToken
  // lanzaría: misma regla que `controllable` en la lectura cacheada
  if (!userId || !getStoredTokens(userId)) return c.json({ queue: [] });

  const data = await spotifyFetch<SpotifyQueueResponse>('/me/player/queue', { userId });
  const items = (data?.queue ?? [])
    // episodios de podcast y ficheros locales (sin id) fuera: la fila enseña
    // tema, artistas y carátula, y un episodio no trae ninguno de los tres
    .filter(item => item.type === 'track' && !!item.id)
    .slice(0, NOW_PLAYING_QUEUE_LIMIT);

  // mismo tema y mismos créditos que enseñará la tarjeta cuando le toque sonar
  items.forEach(resolveDuplicateTrackId);
  const library = enrichTracksBatch(getDb(), items.map(i => i.id), userId);
  const rows = items.map(item => ({ item, artists: creditedArtists(library.get(item.id), item) }));

  const albumIds = items.flatMap(i => i.album?.id ? [i.album.id] : []);
  const knownAlbums = presentIds('albums', albumIds);
  const merged = mergedAlbums(albumIds, userId);
  const knownArtists = presentIds('artists', rows.flatMap(r => r.artists.map(a => a.id)));
  // cuántas veces has escuchado cada tema que viene (la hoja del móvil lo pinta como
  // cualquier fila de lista); sólo los que tienen fila, que el resto son 0 por definición
  const knownTracks = items.flatMap(i => library.has(i.id) ? [i.id] : []);
  const plays: Record<string, number> = knownTracks.length > 0 ? await dbRead('getTrackPlayCounts', knownTracks, userId) : {};

  const queue = rows.map(({ item, artists }) => {
    // el mismo álbum que enseñará la tarjeta cuando le toque sonar
    const canonical = item.album && merged.get(item.album.id);
    return {
      id: item.id,
      name: item.name,
      known: library.has(item.id),
      plays: plays[item.id] ?? 0,
      artists: artists.map(a => ({ ...a, known: knownArtists.has(a.id) })),
      album: canonical ? {
        id: canonical.id,
        name: canonical.name,
        known: true,
        imageUrl: canonical.imageUrl,
      } : item.album ? {
        id: item.album.id,
        name: item.album.name,
        known: knownAlbums.has(item.album.id),
        // la más pequeña que publique spotify (64px): es una miniatura, no vale
        // la pena bajar la de 640
        imageUrl: item.album.images?.at(-1)?.url ?? null,
      } : null,
    };
  });

  return c.json({ queue });
});

// --- add to queue ---

// encola UN uri (spotify no acepta más por llamada) y traduce su respuesta; lo
// comparten el tema suelto y el álbum
async function queueUri(userId: number, uri: string): Promise<PlayContextResponse> {
  const res = await spotifyFetchRaw('/me/player/queue', { userId, method: 'POST', params: { uri } });
  if (!res) return { success: false, error: 'rate_limited' };
  if (res.status === 404) {
    const text = await res.text();
    return { success: false, error: text.includes('NO_ACTIVE_DEVICE') ? 'no_active_device' : 'not_found' };
  }
  return res.ok ? { success: true } : { success: false, error: 'spotify_error' };
}

nowPlaying.post('/queue', async (c) => {
  const { uri } = await c.req.json<{ uri: string }>();

  if (!uri?.startsWith('spotify:')) {
    return c.json({ success: false, error: 'invalid_uri' }, 400);
  }

  const result = await queueUri(c.get('userId'), uri);
  // el rate limit es el único fallo con status propio: el resto viaja como
  // success:false con 200, que es lo que esperan los apks publicados
  return c.json(result, result.error === 'rate_limited' ? 429 : 200);
});

// un álbum son N llamadas y en SERIE: la cola de spotify respeta el orden de llegada,
// y en paralelo el disco sonaría barajado. El tracklist es el local tras completarlo
// con ensureFullAlbumTracks (lo mismo que hace su página, y sale por un count indexado
// si ya estaba entero), sin sintéticos, que no existen en spotify. Al primer fallo se
// para: seguir encolaría el disco con huecos, y `queued` dice hasta dónde llegó
nowPlaying.post('/queue/album/:id', async (c) => {
  const userId = c.get('userId');
  const albumId = c.req.param('id');

  // un álbum lógico (collection:) no tiene uri: se encola su tracklist natural, el mismo
  // que suena con su Play
  const collectionId = parseCollectionKey(albumId);
  if (collectionId !== null) {
    const ids = await collectionPlayOrder(userId, collectionId);
    if (!ids) return c.json({ success: false, error: 'not_found', queued: 0 } satisfies QueueResponse, 404);
    return c.json(await queueTracks(userId, ids));
  }

  // un sintético tampoco existe en spotify
  if (isNonSpotifyId(albumId)) {
    return c.json({ success: false, error: 'invalid_uri', queued: 0 } satisfies QueueResponse, 400);
  }

  const db = getDb();
  const album = db.get(sql`SELECT total_tracks AS totalTracks FROM albums WHERE spotify_id = ${albumId}`) as { totalTracks: number | null } | undefined;
  if (!album) return c.json({ success: false, error: 'not_found', queued: 0 } satisfies QueueResponse, 404);
  try { await ensureFullAlbumTracks(albumId, album.totalTracks, userId, { force: true }); } catch {}

  // lo que siga sin numerar (spotify no lo listó, o su llamada falló) va al final: en
  // SQLite los NULL ordenan primero y el disco arrancaría por ahí
  const trackIds = (db.all(sql`
    SELECT spotify_id AS id FROM tracks
    WHERE album_id = ${albumId} AND NOT ${syntheticIdPredicate('spotify_id')}
    ORDER BY disc_number IS NULL, disc_number, track_number
  `) as { id: string }[]).map(r => r.id);
  return c.json(await queueTracks(userId, trackIds));
});

/** Encola en serie y para al primer fallo (ver arriba); sin temas, `not_found`. */
async function queueTracks(userId: number, trackIds: string[]): Promise<QueueResponse> {
  if (trackIds.length === 0) return { success: false, error: 'not_found', queued: 0 };
  let queued = 0;
  for (const id of trackIds) {
    const result = await queueUri(userId, `spotify:track:${id}`);
    if (!result.success) return { ...result, queued };
    queued++;
  }
  return { success: true, queued };
}

export default nowPlaying;
