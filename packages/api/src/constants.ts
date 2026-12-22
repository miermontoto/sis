// versión snapshot (formato minecraft: YYwWWx)
export const VERSION = '26w52b';

// scheme del deep link de la app android (oauth móvil): debe coincidir con el
// intent-filter de AndroidManifest.xml y con el listener del cliente web
export const MOBILE_SCHEME = 'info.mier.sis';
// redirect de spotify si el .env no lo fija (dev local); de él sale también el
// origen público de la instancia (utils/public-origin.ts)
export const DEFAULT_SPOTIFY_REDIRECT_URI = 'http://localhost:3000/auth/callback';

import { TOP_PAGE_LIMIT, UPLOAD_MAX_BYTES } from '@sis/shared';

// re-exportar desde shared (single source of truth)
export { MIN_PLAY_MS, TIME_RANGES, CHART_SIZE, RECORDS_LIMIT, SHARE_TOKEN_BYTES, COMPARE_TOP_LIMIT, PROFILE_TOP_LIMIT, FEED_RECENT_DAYS, FEED_PLAYS_LIMIT, SOCIAL_OVERLAP_WEIGHT_DECAY, OVERLAP_TYPE_WEIGHTS, DEFAULT_TIME_RANGE, isTimeRange, MILESTONE_THRESHOLDS } from '@sis/shared';
export type { TimeRange } from '@sis/shared';

// intervalos de polling en ms
export const CURRENTLY_PLAYING_INTERVAL_MS = 30_000; // fallback en error
export const CURRENTLY_PLAYING_MIN_MS = 5_000;
export const CURRENTLY_PLAYING_MAX_MS = 60_000;
export const CURRENTLY_PLAYING_BUFFER_MS = 3_000;
export const CURRENTLY_PLAYING_PAUSED_MS = 60_000;
export const CURRENTLY_PLAYING_IDLE_MS = 90_000;
// re-poll forzado tras una acción de reproducción (next/prev/play/pause/seek):
// spotify es eventualmente consistente, así que se espera un poco antes de leer
export const CURRENTLY_PLAYING_TRIGGER_MS = 800;
export const SESSION_GAP_MS = 10 * 60_000;
export const RECENTLY_PLAYED_INTERVAL_MS = 5 * 60_000;
// escalera de reintentos para volcar a historial un track recién terminado sin
// esperar al tick de 5 min: recently-played tarda unos segundos en reflejarlo
export const HISTORY_FLUSH_DELAYS_MS = [8_000, 25_000, 75_000];
export const HISTORY_FLUSH_GRACE_MS = HISTORY_FLUSH_DELAYS_MS.reduce((total, delay) => total + delay, 0);
// margen entre el reloj del reproductor y el de los polls para confirmar una repetición
export const REPLAY_TOLERANCE_MS = 5_000;
// con crossfade el tema siguiente arranca antes de que acabe éste: que falten hasta estos ms
// es haberlo oído entero (medido contra los arranques de last.fm: hasta 7s, 65 de 65 enteros)
export const FULL_PLAY_TOLERANCE_MS = 7_000;

// límites de la API de spotify
export const RECENTLY_PLAYED_LIMIT = 50;

// tiempo antes de expiración para refrescar token
export const TOKEN_REFRESH_BUFFER_MS = 60_000;

// scopes requeridos para la API de spotify
export const SPOTIFY_SCOPES = [
  'user-read-recently-played',
  'user-read-currently-playing',
  'user-top-read',
  'user-library-read',
  'user-library-modify',
  'user-read-playback-state',
  'user-modify-playback-state',
  'playlist-modify-private',
  'playlist-modify-public',
  'playlist-read-private',
  'playlist-read-collaborative',
].join(' ');

// scopes necesarios para crear playlists
export const PLAYLIST_SCOPES = ['playlist-modify-private', 'playlist-modify-public', 'playlist-read-private', 'playlist-read-collaborative'];

// tope de tracks de una playlist con lista explícita (estrategia custom): evita
// que un cliente mande una lista arbitrariamente larga a Spotify
export const PLAYLIST_CUSTOM_MAX_TRACKS = 500;

