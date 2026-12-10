import type {
  RankingMetric, DateRangeParams, AsOfParams,
  TopTrackItem, TopArtistItem, TopAlbumItem,
  GenreItem, DiscoveryItem, HistoryResponse, ListeningTimeItem, HeatmapItem, StreaksData, MonthlyDistributionItem,
  NowPlayingResponse, DevicesResponse, PlayContextRequest, PlayContextResponse, QueueResponse, PlaybackQueueResponse, FriendsActivityResponse,
  ArtistDetail, ArtistOverlap, AlbumDetail, AlbumRating, TrackDetail,
  SearchResults, ChartHistoryResponse, ChartResponse, ChartPeak, ChartPeakStats, RecordsResponse,
  AccoladesResponse, Rankings, ArtistScopedRank, EntityCard, RankingsWithHistory, HealthData, EntityType,
  MergeRule, MergeSource, MergeSuggestion, AlbumMergePreview, AlbumMergeResult, RemergePreview, BulkRemergePreview, MergeImpact, MakeCanonicalResult, BatchMergeResult, MeResponse, UserRecord, ImportResult, LastfmStatus, MieridStatus, ListenTokenStatus,
  ArtistRelationRule,
  PlaylistStrategy, RegenerateInterval, GeneratedPlaylist, PlaylistListResponse, PlaylistPreviewResponse,
  LibraryPlaylistListResponse, LibraryPlaylistDetail, PlaylistPresenceItem,
  RecentRankChangesResponse,
  ProfileResponse, CompareResponse, DirectoryResponse, FollowListResponse, FeedResponse,
  ShareLink, ShareLinkListResponse, CreateShareLinkRequest, TimeRange,
  Concert, ConcertInput, ConcertListResponse, SetlistfmSearchResponse, ConcertLineupResponse, ConcertEventInput, FestivalSummary, FestivalDetail,
  Granularity, WeekStartOption, ReportResponse,
  AlbumCollectionSummary, CollectionDetail, CollectionMember, CollectionMemberType, CollectionInput, CollectionCandidates, CollectionIndexItem,
  UpcomingLinkResult,
  CreditSubjectType, EntityCredits, MemoriesResponse,
  FavouriteBasis, FavouriteList, FavouritePick, ProfileShowcase,
  HiddenEntity,
  TrackMove,
} from '@sis/shared';
import { UPLOAD_MAX_BYTES, UPLOAD_TOO_LARGE_ERROR, artistAxisQuery, type ArtistAxis } from '@sis/shared';
import { apiFetch, apiFetchStream, apiMutate, publicFetch, rangeParams, applyMutationInvalidation, apiBase } from './client.js';
import { getTimeZone } from './settings.js';

// calendario de los periodos (charts, reports, records): corte de semana + zona. la
// zona viaja en la url aunque el servidor la tenga guardada, para que cambiarla no
// sirva de cache los periodos cortados en la anterior
const calendarParams = (weekStart: string) => ({ weekStart, timeZone: getTimeZone() });

// params comunes de las listas top del detalle de artista (mismo contrato que artistDetail:
// con range='custom' la ventana viaja en startDate/endDate)
const artistTopParams = (opts?: { sort?: string; limit?: number; range?: string; dates?: DateRangeParams }) => ({
  ...rangeParams(opts?.range ?? 'all', opts?.dates),
  ...(opts?.sort && { sort: opts.sort }),
  ...(opts?.limit && { limit: String(opts.limit) }),
});

