// configuración de TTL por familia de endpoints.
// ttl: durante este tiempo la respuesta se considera fresca (no revalida).
// maxStale: dentro de este tiempo se sirve de cache + revalidación en background.
// más allá de maxStale el cache se trata como miss y bloquea hasta la respuesta.

export interface EndpointConfig {
  ttl: number;
  maxStale: number;
}

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const DEFAULT_CONFIG: EndpointConfig = { ttl: 10 * MIN, maxStale: 24 * HOUR };

// endpoints que nunca se cachean — siempre red.
// `/settings` es el bootstrap de preferencias: debe ser autoritativo en cada
// arranque, no servirse de un snapshot viejo de IndexedDB (que en el apk
// sobrevive a los cold starts). Cachearlo revertía cambios de ajustes y, con el
// marcador de charts cerrados, impedía respetar un descarte hecho en otro
// dispositivo. Offline: loadSettings cae a localStorage vía su try/catch.
const NO_CACHE_PATHS = new Set<string>([
  '/now-playing',
  '/now-playing/live',
  // proyecciones de la sesión en curso: la respuesta depende del track sonando
  // pero la clave de cache sólo lleva `sort`, así que un hit devolvería las
  // proyecciones del track anterior. projections.svelte.ts lo pide con fetch
  // directo (controller propio por track); esta entrada protege el invariante
  // si alguien lo reencamina por apiFetch.
  '/stats/projected-rankings',
  '/lastfm',
  // estado de vinculación mier.info: la vinculación ocurre server-side vía
  // redirect oauth (sin apiMutate que invalide), así que un snapshot cacheado
  // seguiría mostrando "Connect" tras volver del callback
  '/mierid',
  // token de scrobbling: secreto y regenerable, nunca a IndexedDB
  '/listen-token',
  '/now-playing/devices',
  // la cola es una lectura en vivo de spotify y cambia sin que medie ninguna
  // mutación nuestra (el usuario encola desde su móvil): un hit devolvería el
  // "next" de otro tema
  '/now-playing/queue',
  '/health',
  '/settings',
]);