// estrategia picks (generador Favourites): tope de favoritos por playlist y temas que
// aporta cada álbum elegido (sus más escuchados, como los records de álbum)
export const PLAYLIST_PICKS_MAX = 50;
export const PLAYLIST_PICKS_TRACKS_PER_ALBUM = 3;

// URLs de la API de spotify
export const SPOTIFY_AUTH_URL = 'https://accounts.spotify.com/authorize';
export const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
export const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';

// --- setlist.fm ---

// API REST de setlist.fm. autentica por cabecera x-api-key y exige Accept
// explícito (sin él responde XML)
export const SETLISTFM_API_BASE = 'https://api.setlist.fm/rest/1.0';

// espaciado mínimo entre requests: el tier gratuito pide no pasar de ~2 req/s
export const SETLISTFM_REQUEST_SPACING_MS = 550;

// tamaño de página fijo de la API (no es configurable por query param)
export const SETLISTFM_PAGE_SIZE = 20;

// timeout de red: setlist.fm es lento a ratos y la búsqueda va en un modal
export const SETLISTFM_TIMEOUT_MS = 12_000;

// reintentos ante fallos transitorios (429 y 5xx). La API falla de forma
// intermitente bajo ráfagas, y sin reintento un 429 suelto se veía como
// "faltan conciertos": la página que tocaba volvía vacía y con error.
export const SETLISTFM_MAX_ATTEMPTS = 3;
export const SETLISTFM_RETRY_BACKOFF_MS = 600;

// tope de espera entre reintentos: un Retry-After largo no puede dejar el modal
// colgado, mejor fallar rápido y que el usuario reintente
export const SETLISTFM_MAX_RETRY_WAIT_MS = 3_000;

// páginas como mucho del cartel de un recinto un día: un día de festival grande
// pasa de las 20 actuaciones (el Main Square 2026 tuvo 14 el sábado)
export const SETLISTFM_LINEUP_MAX_PAGES = 3;

// candidatos de spotify al buscar por nombre al artista de un acto que no está en
// la biblioteca: se acepta el primero cuyo nombre coincide, no el primero a secas
export const CONCERT_ACT_SPOTIFY_SEARCH_LIMIT = 5;
// el cartel comprueba en spotify los actos que no están en la biblioteca (sin
// coincidencia exacta no se ofrecen): búsquedas en paralelo de este tamaño, y la
// respuesta se recuerda un día, que abrir el cartel otra vez no repita ninguna
export const CONCERT_ACT_SPOTIFY_CONCURRENCY = 4;
export const CONCERT_ACT_SPOTIFY_CACHE_MS = 24 * 60 * 60_000;

// --- last.fm ---

// URLs de la API y del flujo de autorización web de last.fm
export const LASTFM_API_BASE = 'https://ws.audioscrobbler.com/2.0/';
export const LASTFM_AUTH_URL = 'https://www.last.fm/api/auth/';

// intervalo del sync de scrobbles (mismo ritmo que recently-played)
export const LASTFM_POLL_INTERVAL_MS = 5 * 60_000;

// máximo de scrobbles por página de user.getRecentTracks
export const LASTFM_PAGE_LIMIT = 200;

// espaciado mínimo entre requests (~4 req/s, bajo el límite de last.fm)
export const LASTFM_REQUEST_SPACING_MS = 260;

// reintentos al leer scrobbles: el backfill son miles de páginas y una sola que falle lo
// tiraba entero. la espera crece con cada intento
export const LASTFM_READ_ATTEMPTS = 4;
export const LASTFM_RETRY_BACKOFF_MS = 2_000;
export const LASTFM_MAX_RETRY_WAIT_MS = 30_000;

// tope de páginas por tick del sync incremental (el backfill no lo usa). un hueco mayor
// entra en varios ticks, de lo más antiguo a lo más nuevo
export const LASTFM_SYNC_MAX_PAGES = 10;