export const api = {
  // `since` = marca de agua del historial que ya conoce el cliente: la respuesta
  // trae los plays registrados por encima de ella (ver readHistoryTail). Sin
  // ella la respuesta es sólo la marca, que es lo que necesita el primer poll
  nowPlaying: (since?: string | null) => apiFetch<NowPlayingResponse>('/now-playing', since ? { since } : undefined),
  nowPlayingLive: (since?: string | null) => apiFetch<NowPlayingResponse>('/now-playing/live', since ? { since } : undefined),
  friendsActivity: () => apiFetch<FriendsActivityResponse>('/now-playing/friends'),
  playbackQueue: () => apiFetch<PlaybackQueueResponse>('/now-playing/queue'),

  topTracks: (range = 'month', limit = 50, sort: RankingMetric = 'time', dates?: DateRangeParams | AsOfParams, lookback?: string, signal?: AbortSignal) =>
    apiFetch<TopTrackItem[]>('/stats/top-tracks', { ...rangeParams(range, dates), limit: String(limit), sort, ...(lookback && lookback !== 'disabled' ? { lookback } : {}) }, signal),

  // `axis`: cómo cuenta el eje artista (sólo principal, grupos de relaciones; /top)
  topArtists: (range = 'month', limit = 50, sort: RankingMetric = 'time', dates?: DateRangeParams | AsOfParams, lookback?: string, signal?: AbortSignal, axis?: ArtistAxis) =>
    apiFetch<TopArtistItem[]>('/stats/top-artists', { ...rangeParams(range, dates), limit: String(limit), sort, ...(lookback && lookback !== 'disabled' ? { lookback } : {}), ...(axis ? artistAxisQuery(axis) : {}) }, signal),

  topAlbums: (range = 'month', limit = 50, sort: RankingMetric = 'time', dates?: DateRangeParams | AsOfParams, lookback?: string, signal?: AbortSignal) =>
    apiFetch<TopAlbumItem[]>('/stats/top-albums', { ...rangeParams(range, dates), limit: String(limit), sort, ...(lookback && lookback !== 'disabled' ? { lookback } : {}) }, signal),

  // top de la música publicada en un mes, año o década (`released`, clave de
  // shared/music-spans) sobre toda la escucha: mismo contrato que top-*
  topReleased: (tab: 'tracks' | 'albums' | 'artists', released: string, limit = 50, sort: RankingMetric = 'time', signal?: AbortSignal) =>
    apiFetch<(TopTrackItem | TopArtistItem | TopAlbumItem)[]>(`/stats/top-${tab}`, { range: 'all', released, limit: String(limit), sort }, signal),

  // lista del generador Favourites (null si aún no existe) y su reemplazo entero; una
  // lista vacía es borrarla. Sin cache: ver NO_CACHE_PREFIXES
  favouriteList: (type: EntityType, basis: FavouriteBasis, span: string, signal?: AbortSignal) =>
    apiFetch<FavouriteList | null>(`/favourites/${type}/${basis}/${span}`, undefined, signal),
  saveFavouriteList: (type: EntityType, basis: FavouriteBasis, span: string, ids: string[]) =>
    apiMutate<{ count: number }>('PUT', `/favourites/${type}/${basis}/${span}`, { ids }),
  // las listas en las que está una entidad, con su puesto (accolades del hero)
  // `ranks` añade el puesto por escucha de cada elección (ajuste favouritesDefaultRank)
  favouritePicks: (type: EntityType, id: string, ranks: boolean, signal?: AbortSignal) =>
    apiFetch<FavouritePick[]>(`/favourites/entity/${type}/${encodeURIComponent(id)}`, ranks ? { ranks: '1' } : undefined, signal),

  topGenres: (range = 'month', limit = 20, dates?: DateRangeParams, signal?: AbortSignal) =>
    apiFetch<GenreItem[]>('/stats/top-genres', { ...rangeParams(range, dates), limit: String(limit) }, signal),

  history: (page = 1, limit = 50, filters?: { date?: string; source?: string; album?: string; track?: string; artist?: string }, signal?: AbortSignal) => {
    const f = filters ?? {};
    // minutos al este de UTC (inverso del valor de getTimezoneOffset)
    const tz = -new Date().getTimezoneOffset();
    return apiFetch<HistoryResponse>('/stats/history', {
      page: String(page), limit: String(limit),
      tz: String(tz),
      ...(f.date ? { date: f.date } : {}),
      ...(f.source ? { source: f.source } : {}),
      ...(f.album ? { album: f.album } : {}),
      ...(f.track ? { track: f.track } : {}),
      ...(f.artist ? { artist: f.artist } : {}),
    }, signal);
  },

  deleteHistory: (ids: number[]) =>
    apiMutate<{ deleted: number }>('DELETE', '/stats/history', { ids }),

  // scrobbles manuales: un track o un álbum entero (varios en un solo request)
  addScrobbles: (scrobbles: { trackId: string; playedAt: string; durationPlayedMs?: number }[]) =>
    apiMutate<{ inserted: number; total: number; duplicates: number }>('POST', '/stats/history', { scrobbles }),

  listeningTime: (range = 'month', granularity = 'day', dates?: DateRangeParams, signal?: AbortSignal) =>
    apiFetch<ListeningTimeItem[]>('/stats/listening-time', { ...rangeParams(range, dates), granularity }, signal),

  discovery: (range = 'month', granularity = 'month', type = 'track', dates?: DateRangeParams, signal?: AbortSignal) =>
    apiFetch<DiscoveryItem[]>('/stats/discovery', { ...rangeParams(range, dates), granularity, type }, signal),

  heatmap: (range = 'month', dates?: DateRangeParams, signal?: AbortSignal) =>
    apiFetch<HeatmapItem[]>('/stats/heatmap', { ...rangeParams(range, dates) }, signal),

  // widgets del dashboard: recuerdos de una fecha local (la fecha va en la clave de
  // la cache: mañana es otra petición) y estrenos de un rango en la forma de top-*
  memories: (date: string, signal?: AbortSignal) =>
    apiFetch<MemoriesResponse>('/stats/memories', { date, timeZone: getTimeZone() }, signal),
  discoveries: <T extends TopTrackItem | TopAlbumItem | TopArtistItem>(type: EntityType, range = 'week', limit = 20, sort: RankingMetric = 'time', signal?: AbortSignal) =>
    apiFetch<T[]>('/stats/discoveries', { ...rangeParams(range), type, limit: String(limit), sort }, signal),

  monthlyDistribution: (range = 'month', dates?: DateRangeParams, signal?: AbortSignal) =>
    apiFetch<MonthlyDistributionItem[]>('/stats/monthly-distribution', { ...rangeParams(range, dates) }, signal),

  streaks: (signal?: AbortSignal) => apiFetch<StreaksData>('/stats/streaks', undefined, signal),

  recentRankChanges: (days = 7, sort: RankingMetric = 'time', signal?: AbortSignal) =>
    apiFetch<RecentRankChangesResponse>('/stats/recent-rank-changes', { days: String(days), sort }, signal),

  // los tres detalles aceptan `dates` por el mismo motivo que los top-*: con
  // range='custom' la ventana viaja en startDate/endDate. Mandar 'custom' a
  // secas no describe ningún rango y el backend lo trataría como el rango por
  // defecto, devolviendo datos de otra ventana.
  artistDetail: (id: string, range = 'all', opts?: { sort?: string; trackLimit?: number; albumLimit?: number; dates?: DateRangeParams | AsOfParams; signal?: AbortSignal }) =>
    apiFetch<ArtistDetail>(`/stats/artist/${encodeURIComponent(id)}`, {
      ...rangeParams(range, opts?.dates),
      ...(opts?.sort && { sort: opts.sort }),
      ...(opts?.trackLimit && { trackLimit: String(opts.trackLimit) }),
      ...(opts?.albumLimit && { albumLimit: String(opts.albumLimit) }),
    }, opts?.signal),

  // listas top del detalle de artista por separado: el toggle "show all" refresca solo su
  // sección, sin rehacer el detalle entero (y sin repintar las gráficas al reasignarlo)
  // lo que comparten dos artistas: la página de comparación saca el resto del detalle de cada uno
  artistOverlap: (id: string, other: string, sort: RankingMetric = 'time', signal?: AbortSignal) =>
    apiFetch<ArtistOverlap>(`/stats/artist/${encodeURIComponent(id)}/shared/${encodeURIComponent(other)}`, { sort }, signal),

  artistTopTracks: (id: string, opts?: { sort?: string; limit?: number; range?: string; dates?: DateRangeParams; signal?: AbortSignal }) =>
    apiFetch<TopTrackItem[]>(`/stats/artist/${encodeURIComponent(id)}/top/tracks`, artistTopParams(opts), opts?.signal),

  artistTopAlbums: (id: string, opts?: { sort?: string; limit?: number; range?: string; dates?: DateRangeParams; signal?: AbortSignal }) =>
    apiFetch<TopAlbumItem[]>(`/stats/artist/${encodeURIComponent(id)}/top/albums`, artistTopParams(opts), opts?.signal),

  albumDetail: (id: string, range = 'all', sort?: string, signal?: AbortSignal, dates?: DateRangeParams | AsOfParams) =>
    apiFetch<AlbumDetail>(`/stats/album/${encodeURIComponent(id)}`, { ...rangeParams(range, dates), ...(sort && { sort }) }, signal),

  trackDetail: (id: string, range = 'all', signal?: AbortSignal, dates?: DateRangeParams | AsOfParams) =>
    apiFetch<TrackDetail>(`/stats/track/${encodeURIComponent(id)}`, rangeParams(range, dates), signal),

  // --- colecciones ("álbumes lógicos") ---
  // Toda mutación de colección cambia a qué entidad se atribuyen los plays de sus
  // miembros, o sea TODO ranking de álbum: se deja caer en el fallback conservador de
  // applyMutationInvalidation (limpia el cache entero), que aquí es lo correcto.

  // índice sin cifras de todas las colecciones del usuario: lo carga una vez el store
  // que decide si el menú contextual ofrece "add to collection"
  collectionsIndex: () => apiFetch<CollectionIndexItem[]>('/collections'),

  collectionDetail: (id: number, range = 'all', sort?: string, signal?: AbortSignal, dates?: DateRangeParams) =>
    apiFetch<CollectionDetail>(`/stats/collection/${id}`, { ...rangeParams(range, dates), ...(sort && { sort }) }, signal),

  // las colecciones del artista ya viajan dentro de artistDetail; esto es el refresco
  // puntual tras mutar, igual que artistConcerts
  artistCollections: (artistId: string) =>
    apiFetch<AlbumCollectionSummary[]>(`/collections/artist/${encodeURIComponent(artistId)}`),

  createCollection: (input: CollectionInput) =>
    apiMutate<AlbumCollectionSummary>('POST', '/collections', input),

  // álbum anunciado que aún no ha salido: sus singles pasan a rankear como él (una
  // colección que se disuelve en el álbum real cuando sale). Spotify no lo lista en
  // ningún sitio, así que llega por su enlace
  linkUpcomingAlbum: (url: string) =>
    apiMutate<UpcomingLinkResult>('POST', '/upcoming', { url }),

  updateCollection: (id: number, fields: { name?: string; notes?: string | null; imageUrl?: string | null; color?: string | null }) =>
    apiMutate<AlbumCollectionSummary>('PUT', `/collections/${id}`, fields),

  deleteCollection: (id: number) => apiMutate<{ success: boolean }>('DELETE', `/collections/${id}`),

  collectionMembers: (id: number) => apiFetch<CollectionMember[]>(`/collections/${id}/members`),

  // candidatos del picker: sólo lo acreditado al artista de la colección, que es lo
  // único que puede entrar en ella. Los que ya están en otra vienen marcados con
  // `takenBy` en vez de escondidos
  collectionCandidates: (id: number, q = '', signal?: AbortSignal) =>
    apiFetch<CollectionCandidates>(`/collections/${id}/candidates`, q ? { q } : undefined, signal),

  // colecciones en las que este álbum o tema puede entrar: las de CUALQUIER artista
  // acreditado, no sólo el principal (un tema a dos nombres cabe en las dos)
  eligibleCollections: (entityType: CollectionMemberType, entityId: string) =>
    apiFetch<{ collections: AlbumCollectionSummary[]; memberOf: number | null }>(
      `/collections/for/${entityType}/${encodeURIComponent(entityId)}`,
    ),

  // 409 con { collectionId, collectionName } si la entidad ya está en otra colección:
  // un miembro pertenece a UNA sola, o sus plays se contarían dos veces
  addCollectionMember: (id: number, entityType: CollectionMemberType, entityId: string) =>
    apiMutate<CollectionMember[]>('POST', `/collections/${id}/members`, { entityType, entityId }),

  // cola del Play de una colección (temas de sus miembros directos, en orden cronológico):
  // la comparten el botón de su página y el menú contextual de su fila
  collectionPlayOrder: (id: number) => apiFetch<{ trackIds: string[] }>(`/collections/${id}/play-order`),

  removeCollectionMember: (id: number, entityType: CollectionMemberType, entityId: string) =>
    apiMutate<CollectionMember[]>('DELETE', `/collections/${id}/members/${entityType}/${encodeURIComponent(entityId)}`),

  reorderCollectionMembers: (id: number, order: { entityType: CollectionMemberType; entityId: string }[]) =>
    apiMutate<CollectionMember[]>('PUT', `/collections/${id}/order`, { order }),

  search: (q: string, limit = 5) =>
    apiFetch<SearchResults>('/stats/search', { q, limit: String(limit) }),

  chartHistory: (type: string, id: string, weekStart: string, sort: RankingMetric = 'time', signal?: AbortSignal) =>
    apiFetch<ChartHistoryResponse>(`/stats/chart-history/${type}/${encodeURIComponent(id)}`, { ...calendarParams(weekStart), sort }, signal),

  chartPeriods: (granularity: string, weekStart: string, signal?: AbortSignal) =>
    apiFetch<{ periods: string[] }>('/stats/charts/periods', { granularity, ...calendarParams(weekStart) }, signal),

  // report de un periodo cerrado, entero en el calendario del usuario (también el reloj)
  report: (granularity: Granularity, period: string, weekStart: WeekStartOption, sort: RankingMetric, signal?: AbortSignal) =>
    apiFetch<ReportResponse>('/stats/report', { granularity, period, ...calendarParams(weekStart), sort }, signal),

  chart: (type: string, granularity: string, period: string, weekStart: string, sort: RankingMetric = 'time', limit = 25, signal?: AbortSignal) =>
    apiFetch<ChartResponse>('/stats/charts', { type, granularity, period, ...calendarParams(weekStart), sort, limit: String(limit) }, signal),

  chartPeaks: (type: string, granularity: string, period: string, weekStart: string, sort: RankingMetric = 'time', ids: string[], signal?: AbortSignal) =>
    apiFetch<Record<string, ChartPeakStats>>('/stats/charts/peaks', { type, granularity, period, ...calendarParams(weekStart), sort, ids: ids.join(',') }, signal),

  // NDJSON: `onPeak` se llama por entidad conforme el backend cierra su historial
  chartPeaksStream: (type: string, granularity: string, period: string, weekStart: string, sort: RankingMetric = 'time', ids: string[], onPeak: (peak: ChartPeak) => void, signal?: AbortSignal) =>
    apiFetchStream<ChartPeak>('/stats/charts/peaks/stream', { type, granularity, period, ...calendarParams(weekStart), sort, ids: ids.join(',') }, onPeak, signal),

  records: (weekStart = 'monday', sort: RankingMetric = 'time', type?: 'tracks' | 'albums' | 'artists', unique = true, signal?: AbortSignal) =>
    apiFetch<Partial<RecordsResponse>>('/stats/records', { ...calendarParams(weekStart), sort, unique: String(unique), ...(type && { type }) }, signal),

  playbackPlay: () => apiMutate<{ success: boolean }>('PUT', '/now-playing/play'),
  playbackPause: () => apiMutate<{ success: boolean }>('PUT', '/now-playing/pause'),
  playbackNext: () => apiMutate<{ success: boolean }>('POST', '/now-playing/next'),
  playbackPrevious: () => apiMutate<{ success: boolean }>('POST', '/now-playing/previous'),
  playbackPlayContext: (body: PlayContextRequest) =>
    apiMutate<PlayContextResponse>('PUT', '/now-playing/play-context', body),
  playbackDevices: () =>
    apiFetch<DevicesResponse>('/now-playing/devices'),
  playbackTransfer: (deviceId: string, play?: boolean) =>
    apiMutate<{ success: boolean }>('PUT', '/now-playing/device', { device_id: deviceId, play }),
  playbackSeek: (positionMs: number) =>
    apiMutate<{ success: boolean; position_ms: number }>('PUT', '/now-playing/seek', { position_ms: positionMs }),
  playbackVolume: (volumePercent: number) =>
    apiMutate<{ success: boolean; volume_percent: number }>('PUT', '/now-playing/volume', { volume_percent: volumePercent }),
  queueTrack: (trackId: string) =>
    apiMutate<QueueResponse>('POST', '/now-playing/queue', { uri: `spotify:track:${trackId}` }),
  // un álbum entero: el servidor lo encola tema a tema y en orden (spotify no acepta
  // más de un uri por llamada ni un contexto en la cola)
  queueAlbum: (albumId: string) =>
    apiMutate<QueueResponse>('POST', `/now-playing/queue/album/${encodeURIComponent(albumId)}`),

  // pertenencia a playlists de un lote de temas (id → playlists, los vacíos
  // incluidos). Una sola petición por lista, contra las playlists ya sincronizadas
  trackPlaylists: (trackIds: string[]) =>
    apiFetch<Record<string, PlaylistPresenceItem[]>>('/now-playing/playlists', { ids: trackIds.join(',') }),

  // pertenencia a liked songs de un lote de temas (subconjunto de los preguntados)
  trackLiked: (trackIds: string[]) =>
    apiFetch<{ liked: string[] }>('/now-playing/liked', { ids: trackIds.join(',') }),
  // `liked`: cómo quedan todas las filas de la misma canción (gemelos isrc, grupo de merge)
  likeTrack: (trackId: string) =>
    apiMutate<{ success: boolean; liked: Record<string, boolean> }>('PUT', `/now-playing/like/${encodeURIComponent(trackId)}`),
  unlikeTrack: (trackId: string) =>
    apiMutate<{ success: boolean; liked: Record<string, boolean> }>('DELETE', `/now-playing/like/${encodeURIComponent(trackId)}`),

  accolades: (type: 'artist' | 'track' | 'album', id: string, signal?: AbortSignal) =>
    apiFetch<AccoladesResponse>(`/stats/accolades/${type}/${encodeURIComponent(id)}`, undefined, signal),

  // tarjeta de hover: metadata + stats + serie de una entidad, sin el detalle entero
  entityCard: (type: EntityType, id: string, signal?: AbortSignal) =>
    apiFetch<EntityCard>(`/stats/card/${type}/${encodeURIComponent(id)}`, undefined, signal),

  rankings: (type: 'artist' | 'track' | 'album', id: string, sort: RankingMetric = 'time', signal?: AbortSignal) =>
    apiFetch<Rankings>(`/stats/rankings/${type}/${encodeURIComponent(id)}`, { sort }, signal),

  // posición all-time de un lote de ids (un solo scan server-side); id → rank, solo top 200
  rankingsBatch: (type: 'track' | 'album', ids: string[], sort: RankingMetric = 'time', signal?: AbortSignal) =>
    apiFetch<Record<string, number>>('/stats/rankings-batch', { type, ids: ids.join(','), sort }, signal),

  // posición de un tema/álbum dentro de cada artista acreditado (la fila que ocupa en sus
  // top tracks/albums all-time): artistId → rank, sólo los artistas donde figura
  artistScopedRanks: (type: 'track' | 'album', id: string, artistIds: string[], sort: RankingMetric = 'time', signal?: AbortSignal) =>
    apiFetch<Record<string, ArtistScopedRank>>(`/stats/rankings/${type}/${encodeURIComponent(id)}/artists`, { ids: artistIds.join(','), sort }, signal),

  // series temporales de un lote de ids del mismo tipo (velocity chart de las listas top): id → serie
  // con `axis` (artistas de /top), las series cuentan como su fila: sólo principal, y un id
  // `artist-group:…` es el grupo entero
  seriesBatch: (type: EntityType, ids: string[], range = 'all', dates?: DateRangeParams | AsOfParams, signal?: AbortSignal, axis?: ArtistAxis) =>
    apiFetch<Record<string, { period: string; play_count: number; total_ms: number }[]>>('/stats/series-batch', { type, ids: ids.join(','), ...rangeParams(range, dates), ...(axis ? artistAxisQuery(axis) : {}) }, signal),

  // posiciones + historial con cruces en una sola petición: el servidor saca los dos del
  // mismo escaneo (RankingBadges pedía rankings y rankingHistory, dos escaneos completos)
  rankingsWithHistory: (type: 'artist' | 'track' | 'album', id: string, sort: RankingMetric = 'time', signal?: AbortSignal) =>
    apiFetch<RankingsWithHistory>(`/stats/ranking-history/${type}/${encodeURIComponent(id)}`, { sort, crossovers: 'true', withRankings: 'true' }, signal),

  health: () => apiFetch<HealthData>('/health'),
  version: () => apiFetch<{ version: string }>('/version'),

  // merge API (genérico para albums/artists/tracks)
  createMerge: (entityType: string, sourceId: string, targetId: string) =>
    apiMutate<MergeRule>('POST', '/admin/merge', { entityType, sourceId, targetId }),

  deleteMerge: (id: number) =>
    apiMutate<{ success: boolean }>('DELETE', `/admin/merge/${id}`),

  // invierte la dirección: promueve la entidad a canónica de su grupo
  makeCanonical: (entityType: EntityType, entityId: string) =>
    apiMutate<MakeCanonicalResult>('POST', '/admin/merge-canonical', { entityType, entityId }),

  // impacto en el ranking all-time de unos merges aún no creados. Es POST porque el cuerpo
  // es la lista de pares, pero no muta nada: se usa rawMutate para saltarse la invalidación
  mergeImpact: (entityType: EntityType, pairs: { sourceId: string; targetId: string }[], metric: RankingMetric) =>
    apiMutate<MergeImpact>('POST', '/admin/merge-impact', { entityType, pairs, metric }, { invalidate: false }),

  listMerges: () => apiFetch<MergeRule[]>('/admin/merges'),

  mergeSources: (entityType: EntityType, id: string) =>
    apiFetch<MergeSource[]>(`/admin/merges/${entityType}/${encodeURIComponent(id)}`),

  albumMergePreview: (sourceId: string, targetId: string) =>
    apiFetch<AlbumMergePreview>('/admin/album-merge-preview', { source: sourceId, target: targetId }),

  mergeAlbum: (sourceAlbumId: string, targetAlbumId: string, trackPairs: Array<{ sourceTrackId: string; targetTrackId: string }>) =>
    apiMutate<AlbumMergeResult>('POST', '/admin/merge-album', { sourceAlbumId, targetAlbumId, trackPairs }),

  // opts.parent — artistId (requerido para album/track, ignorado para artist). Sin
  // `exclude`: el target se quita en cliente, y así el pool de artistas (~10k filas) es
  // UNA entrada de cache compartida por todas las fichas y por las dos pestañas del modal
  mergeSuggestions: (entityType: 'album' | 'artist' | 'track', opts: { parent?: string; target?: string } = {}) =>
    apiFetch<MergeSuggestion[]>('/admin/merge-suggestions', {
      entityType,
      ...(opts.parent ? { parent: opts.parent } : {}),
      ...(opts.target ? { target: opts.target } : {}),
    }),

  // `signal` fuerza red: apiFetch salta la lectura de cache cuando lo recibe. Los botones
  // de "scan"/"rescan" lo pasan porque piden explícitamente datos frescos; la carga inicial
  // no, para que abrir la vista sea instantáneo desde cache
  albumRemergePreview: (albumId: string, signal?: AbortSignal) =>
    apiFetch<RemergePreview>('/admin/album-remerge-preview', { album: albumId }, signal),

  bulkRemergePreview: (scope: string, signal?: AbortSignal) =>
    apiFetch<BulkRemergePreview>('/admin/bulk-remerge-preview', { scope }, signal),

  batchMergeTracks: (trackPairs: Array<{ sourceTrackId: string; targetTrackId: string }>) =>
    apiMutate<BatchMergeResult>('POST', '/admin/batch-merge-tracks', { trackPairs }),

  // relaciones soft entre artistas: declaran el vínculo sin tocar el tracking, así que
  // no invalidan rankings ni agregados — sólo el detalle del artista y su propia lista
  listArtistRelations: () => apiFetch<ArtistRelationRule[]>('/admin/artist-relations'),

  createArtistRelation: (artistId: string, relatedId: string) =>
    apiMutate<{ id: number; artistId: string; relatedId: string }>('POST', '/admin/artist-relation', { artistId, relatedId }),

  deleteArtistRelation: (id: number) =>
    apiMutate<{ success: boolean }>('DELETE', `/admin/artist-relation/${id}`),

  // last.fm
  lastfmStatus: () => apiFetch<LastfmStatus>('/lastfm'),
  lastfmSync: () => apiMutate<{ ok: boolean; imported: number }>('POST', '/lastfm/sync'),
  lastfmBackfill: () => apiMutate<{ ok: boolean }>('POST', '/lastfm/backfill'),
  lastfmDisconnect: () => apiMutate<{ ok: boolean }>('DELETE', '/lastfm'),

  mieridStatus: () => apiFetch<MieridStatus>('/mierid'),
  mieridDisconnect: () => apiMutate<{ ok: boolean }>('DELETE', '/mierid'),

  // token del endpoint de scrobbling compatible listenbrainz
  listenTokenStatus: () => apiFetch<ListenTokenStatus>('/listen-token'),
  listenTokenRegenerate: () => apiMutate<ListenTokenStatus>('POST', '/listen-token'),
  listenTokenRevoke: () => apiMutate<{ ok: boolean }>('DELETE', '/listen-token'),

  // user management (admin)
  me: () => apiFetch<MeResponse>('/me'),
  // borrado definitivo de la cuenta propia; quien llama vacía el cache del dispositivo entero
  deleteAccount: () => apiMutate<void>('DELETE', '/me', undefined, { invalidate: false }),
  listUsers: () => apiFetch<UserRecord[]>('/admin/users'),
  addUser: (id: string, kind: 'spotify' | 'lastfm' | 'mierid' = 'spotify') =>
    apiMutate<UserRecord>('POST', '/admin/users',
      kind === 'lastfm' ? { lastfmUsername: id } : kind === 'mierid' ? { mieridUsername: id } : { spotifyId: id }),
  updateUser: (id: number, fields: { isAdmin?: boolean; isActive?: boolean }) =>
    apiMutate<UserRecord>('PUT', `/admin/users/${id}`, fields),
  deleteUser: (id: number) => apiMutate<{ success: boolean }>('DELETE', `/admin/users/${id}`),
  updateTrackDuration: (trackId: string, durationMs: number) =>
    apiMutate<{ success: boolean; durationMs: number }>('PATCH', `/admin/track/${encodeURIComponent(trackId)}`, { durationMs }),
  refreshTrackDuration: (trackId: string) =>
    apiMutate<{ success: boolean; durationMs: number; changed: boolean }>('POST', `/admin/track/${encodeURIComponent(trackId)}/refresh-duration`),

  // playlist API
  generatePlaylist: (body: { strategy: PlaylistStrategy; params: Record<string, unknown>; name?: string; preview?: boolean }) =>
    apiMutate<GeneratedPlaylist | PlaylistPreviewResponse>('POST', '/playlists/generate', body),

  listPlaylists: (limit = 20, offset = 0) =>
    apiFetch<PlaylistListResponse>('/playlists', { limit: String(limit), offset: String(offset) }),

  getPlaylist: (id: number) =>
    apiFetch<GeneratedPlaylist>(`/playlists/${id}`),

  deletePlaylist: (id: number, removeFromSpotify = false) =>
    apiMutate<{ success: boolean }>('DELETE', `/playlists/${id}${removeFromSpotify ? '?spotify=true' : ''}`),

  regeneratePlaylist: (id: number) =>
    apiMutate<GeneratedPlaylist>('POST', `/playlists/${id}/regenerate`),

  // configurar auto-regeneración (activar/desactivar + cadencia)
  setPlaylistSchedule: (id: number, autoRegenerate: boolean, interval?: RegenerateInterval) =>
    apiMutate<{ id: number; autoRegenerate: boolean; regenerateIntervalMs: number | null; lastRegeneratedAt: string | null }>(
      'POST', `/playlists/${id}/schedule`, { autoRegenerate, interval },
    ),

  // library playlists (V2)
  libraryPlaylists: (limit = 50, offset = 0) =>
    apiFetch<LibraryPlaylistListResponse>('/playlists/library', { limit: String(limit), offset: String(offset) }),

  libraryPlaylistDetail: (id: number, sort: RankingMetric = 'time') =>
    apiFetch<LibraryPlaylistDetail>(`/playlists/library/${id}`, { sort }),

  syncLibrary: () =>
    apiMutate<{ success: boolean }>('POST', '/playlists/library/sync'),

  syncLibraryPlaylist: (id: number) =>
    apiMutate<{ success: boolean }>('POST', `/playlists/library/${id}/sync`),

  // `trackIds`: las filas que cambian con ella (el grupo de merge del tema)
  addTrackToPlaylist: (playlistId: number, trackId: string) =>
    apiMutate<{ success: boolean; trackIds: string[] }>('POST', `/playlists/library/${playlistId}/tracks`, { trackId }),

  removeTrackFromPlaylist: (playlistId: number, trackId: string) =>
    apiMutate<{ success: boolean; trackIds: string[] }>('DELETE', `/playlists/library/${playlistId}/tracks`, { trackId }),

  importHistory: async (files: FileList): Promise<ImportResult> => {
    const formData = new FormData();
    for (const file of files) {
      formData.append('files', file);
    }
    const res = await fetch(`${apiBase()}/import`, { method: 'POST', body: formData });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `API error: ${res.status}`);
    }
    await applyMutationInvalidation('POST', '/import');
    return res.json();
  },

  // --- social ---
  socialUsers: () => apiFetch<DirectoryResponse>('/social/users'),

  socialProfile: (spotifyId: string, range: TimeRange = 'month', signal?: AbortSignal) =>
    apiFetch<ProfileResponse>(`/social/profile/${encodeURIComponent(spotifyId)}`, { range }, signal),

  // listas de favoritos y valoraciones del usuario: aparte del perfil, que se relee al
  // cambiar de rango y viaja también en los enlaces públicos
  profileShowcase: (spotifyId: string, ranks: boolean, signal?: AbortSignal) =>
    apiFetch<ProfileShowcase>(`/social/profile/${encodeURIComponent(spotifyId)}/showcase`, ranks ? { ranks: '1' } : undefined, signal),

  socialCompare: (spotifyId: string, range: TimeRange = 'all', signal?: AbortSignal) =>
    apiFetch<CompareResponse>(`/social/compare/${encodeURIComponent(spotifyId)}`, { range }, signal),

  socialFollows: () => apiFetch<FollowListResponse>('/social/follows'),

  follow: (spotifyId: string) =>
    apiMutate<{ success: boolean; following: boolean }>('POST', `/social/follows/${encodeURIComponent(spotifyId)}`),

  unfollow: (spotifyId: string) =>
    apiMutate<{ success: boolean; following: boolean }>('DELETE', `/social/follows/${encodeURIComponent(spotifyId)}`),

  socialFeed: () => apiFetch<FeedResponse>('/social/feed'),

  listShareLinks: () => apiFetch<ShareLinkListResponse>('/social/share-links'),

  createShareLink: (body: CreateShareLinkRequest = {}) =>
    apiMutate<ShareLink>('POST', '/social/share-links', body),

  revokeShareLink: (token: string) =>
    apiMutate<{ success: boolean }>('DELETE', `/social/share-links/${encodeURIComponent(token)}`),

  // --- público (sin sesión, vía publicFetch) ---
  publicShareProfile: (token: string, range?: TimeRange) =>
    publicFetch<ProfileResponse>(`/share/${encodeURIComponent(token)}`, range ? { range } : undefined),

  setAlbumCover: (albumId: string, imageUrl: string) =>
    apiMutate<{ ok: boolean }>('PUT', `/covers/album/${encodeURIComponent(albumId)}`, { imageUrl }),

  // color manual del álbum (#rrggbb) para gráficas y tinte; null vuelve al extraído de la portada
  setAlbumColor: (albumId: string, color: string | null) =>
    apiMutate<{ ok: boolean }>('PUT', `/covers/album/${encodeURIComponent(albumId)}/color`, { color }),

  setArtistImage: (artistId: string, imageUrl: string) =>
    apiMutate<{ ok: boolean }>('PUT', `/covers/artist/${encodeURIComponent(artistId)}`, { imageUrl }),

  // fondo del detalle: pick aparte sobre el mismo pool de fotos. null lo desactiva
  setArtistBackground: (artistId: string, imageUrl: string | null) =>
    apiMutate<{ ok: boolean }>('PUT', `/covers/artist/${encodeURIComponent(artistId)}/background`, { imageUrl }),

  // --- conciertos asistidos ---

  concerts: (signal?: AbortSignal) => apiFetch<ConcertListResponse>('/concerts', undefined, signal),

  concert: (id: number, signal?: AbortSignal) => apiFetch<Concert>(`/concerts/${id}`, undefined, signal),

  // reasignar el track de una canción del setlist (null la desvincula)
  setConcertSongTrack: (id: number, position: number, trackId: string | null) =>
    apiMutate<Concert>('PUT', `/concerts/${id}/songs/${position}`, { trackId }),

  // los conciertos del artista ya viajan dentro de artistDetail; esto es el
  // refresco puntual tras mutar, sin rehacer el detalle entero
  artistConcerts: (artistId: string) =>
    apiFetch<Concert[]>(`/concerts/artist/${encodeURIComponent(artistId)}`),

  createConcert: (input: ConcertInput) => apiMutate<Concert>('POST', '/concerts', input),

  updateConcert: (id: number, input: Omit<ConcertInput, 'artistId'>) =>
    apiMutate<Concert>('PUT', `/concerts/${id}`, input),

  deleteConcert: (id: number) => apiMutate<{ success: boolean }>('DELETE', `/concerts/${id}`),

  // candidatos de setlist.fm. `configured: false` en la respuesta significa que
  // el servidor no tiene SETLISTFM_API_KEY, no que el artista no tenga bolos
  setlistfmShows: (artistId: string, page = 1, year?: string | null, signal?: AbortSignal) =>
    apiFetch<SetlistfmSearchResponse>(
      `/concerts/setlistfm/${encodeURIComponent(artistId)}`,
      { page: String(page), ...(year ? { year } : {}) },
      signal,
    ),

  importSetlist: (artistId: string, setlistId: string, event?: ConcertEventInput) =>
    apiMutate<Concert>('POST', `/concerts/setlistfm/${encodeURIComponent(artistId)}`, { setlistId, event }),

  // cartel del recinto de un bolo un día (el suyo por defecto) y tus bolos de ese
  // día que aún no están en su evento
  concertLineup: (id: number, date?: string, signal?: AbortSignal) =>
    apiFetch<ConcertLineupResponse>(`/concerts/lineup/${id}`, date ? { date } : undefined, signal),

  // añade un acto al evento del bolo (su festival o, si no, como telonero) desde
  // un setlist de setlist.fm o un artista del catálogo. Devuelve el bolo
  addConcertAct: (id: number, act: { setlistId: string } | { artistId: string; date?: string }) =>
    apiMutate<Concert>('POST', `/concerts/${id}/acts`, act),

  // este bolo abrió para otro del mismo día; null lo suelta
  setConcertHeadliner: (id: number, headlinerId: number | null) =>
    apiMutate<Concert>('PUT', `/concerts/${id}/headliner`, { headlinerId }),

  // mete el bolo (con sus teloneros) en un festival existente o en uno nuevo
  setConcertFestival: (id: number, festival: { festivalId: number } | { name: string }) =>
    apiMutate<Concert>('PUT', `/concerts/${id}/festival`, festival),

  leaveConcertFestival: (id: number) => apiMutate<Concert>('DELETE', `/concerts/${id}/festival`),

  renameFestival: (id: number, name: string) =>
    apiMutate<{ id: number; name: string }>('PUT', `/concerts/festivals/${id}`, { name }),

  // los festivales del usuario, para el selector del alta, y la página de uno
  festivals: (signal?: AbortSignal) => apiFetch<FestivalSummary[]>('/concerts/festivals', undefined, signal),

  festival: (id: number, signal?: AbortSignal) => apiFetch<FestivalDetail>(`/concerts/festivals/${id}`, undefined, signal),

  // deshace el festival: sus actos se quedan como bolos sueltos
  deleteFestival: (id: number) => apiMutate<{ success: boolean }>('DELETE', `/concerts/festivals/${id}`),

  setAlbumRating: (albumId: string, rating: number, review: string | null) =>
    apiMutate<AlbumRating>('PUT', `/ratings/album/${encodeURIComponent(albumId)}`, { rating, review }),

  deleteAlbumRating: (albumId: string) =>
    apiMutate<{ success: boolean }>('DELETE', `/ratings/album/${encodeURIComponent(albumId)}`),

  // créditos corregidos (lista de artistas de un tema o un álbum, sólo para este usuario)
  entityCredits: (type: CreditSubjectType, id: string) =>
    apiFetch<EntityCredits>(`/credits/${type}/${encodeURIComponent(id)}`),

  setEntityCredits: (type: CreditSubjectType, id: string, artistIds: string[]) =>
    apiMutate<EntityCredits>('PUT', `/credits/${type}/${encodeURIComponent(id)}`, { artistIds }),

  resetEntityCredits: (type: CreditSubjectType, id: string) =>
    apiMutate<EntityCredits>('DELETE', `/credits/${type}/${encodeURIComponent(id)}`),

  // --- entidades ocultas de los rankings (ver shared/hidden.ts) ---
  // ocultar cambia qué entidades rankean, o sea TODO top, chart, record y report: las
  // mutaciones caen en el fallback de applyMutationInvalidation (cache entero), como
  // las colecciones
  hiddenEntities: () => apiFetch<HiddenEntity[]>('/hidden'),
  hideEntity: (type: EntityType, id: string) =>
    apiMutate<{ success: boolean }>('PUT', `/hidden/${type}/${encodeURIComponent(id)}`),
  unhideEntity: (type: EntityType, id: string) =>
    apiMutate<{ success: boolean }>('DELETE', `/hidden/${type}/${encodeURIComponent(id)}`),

  // --- temas movidos de álbum (ver shared/track-moves.ts) ---
  // mover cambia a qué álbum cuentan los plays: fallback de applyMutationInvalidation
  // (cache entero), como ocultar
  trackMoves: () => apiFetch<TrackMove[]>('/track-moves'),
  moveTrack: (trackId: string, albumId: string) =>
    apiMutate<{ success: boolean; trackId: string }>('PUT', `/track-moves/${encodeURIComponent(trackId)}`, { albumId }),
  restoreTrackAlbum: (trackId: string) =>
    apiMutate<{ success: boolean }>('DELETE', `/track-moves/${encodeURIComponent(trackId)}`),

  // renombrar un tema o un álbum (del catálogo, como la portada); null vuelve al de la
  // fuente. Sin regla propia en MUTATION_INVALIDATIONS a propósito: el nombre viaja en
  // todo lo que pinta la entidad, así que el fallback que lo purga todo es el correcto
  renameEntity: (type: 'album' | 'track', id: string, name: string | null) =>
    apiMutate<{ name: string; originalName: string | null }>('PUT', `/names/${type}/${encodeURIComponent(id)}`, { name }),

  // las subidas van por fetch directo (FormData, no JSON), así que invalidan a mano
  uploadAlbumCover: (albumId: string, file: File) =>
    uploadImage(`/covers/${encodeURIComponent(albumId)}`, file),

  uploadArtistImage: (artistId: string, file: File) =>
    uploadImage(`/covers/artist/${encodeURIComponent(artistId)}`, file),

  uploadArtistBackground: (artistId: string, file: File) =>
    uploadImage(`/covers/artist/${encodeURIComponent(artistId)}/background`, file),
};

async function uploadImage(path: string, file: File): Promise<{ imageUrl: string }> {
  // el tope se mira antes de subir: el servidor sólo lo rechaza con el fichero ya enviado
  if (file.size > UPLOAD_MAX_BYTES) throw new Error(UPLOAD_TOO_LARGE_ERROR);
  const formData = new FormData();
  formData.append('file', file);
  const res = await fetch(`${apiBase()}${path}`, { method: 'POST', body: formData });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(err.error || `API error: ${res.status}`);
  }
  await applyMutationInvalidation('POST', path);
  return res.json();
}

// sesiones de login activas (shape SessionInfo de @platform/auth)
export interface SessionInfo {
  hash: string;
  createdAt: number;
  expiresAt: number;
  userAgent: string | null;
  current: boolean;
}
export const listLoginSessions = () => apiFetch<{ sessions: SessionInfo[] }>('/settings/sessions');
export const logoutOtherSessions = () => apiMutate<{ ok: true; deleted: number }>('POST', '/settings/sessions/logout-others');