// matcher prefijo → config (orden importa: primer match gana).
const RULES: Array<[string, EndpointConfig]> = [
  ['/now-playing/friends',          { ttl: 1 * MIN,  maxStale: 10 * MIN }],
  // sesiones de login activas: va ANTES de '/settings' porque el prefijo de
  // aquella regla (24h/30d) le aplicaba y dejaba ver sesiones ya revocadas
  // desde otro dispositivo durante un día. Es una vista de seguridad: TTL corto.
  ['/settings/sessions',            { ttl: 1 * MIN,  maxStale: 10 * MIN }],
  ['/now-playing/liked',            { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/now-playing/like/',            { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  // sin barra final: cubre el lote (`?ids=`) y la ruta por id de los apks viejos
  ['/now-playing/playlists',        { ttl: 5 * MIN,  maxStale: 1 * HOUR }],

  ['/stats/projected-rankings',     { ttl: 30 * SEC, maxStale: 5 * MIN }],
  ['/stats/recent-rank-changes',    { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/stats/charts/periods',         { ttl: 30 * MIN, maxStale: 7 * DAY }],
  ['/stats/charts/peaks',           { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  ['/stats/charts',                 { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  ['/stats/chart-history/',         { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  ['/stats/records',                { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  // periodos cerrados: inmutables salvo scrobbles tardíos, que el servidor absorbe en un día
  ['/stats/report',                 { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  ['/stats/accolades/',             { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  ['/stats/rankings-batch',         { ttl: 30 * MIN, maxStale: 24 * HOUR }],
  // series por lote: acompañan a un detalle (1h), así que envejecen con él
  ['/stats/series-batch',           { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  ['/stats/rankings/',              { ttl: 30 * MIN, maxStale: 24 * HOUR }],
  ['/stats/ranking-history/',       { ttl: 30 * MIN, maxStale: 24 * HOUR }],
  ['/stats/card/',                  { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  ['/stats/artist/',                { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  ['/stats/album/',                 { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  ['/stats/track/',                 { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  ['/stats/history',                { ttl: 2 * MIN,  maxStale: 1 * HOUR }],
  ['/stats/search',                 { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/stats/top-',                   { ttl: 10 * MIN, maxStale: 24 * HOUR }],
  ['/stats/listening-time',         { ttl: 10 * MIN, maxStale: 24 * HOUR }],
  ['/stats/heatmap',                { ttl: 10 * MIN, maxStale: 24 * HOUR }],
  ['/stats/monthly-distribution',   { ttl: 10 * MIN, maxStale: 24 * HOUR }],
  ['/stats/discovery',              { ttl: 10 * MIN, maxStale: 24 * HOUR }],
  ['/stats/streaks',                { ttl: 10 * MIN, maxStale: 24 * HOUR }],

  ['/settings',                     { ttl: 24 * HOUR, maxStale: 30 * DAY }],
  ['/me',                           { ttl: 1 * HOUR, maxStale: 7 * DAY }],
  // tokens push del dispositivo: la lista se muta con fetch directo (ver
  // notifications.ts), que invalida este prefijo a mano
  ['/device-tokens',                { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/version',                      { ttl: 1 * HOUR, maxStale: 7 * DAY }],

  // el registro de conciertos lo escribe sólo el propio usuario y su mutación
  // invalida el prefijo: TTL generoso sin riesgo de quedarse viejo.
  // (la búsqueda en setlist.fm NO entra aquí: es no-cacheable, ver abajo)
  ['/concerts',                     { ttl: 1 * HOUR, maxStale: 7 * DAY }],

  ['/playlists/library/',           { ttl: 10 * MIN, maxStale: 24 * HOUR }],
  ['/playlists/library',            { ttl: 10 * MIN, maxStale: 24 * HOUR }],
  ['/playlists/',                   { ttl: 10 * MIN, maxStale: 24 * HOUR }],
  ['/playlists',                    { ttl: 10 * MIN, maxStale: 24 * HOUR }],

  ['/social/users',                 { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/social/profile/',              { ttl: 10 * MIN, maxStale: 24 * HOUR }],
  ['/social/compare/',              { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/social/follows',               { ttl: 1 * MIN,  maxStale: 10 * MIN }],
  ['/social/feed',                  { ttl: 1 * MIN,  maxStale: 10 * MIN }],
  ['/social/share-links',           { ttl: 5 * MIN,  maxStale: 1 * HOUR }],

  ['/admin/merge-suggestions',      { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/admin/album-merge-preview',    { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/admin/album-remerge-preview',  { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/admin/bulk-remerge-preview',   { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/admin/merges',                 { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/admin/artist-relations',       { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
  ['/admin/users',                  { ttl: 5 * MIN,  maxStale: 1 * HOUR }],
];

// endpoints cuya respuesta vale exactamente hasta que cambia el historial: la
// tarjeta de hover (cifras, serie y ranks) y la posición dentro del artista.
// Ninguna vista los relee al confirmarse un play (el detalle sólo invalida su
// propia ficha, y sólo si está abierto), así que la tarjeta enseñaba las cifras
// de antes durante todo el TTL. Se invalidan en bloque con cada play confirmado
// (invalidateHistoryBoundCache, desde el layout) y no sobreviven a la sesión
// (bootCleanup): los plays que aterrizan con la app cerrada (otro dispositivo,
// un scrobbler) nunca llegan como confirmados, y la copia de IndexedDB se
// serviría como buena hasta su maxStale.
// En bloque y no por id: el play trae ids crudos y la tarjeta se abre con el id
// resuelto (canónico de merge, `collection:N`), que no casarían.
export const HISTORY_BOUND_PREFIXES = ['/stats/card/', '/stats/rankings/'];

// prefijos no cacheables, para rutas con id variable que el Set de arriba no
// puede enumerar (casa por ruta exacta).
//
// La búsqueda de setlist.fm devuelve `configured`, que es una CAPACIDAD DEL
// SERVIDOR (¿hay SETLISTFM_API_KEY?), no un dato del usuario: cambia al
// desplegar y ninguna mutación la invalida. Cacheada, un `configured: false`
// anterior a configurar la key dejaba la pestaña de setlist.fm deshabilitada
// hasta 24h — SWR revalidaba por detrás, pero el modal ya se había quedado con
// la respuesta vieja. Mismo motivo por el que /lastfm y /mierid no se cachean.
// De paso, la respuesta lleva importedIds (estado por usuario) y es un proxy en
// vivo de una API de terceros: nada de esto se gana cacheándolo. El cartel de un
// bolo (/concerts/lineup/) igual: setlist.fm en vivo, `configured` y bolos propios.
//
// Una lista de favoritos la lee el generador para seguir editándola, y cada edición la
// reescribe ENTERA: servida del cache, una lista tocada en otro dispositivo se pintaba
// vieja y el siguiente click la guardaba encima de la nueva. Es una lectura de ~1ms.
const NO_CACHE_PREFIXES = ['/concerts/setlistfm/', '/concerts/lineup/', '/favourites/'];

export function isNoCache(path: string): boolean {
  return NO_CACHE_PATHS.has(path) || NO_CACHE_PREFIXES.some(prefix => path.startsWith(prefix));
}

export function getConfig(path: string): EndpointConfig {
  for (const [prefix, cfg] of RULES) {
    if (path === prefix || path.startsWith(prefix)) return cfg;
  }
  return DEFAULT_CONFIG;
}

// versión del schema del cache. Incrementar para invalidar todo en boot.
// v2: `/stats/accolades/` respondía [] con la cache de records fría (arranque del
// proceso, o una mutación de colección o de bolo que la invalidaba), y esa lista vacía
// se guardó aquí una hora por entidad como si fuese la verdad. El servidor ya no
// miente, pero lo ya escrito en IndexedDB sigue vaciando el badge hasta caducar.
// v3: los records ganaron una lista (`averageYearFinish`) que las respuestas cacheadas
// de `/stats/records` no traen. Fresca, la entrada no se pide en una hora; pasada, se
// revalida en background, pero `/records` ya pintó la vieja y la sección no salía
// hasta la visita siguiente.
// v4: lo mismo con `averageAlbumRank` (media de puesto de los álbumes del artista).
// v5: las colecciones y el detalle de álbum traen `upcoming` (álbum que aún no ha
// salido); sin subirla, la página de una colección recién creada por el barrido se
// pintaba como colección normal hasta revalidar.
// v6: los conciertos traen su cartel (`lineup`, `festival`, `headlinerId`) y las
// cifras de /concerts y del perfil cuentan eventos: una respuesta cacheada pintaba
// teloneros y festivales como bolos sueltos hasta revalidar.
export const SCHEMA_VERSION = 6;

// cap blando del cache persistente (bytes aproximados).
export const STORAGE_SOFT_CAP = 50 * 1024 * 1024;