// periodo de gracia antes de ingerir un scrobble (usuarios con spotify): el
// scrobble lleva timestamp de inicio y menos info (sin duración ni IDs), así
// que se espera a que el pipeline de spotify registre el play primero (fin de
// track + poll de 5 min) y el scrobble solo entra si sigue faltando
export const LASTFM_SYNC_GRACE_MS = 20 * 60_000;

// prefijo del spotify_id sintético de usuarios que solo tienen last.fm
export const LASTFM_ID_PREFIX = 'lastfm:';

// nº máximo de top-tags de last.fm que se guardan como géneros de un artista
export const LASTFM_ENRICH_MAX_TAGS = 5;

// --- id.mier.info (sso propio, oidc) ---

// endpoints fijos del issuer (ver /.well-known/openid-configuration)
export const MIERID_ISSUER = 'https://id.mier.info';
export const MIERID_AUTH_URL = `${MIERID_ISSUER}/oidc/authorize`;
export const MIERID_TOKEN_URL = `${MIERID_ISSUER}/oidc/token`;
export const MIERID_USERINFO_URL = `${MIERID_ISSUER}/oidc/userinfo`;

// scopes mínimos para identidad (sub + perfil + email)
export const MIERID_SCOPES = 'openid profile email';

// prefijo del spotify_id sintético de usuarios que solo tienen mier.info
export const MIERID_ID_PREFIX = 'mierid:';

// paginación por defecto
export const DEFAULT_PAGE_LIMIT = 50;

// rankings-batch: tope de ids por petición (mismo tope que trackLimit/albumLimit de detail)
export const RANKINGS_BATCH_LIMIT = 200;

// posición dentro de cada artista (hero de álbum y tema): tope de artistas por petición.
// Cada uno es un escaneo de su catálogo, y un tema con más créditos que esto es un
// recopilatorio mal acreditado, no un hero que leer
export const ARTIST_SCOPED_RANK_MAX_ARTISTS = 10;

// series-batch: tope de ids por petición. Es el mayor Top N que pintan las gráficas
// de ranking (velocity), no un tope de página: por encima, el chart ya no se lee
export const SERIES_BATCH_LIMIT = 50;

// temas compartidos que devuelve una comparación de artistas: las cifras totales cuentan
// todos, y por encima de este tope la lista ya no aporta (tema nº 51 de un dúo)
export const ARTIST_OVERLAP_LIMIT = 50;

// color manual de álbum: hex de 6 dígitos, que es lo único que emite un <input type="color">
export const ALBUM_COLOR_RE = /^#[0-9a-f]{6}$/i;

// cuánto vale un tracklist de álbum pedido a spotify: dentro de este plazo
// ensureFullAlbumTracks no lo vuelve a pedir aunque falten filas. Las ediciones
// aniversario/deluxe nunca cuadran (los barridos de gemelos isrc+duración pliegan sus
// temas en el álbum original), y sin esto cada visita volvía a pedirlo y reescribirlo
export const ALBUM_TRACKLIST_RECHECK_MS = 30 * 24 * 60 * 60_000;

// /stats/charts/peaks/stream: trozos de ranking en vuelo a la vez. El escaneo va
// del año más reciente al más antiguo y cada trozo cierra parte de las entidades,
// así que solapar un par adelanta el trabajo sin ocupar el pool de lectura entero
export const PEAKS_SLICE_LOOKAHEAD = 2;

// tarjeta de hover de entidad (/stats/card/:type/:id): ventana que cubre la
// sparkline y granularidad con la que se pide. getEntitySeries deriva el truncado
// del nº de días (<=30 → un bucket por día), así que BUCKET_DAYS es lo que fuerza
// buckets diarios sobre la ventana entera; no es una ventana más corta
export const HOVER_CARD_SERIES_RANGE = '3months' as const;
export const HOVER_CARD_SERIES_BUCKET_DAYS = 30;

// nº máximo de scrobbles manuales aceptados en una sola petición (POST /stats/history)
export const MANUAL_SCROBBLE_MAX = 500;

// intervalo de refresco de metadata de entidades (24h)
export const METADATA_REFRESH_INTERVAL_MS = 24 * 60 * 60_000;

// tope de artistas cuya foto se recomprueba por ciclo de metadata. el barrido va por
// image_checked_at ASC (NULL primero), así que el catálogo entero rota: con ~15k
// artistas se recorre en ~10 días en vez de gastar 300 peticiones de golpe cada 24h
export const ARTIST_IMAGE_MAX_PER_CYCLE = 1500;
// lotes de /v1/artists (límite del endpoint)
export const ARTIST_BATCH_SIZE = 50;

// --- identidad multi-fuente (isrc/mbid) ---

// musicbrainz: base y espaciado (~1 req/s que pide su API). el user-agent lo
// da serviceUserAgent(): lleva el dominio de la instancia, no uno fijo
export const MB_API_BASE = 'https://musicbrainz.org/ws/2';
export const MB_DELAY_MS = 1100;
// score mínimo de una búsqueda musicbrainz para dar el match por bueno
export const MB_MIN_SCORE = 80;
// resultados que se piden a la búsqueda: de los que coinciden en título y artista se
// queda el de más lanzamientos de estudio, no el mejor puntuado a secas. el máximo de la
// api, porque los directos llenan las primeras posiciones y el orden entre empates no es
// estable (el estudio de "Lisztomania" ha salido entre el 4º y el 6º). con 25, "Tomorrow"
// de Silverchair (44 resultados) y "Karma Police" (281) no casaban, o sólo a veces, y un
// fallo así acaba en un -1 definitivo; con 100 casan siempre (3 de 3, 2026-11-06), con el
// mismo número de peticiones. "Paint It Black" (337) sigue sin caber
export const MB_SEARCH_LIMIT = 100;
// lanzamientos de estudio mínimos para aceptar un recording (ver searchVerifiedRecording)
export const MB_MIN_STUDIO_RELEASES = 2;
// reintento de una respuesta transitoria. musicbrainz responde 503 a sus límites de ritmo y
// esos 503 traen Retry-After: 0 (medido 2026-11-06), así que la espera real es la de
// respaldo; el tope acota un Retry-After largo para que no retenga el resto del job
export const MB_RETRIES = 1;
export const MB_RETRY_BACKOFF_MS = 3_000;
export const MB_MAX_RETRY_WAIT_MS = 30_000;

// duration_ms de un track sintético sin duración conocida. PENDING es la cola de last.fm y
// musicbrainz; NOT_FOUND = musicbrainz respondió sin match fiable, se da por perdido y no
// vuelve a la cola. una duración real que llegue después (upsert de un import) lo sobrescribe
export const TRACK_DURATION_PENDING = 0;
export const TRACK_DURATION_NOT_FOUND = -1;

// harvest de isrcs vía /tracks de spotify: lotes de 50 (límite del endpoint),
// capado por ciclo para no monopolizar la cuota de la API en el backfill inicial
export const ISRC_HARVEST_BATCH_SIZE = 50;
export const ISRC_HARVEST_MAX_BATCHES = 200;

// tope de consultas musicbrainz de identidad (mbid/isrc de tracks import:) por
// ciclo de enrichment: a 1 req/s el backfill inicial se reparte entre días
export const MB_IDENTITY_MAX_PER_CYCLE = 500;

// --- ingesta de scrobbles (API compatible listenbrainz, /1/*) ---

// bytes de entropía del token de scrobbling (base64url → 32 chars)
export const LISTEN_TOKEN_BYTES = 24;

// tope de listens por petición a /1/submit-listens (mismo límite que listenbrainz)
export const LISTENBRAINZ_MAX_LISTENS = 1000;

// tolerancia de timestamps futuros en listens (relojes desajustados de clientes)
export const LISTENBRAINZ_FUTURE_TOLERANCE_S = 600;

// intervalo de recomputo de records (6h)
export const RECORDS_CACHE_INTERVAL_MS = 6 * 60 * 60_000;

// plays mínimos de una semana para que su reparto cuente como record de dominancia:
// sin suelo, una semana con 3 escuchas regalaría un 100% a la primera entidad
export const DOMINANCE_MIN_WEEK_PLAYS = 50;

// años en el chart anual que hacen falta para entrar en la media de puesto year-end:
// con uno solo la "media" sería ese puesto y cualquier #1 aislado encabezaría la lista
export const AVG_YEAR_FINISH_MIN_YEARS = 2;

// media de puesto de los álbumes de un artista: el top all-time de referencia es el de
// /top, y fuera de él todo álbum cuenta como el primero de fuera (TOP + 1)
export const AVG_ALBUM_RANK_TOP = TOP_PAGE_LIMIT;
// álbumes dentro de ese top que hacen falta para entrar en la lista (con uno, la media
// sería ese disco), igual que los años de la media year-end
export const AVG_ALBUM_RANK_MIN_ALBUMS = 2;

// intervalo de resolución de entidades import: (30 min)
export const RESOLVE_INTERVAL_MS = 30 * 60_000;

// intervalo de verificación de artistas/álbumes de tracks (30 min)
export const ARTIST_FIX_INTERVAL_MS = 30 * 60_000;

// intervalo de sincronización de playlists de spotify (6h)
export const PLAYLIST_SYNC_INTERVAL_MS = 6 * 60 * 60_000;
// página de /playlists/{id}/tracks (máximo de spotify); también el tramo de upserts entre
// cesiones del main thread al sincronizar una playlist
export const PLAYLIST_PAGE_SIZE = 100;

// espejo de liked songs: mismo ritmo que las playlists (6h). el ciclo sin
// cambios cuesta una sola petición, así que el intervalo lo marca cuánto puede
// tardarse en reflejar un like hecho fuera de la app
export const LIKED_SYNC_INTERVAL_MS = 6 * 60 * 60_000;
// página de /me/tracks (máximo que acepta spotify)
export const LIKED_SYNC_PAGE_SIZE = 50;
// ids por llamada a /me/tracks/contains (máximo que acepta spotify). Sólo se usa
// mientras el espejo no existe todavía para ese usuario
export const LIKED_CONTAINS_MAX_IDS = 50;

// --- auto-regeneración de playlists generadas ---

// cada cuánto el scheduler comprueba qué playlists tocan regenerar (1h). la
// cadencia real por playlist la fija regenerate_interval_ms (ver presets abajo)
export const AUTO_REGENERATE_CHECK_INTERVAL_MS = 60 * 60_000;

// presets de cadencia ofrecidos al usuario (daily / weekly / monthly)
export const REGENERATE_INTERVAL_DAILY_MS = 24 * 60 * 60_000;
export const REGENERATE_INTERVAL_WEEKLY_MS = 7 * 24 * 60 * 60_000;
export const REGENERATE_INTERVAL_MONTHLY_MS = 30 * 24 * 60 * 60_000;

// mapa preset -> ms (única fuente de verdad para validar el body de /schedule)
export const REGENERATE_INTERVALS_MS: Record<'daily' | 'weekly' | 'monthly', number> = {
  daily: REGENERATE_INTERVAL_DAILY_MS,
  weekly: REGENERATE_INTERVAL_WEEKLY_MS,
  monthly: REGENERATE_INTERVAL_MONTHLY_MS,
};

// --- social / share links ---

// dimensiones de la tarjeta OG (estándar open graph)
export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;

// TTL del caché en memoria de imágenes OG generadas (10 min)
export const OG_IMAGE_CACHE_MS = 10 * 60_000;

// plays que /now-playing reporta como recién aterrizados en una sola respuesta.
// Cubre de sobra un poll de 10s; el tope existe para que un cliente que vuelve
// tras horas fuera (o un import de historial reciente) no se traiga media tabla:
// lo que se pierda por el corte lo absorbe el TTL normal de cada vista
export const HISTORY_TAIL_LIMIT = 20;

// umbral de staleness para now-playing en superficies sociales (2 min)
export const SOCIAL_NOW_PLAYING_STALE_MS = 2 * 60_000;

// umbral de staleness del now-playing propio (spotify: refresca con el poll
// dinámico de currently-playing, así que 2 min basta)
export const NOW_PLAYING_STALE_MS = 2 * 60_000;

// staleness del now-playing de usuarios solo-last.fm: su estado solo se refresca
// cada LASTFM_POLL_INTERVAL_MS, así que la ventana debe cubrir ese intervalo +
// margen para que la tarjeta no parpadee entre ticks
export const LASTFM_NOW_PLAYING_STALE_MS = LASTFM_POLL_INTERVAL_MS + 60_000;

// entradas de la cola de reproducción que devuelve /now-playing/queue. el
// sidebar pinta una sola ("next"), pero la respuesta puede venir medida justo
// antes del corte de track y traer el tema actual en cabeza: con margen el
// cliente lo salta y sigue teniendo siguiente
export const NOW_PLAYING_QUEUE_LIMIT = 3;

// --- proyecciones de sesión (/stats/projected-rankings) ---

// vida máxima de la base pre-sesión cacheada. la invalidan merges, colecciones, créditos
// y cualquier cambio en el número de plays previos; el TTL cubre lo que no mueve ese
// número, como un merge físico que reapunta track_id
export const PROJECTION_BASE_TTL_MS = 10 * 60_000;

// filas de los periodos cerrados de los historiales de ranking y de chart, memoizadas por
// worker (db/queries/closed-periods.ts): tope de vida (lo que su huella no ve: créditos del
// catálogo, merges físicos de artista) y de entradas por worker
export const CLOSED_PERIODS_TTL_MS = 30 * 60_000;
export const CLOSED_PERIODS_MEMO_MAX = 12;

// --- cambios de posición recientes (/stats/recent-rank-changes) ---

// ventana de comparación por defecto y máxima, en días
export const RECENT_CHANGES_DEFAULT_DAYS = 7;
export const RECENT_CHANGES_MAX_DAYS = 90;

// máximo de entidades devueltas por tipo (artist/album/track)
export const RECENT_CHANGES_LIMIT = 20;

// edad a partir de la cual el resultado cacheado se refresca en background
// (stale-while-revalidate: siempre se sirve lo cacheado al instante)
export const RECENT_CHANGES_CACHE_MS = 10 * 60_000;

// SWR de la "tarjeta de identidad" social (resumen de perfil + rachas, siempre all-time):
// son scans completos del historial que cambian play a play sobre totales enormes,
// así que un valor de <10 min es indistinguible de fresco
export const PROFILE_CARD_CACHE_MS = 10 * 60_000;

// --- notificaciones push ---

// máximo de notificaciones por usuario y día, compartido entre los tipos frecuentes
// (record, aniversarios, milestones — ver THROTTLED_TYPES en notification-events.ts)
export const NOTIFICATION_MAX_PER_DAY = 15;

// categorías de records cuyo top-10 se vigila para disparar un 'record'
export const RECORD_NOTIFY_CATEGORIES = ['peakWeekPlays', 'mostWeeksAtNo1', 'longestChartRun'] as const;

// margen tras el fin de una semana / mes / año antes de darlo por cerrado (push del
// report y horneado del último cerrado): sus últimos plays aterrizan con el poll de
// recently-played, así que se esperan dos ciclos para no hornear un report al que le
// faltan los minutos finales y servirlo así durante REPORT_CACHE_TTL_MS
export const PERIOD_CLOSE_GRACE_MS = 2 * RECENTLY_PLAYED_INTERVAL_MS;

// mínimo de plays de una entidad para que dispare eventos de aniversario
// (evita notificar aniversarios de cosas escuchadas de pasada)
export const ANNIVERSARY_MIN_PLAYS = 25;

// --- auto-match / auto-dedup de tracks al mergear álbumes ---

// similitud mínima de trigramas para emparejar dos tracks por nombre entre álbumes
export const TRACK_NAME_MATCH_THRESHOLD = 0.4;

// tolerancia de duración al deduplicar dos tracks con el mismo título base: si
// ambos declaran duración y difieren más que esto, son grabaciones distintas
// (una versión extendida que comparte base no debe colapsar con la original).
// también es la mitad "exacta" de la clave del merge duro por isrc (ver
// resolveDuplicateTrackId): el isrc suelto no identifica una grabación, hay isrcs
// de sello compartidos por temas distintos
export const TRACK_DEDUP_DURATION_TOLERANCE_MS = 5_000;

// tope de merges duros por isrc en cada ciclo de mergeDuplicateTracksByIsrc. cada
// merge cuesta ~27ms —el trigger fts_track_artists_ad borra del índice FTS con un
// WHERE sin MATCH, que lo recorre entero— y el atraso inicial era de 400: sin tope,
// 11s de main thread bloqueado en el arranque. drena en unos pocos ciclos
export const ISRC_DEDUP_MAX_PER_CYCLE = 100;

// --- plegado automático de singles de adelanto en su álbum (ajuste autoMergeSingles) ---

// cada cuánto se barre: el álbum entra en la biblioteca con su primer play y el single se
// pliega en la siguiente pasada. el arranque diferido del usuario lanza la primera, que
// los deploys reinician el timer más a menudo que esto
export const SINGLE_FOLD_INTERVAL_MS = 60 * 60_000;

// cuánto puede adelantarse un single a su álbum. un tema homónimo años después suele
// ser otra cosa (regrabación, otro tema con el mismo título), no el disco que adelantaba
export const SINGLE_FOLD_MAX_LEAD_MS = 2 * 365 * 24 * 60 * 60_000;

// tope de tracklists pedidos a spotify por pasada y usuario. los gemelos isrc del álbum
// se pliegan en el track del single, así que el álbum puede no tener fila para ese tema
// hasta que se rellena su tracklist; ensureFullAlbumTracks sella cada uno 30 días
export const SINGLE_FOLD_TRACKLIST_FETCH_MAX = 10;

// álbumes que vienen (services/upcoming-albums.ts): cada cuánto se barren las fuentes
// (contexto de plays, preventas de iTunes), se pliegan los singles nuevos en su colección
// y se disuelven las de los álbumes que ya salieron
export const UPCOMING_SWEEP_INTERVAL_MS = 6 * 60 * 60_000;

// artistas preguntados a iTunes por pasada, y cada cuánto se vuelve a preguntar por uno.
// iTunes documenta ~20 llamadas/min por IP: el hueco entre llamadas las deja por debajo
export const UPCOMING_ITUNES_ARTISTS_PER_SWEEP = 25;
export const UPCOMING_ARTIST_RECHECK_MS = 7 * 24 * 60 * 60_000;
export const ITUNES_REQUEST_GAP_MS = 3_500;
export const ITUNES_API_BASE = 'https://itunes.apple.com';

// embed de las Countdown Pages de spotify: el iframe que reparte su oEmbed lleva el
// tracklist del álbum real, y con preguntar por unos pocos temas basta para dar con él
export const SPOTIFY_EMBED_BASE = 'https://open.spotify.com/embed';
export const COUNTDOWN_TRACK_TRIES = 3;
// las preventas son globales en la práctica (Leoniden, alemanes, sale igual en US/DE/ES)
export const ITUNES_COUNTRY = 'US';
export const ITUNES_SEARCH_LIMIT = 200;

// un artista entra en el barrido de iTunes si tiene un single escuchado de este último
// año: es lo que se adelanta a un álbum que aún no ha salido
export const UPCOMING_SINGLE_LOOKBACK_MS = 365 * 24 * 60 * 60_000;

// plays desde la página de un álbum que no está en la biblioteca: cuánto se mira atrás y
// cuántos se le preguntan a spotify por pasada (en prod: 27 en seis meses, uno futuro)
export const UPCOMING_CONTEXT_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
export const UPCOMING_CONTEXT_MAX_PER_SWEEP = 20;

// tras la fecha de salida: margen para encontrar el álbum real en la discografía del
// artista (por nombre, con su fecha a ± estos días). Pasado, la colección se queda como
// una colección normal
export const UPCOMING_RESOLVE_GRACE_MS = 30 * 24 * 60 * 60_000;
export const UPCOMING_RELEASE_MATCH_DAYS = 14;

// solape mínimo (s) entre la ventana implícita de un play SIN duración medida y la de
// un play medido para dar el primero por imposible. Con 30s no lo dispara ni un borde
// redondeado al segundo ni dos plays consecutivos: hace falta que se pisen de verdad.
export const PLAY_OVERLAP_PROOF_S = 30;

// ventana (segundos) en la que dos plays del mismo track se consideran el mismo
export const DEDUP_WINDOW_S = 30;

// tolerancia (s) entre el played_at de una entrada Basic (sin duración, marca el inicio)
// y el inicio de su Extended (played_at − ms reproducidos) para darlas por el mismo play
export const BASIC_EXTENDED_WINDOW_S = 15;

// radio (s) en el que buscar el gemelo del mismo tema en otra fila de track. Cubre la
// duración de un tema largo, que es lo que separa la entrada Basic de la Extended.
export const CROSS_TRACK_TWIN_RADIUS_S = 700;

// alcance del barrido masivo de candidatos: cuántos álbumes del top all-time se
// escanean. 'all' es un tope alto, no ilimitado, para acotar el peor caso
export const BULK_SCAN_LIMITS: Record<string, number> = {
  top100: 100,
  top200: 200,
  top500: 500,
  all: 100_000,
};

export const DEFAULT_BULK_SCAN_SCOPE = 'top200';

// preview de impacto de merges: umbral de "entra en el top N" y cuántos movimientos
// destacados se resumen antes de aplicar
export const IMPACT_TOP_THRESHOLD = 50;
export const IMPACT_BIGGEST_MOVERS = 3;

// --- reports periódicos (cache pre-horneada, ver services/report-cache.ts) ---

// edad a partir de la cual un report cacheado se rehornea en segundo plano. un
// report es la lectura final de un periodo cerrado: servirlo un día desfasado por
// un scrobble tardío o un merge es aceptable, esperar una docena de queries al
// abrirlo no
export const REPORT_CACHE_TTL_MS = 24 * 60 * 60_000;

// cada cuánto se hornean los últimos periodos cerrados de todos los usuarios, para
// que el report de la semana recién cerrada exista antes de que alguien lo abra
export const REPORT_WARM_INTERVAL_MS = 60 * 60_000;

// reports cacheados por usuario (los últimos cerrados + los que vaya abriendo del
// historial); por encima se descartan los más antiguos
export const REPORT_CACHE_MAX_PER_USER = 24;

// --- nombres renombrados a mano (services/entity-names.ts) ---

// largo máximo de un nombre de tema o álbum renombrado; los de spotify no pasan de ~200
export const ENTITY_NAME_MAX_LENGTH = 300;

// --- rutas exentas del MiB de /api de createPlatformApp: cada una pone su tope tras el gate de sesión ---

export const PAYLOAD_TOO_LARGE = 413;
// subidas multipart de portadas y fotos de artista. la exención es por ruta, así que los PUT json de las dos de
// artista comparten el tope
export const COVER_UPLOAD_PATHS = ['/api/covers/:albumId', '/api/covers/artist/:artistId', '/api/covers/artist/:artistId/background'];
// sobre multipart de una subida (boundary y cabeceras del campo) por encima de la imagen
const UPLOAD_MULTIPART_SLACK_BYTES = 64 * 1024;
export const UPLOAD_BODY_MAX_BYTES = UPLOAD_MAX_BYTES + UPLOAD_MULTIPART_SLACK_BYTES;
// import del historial de spotify: todos los json del export en una petición, al tope que ya cortaban nginx y
// cloudflare
export const IMPORT_PATH = '/api/import';
const IMPORT_MAX_MB = 100;
export const IMPORT_MAX_BYTES = IMPORT_MAX_MB * 1024 * 1024;
export const IMPORT_TOO_LARGE_ERROR = `el export pasa de ${IMPORT_MAX_MB} MB`;
