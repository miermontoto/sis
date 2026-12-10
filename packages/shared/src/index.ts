// entidades base
export type { TrackInfo, FormattedArtist, FormattedAlbum } from './entities.js';

// top-* items
export type { TopTrackItem, TopArtistItem, TopAlbumItem, TopArtistGroup, TopArtistGroupMember, ArtistAxis } from './top.js';
export { DEFAULT_ARTIST_AXIS, ARTIST_AXIS_QUERY, artistAxisQuery, parseArtistAxis, hasArtistAxis } from './top.js';

// estadísticas
export type { ListeningTimeItem, HeatmapItem, StreaksData, GenreItem, DiscoveryItem, MonthlyDistributionItem } from './stats.js';
export type { MemoryYear, MemoryAnniversary, MemoriesResponse } from './memories.js';

// historial
export type { HistoryItem, HistoryResponse, HistorySource } from './history.js';
export { HISTORY_SOURCES } from './history.js';

// now playing
export type { NowPlayingResponse, LandedPlay, SpotifyDevice, DevicesResponse, PlayContextRequest, PlayContextResponse, QueueResponse, PlaybackQueueItem, PlaybackQueueRef, PlaybackQueueResponse, FriendActivity, FriendsActivityResponse } from './now-playing.js';

// configuración
export type { RankingMetric, WeekStartOption, Granularity, EntityType, DateRangeParams, AsOfParams, LocaleSetting, RankChangeLookback, AlbumTrackDisplay, SessionTrackingDisplay, SessionRankDisplay, NowPlayingDisplay, SocialVisibility, ArtistBackdrop } from './settings.js';
export { LOCALE_OPTIONS } from './settings.js';

// constantes compartidas
export { MIN_PLAY_MS, TIME_RANGES, CHART_SIZE, RECORDS_LIMIT, TOP_PAGE_LIMIT, INSIGHTS_GENRES_LIMIT, DEFAULT_TIME_RANGE, isTimeRange, ALBUM_RATING_MIN, ALBUM_RATING_MAX, ALBUM_REVIEW_MAX_CHARS, UPLOAD_MAX_BYTES, UPLOAD_TOO_LARGE_ERROR, CONCERT_TEXT_MAX_CHARS, CONCERT_NOTES_MAX_CHARS, CONCERT_YEAR_OPTIONS, SETLISTFM_AUTO_PAGES, MILESTONE_THRESHOLDS, nextMilestone, previousMilestone, PLAYLIST_MEMBERSHIP_MAX_IDS } from './constants.js';
export type { TimeRange } from './constants.js';

// detalle de entidades
export type { Rankings, ArtistScopedRank, ArtistDetail, ArtistOverlap, ArtistImage, AlbumDetail, AlbumCover, AlbumRating, TrackDetail, ReleaseEvent, AlbumSingle } from './detail.js';

// clasificación de entidades de artista de setlist.fm (cartel propio vs invitado)
export { classifySetlistfmBilling, acceptedSetlistfmArtists, billingLead } from './setlistfm-artists.js';
export type { SetlistfmBilling } from './setlistfm-artists.js';

// conciertos asistidos (+ setlist.fm)
export type { Concert, ConcertSong, ConcertRef, ConcertStats, ConcertListResponse, ConcertInput, SetlistfmShow, SetlistfmSearchResponse, ConcertAct, ConcertActRole, ConcertFestival, ConcertActArtist, ConcertEventInput, FestivalSummary, FestivalDetail, ConcertLineupAct, ConcertLineupResponse, ConcertLinks } from './concerts.js';
export { eventKeyOf, eventLineup } from './concerts.js';

export type { TrackVersion } from './versions.js';

// tarjeta de hover de entidad
export type { EntityCard, EntityCardPoint } from './card.js';

// notificaciones push
export type { NotificationType, DevicePlatform, PushPayload, DeviceTokenRecord, NotificationPreferences } from './notifications.js';

// charts
export type { ChartEntry, DropoutEntry, ChartResponse, ChartPeak, ChartPeakStats, RankingHistoryPoint, RankingHistoryPointWithCrossovers, RankingsWithHistory, CrossoverEntity, RankingCrossovers, ChartHistoryResponse } from './charts.js';

// records
export type { RecordEntry, ArtistRecordEntry, EntityRecords, TrackRecords, AlbumRecords, ArtistRecordsData, RecordsResponse, PlaylistPresenceItem, MonthCountEntry, YearEndFinish, YearRank, AlbumRank } from './records.js';

// accolades
export type { Accolade, AccoladesResponse } from './accolades.js';
export { ACCOLADE_RECORD_KEYS, WEEK_SCOPED_ACCOLADES, topDistinctEntries } from './accolades.js';

// búsqueda
export type { SearchResults } from './search.js';

// playlists
export type { PlaylistStrategy, RegenerateInterval, GeneratedPlaylist, PlaylistListResponse, PlaylistPreviewResponse, LibraryPlaylist, LibraryPlaylistListResponse, LibraryPlaylistTrack, LibraryPlaylistDetail } from './playlists.js';

// plegado automático de singles de adelanto en su álbum
export { inFoldWindow, pickSingleFold } from './single-fold.js';
export type { FoldTrack, FoldRelease, FoldTrackPair, SingleFold, SingleFoldOptions } from './single-fold.js';

// álbumes anunciados: sus singles rankean como el álbum que viene hasta que sale
export { parseSpotifyAlbumId, parseSpotifyPrereleaseId, embedTrackIds, upcomingMatch, itunesPreorders, itunesTracks } from './upcoming.js';
export type { UpcomingTrack, UpcomingRef, UpcomingLinkResult, UpcomingMatch, ItunesPreorder } from './upcoming.js';

// merge
export type { MergeRule, MergeSource, MergeSuggestion, AlbumMergePreview, AlbumMergeResult, AlbumMergeTrack, AlbumMergeMatch, RemergeConfidence, RemergePreview, RemergePreviewPair, BulkRemergeAlbum, BulkRemergePreview, MergeImpact, MergeImpactItem, MakeCanonicalResult, BatchMergeResult } from './merge.js';

// colecciones ("álbumes lógicos"): agregan álbumes y temas de un artista y
// sustituyen a sus miembros en los rankings
export type { CollectionMember, CollectionMemberType, AlbumCollectionSummary, CollectionDetail, CollectionRef, CollectionInput, CollectionConflict, CollectionCandidate, CollectionCandidates, CollectionIndexItem } from './collections.js';
export { COLLECTION_ID_PREFIX, collectionKey, isCollectionKey, parseCollectionKey, COLLECTION_NAME_MAX_CHARS, COLLECTION_NOTES_MAX_CHARS, COLLECTION_CANDIDATES_LIMIT } from './collections.js';

// relaciones soft entre artistas
export type { RelatedArtist, ArtistRelationRule, EntityRelation, RelationKind, ArtistGroups } from './relations.js';
export { ARTIST_GROUP_PREFIX, isArtistGroupKey, artistGroupsFromPairs } from './relations.js';

// atribuciones corregidas por el usuario (artistas de un tema o un álbum)
export type { CreditSubjectType, CreditArtist, EntityCredits, CreditsInput } from './credits.js';
export type { HiddenEntity } from './hidden.js';
export { isHiddenType } from './hidden.js';
export type { TrackMove, TrackMoveInput } from './track-moves.js';
export { isCreditSubjectType, CREDITS_MAX_ARTISTS } from './credits.js';

// proyecciones de ranking
export type { RankProjection, ProjectionResult, ProjectedRankingsResponse, RecentRankChange, RecentRankChangeItem, RecentRankChangesResponse } from './projections.js';

// usuarios
export type { MeResponse, UserRecord, ImportResult, HealthData, LastfmStatus, LastfmBackfillProgress, MieridStatus, ListenTokenStatus } from './users.js';

// social: perfiles, follows, feed, share links, compare
export type { ProfileSummary, SocialNowPlaying, ProfileResponse, SharedRankedItem, StreaksSummary, CompareResponse, DirectoryUser, DirectoryResponse, FollowUser, FollowListResponse, FeedItem, FeedPlayItem, FeedResponse, ShareLink, ShareLinkListResponse, CreateShareLinkRequest } from './social.js';
export { SHARE_TOKEN_BYTES, COMPARE_TOP_LIMIT, PROFILE_TOP_LIMIT, FEED_RECENT_DAYS, FEED_PLAYS_LIMIT, SOCIAL_OVERLAP_WEIGHT_DECAY, OVERLAP_TYPE_WEIGHTS } from './constants.js';

// consultas a musicbrainz (query lucene citada + comparación de títulos)
export { mbRecordingQuery, normalizeTitle, sameTitle, withoutRemasterSuffix } from './musicbrainz.js';

// modelo de periodo (etiquetas y límites compartidos con los charts)
export { periodForDate, periodBounds, adjacentPeriod, isClosedPeriod, isGranularity, isPeriodKey, WEEK_START_SHIFT_DAYS, weekShiftModifier } from './periods.js';
export type { PeriodBounds, PeriodCalendar } from './periods.js';

// mes, año o década del generador Favourites: por lanzamiento o por escucha
export { parseSpan, spanKey, spanAs, shiftSpan, releaseBounds, spanDates, compareSpansDesc, DECADE_YEARS } from './music-spans.js';
export type { MusicSpan, SpanGranularity, ReleaseBounds } from './music-spans.js';

// listas de favoritos y valoraciones que enseña el perfil
export { FAVOURITES_MAX_ITEMS, isFavouriteBasis, favouriteItemId } from './favourites.js';
export type { FavouriteBasis, FavouriteList, FavouritePick, ProfileRating, ProfileShowcase } from './favourites.js';
// zona horaria del calendario del usuario (medianoches de los periodos, horario de verano)
export { UTC_TIME_ZONE, resolveTimeZone, zoneOffsetMs, toWallTime, fromWallTime, zoneSegments } from './time-zone.js';
export type { ZoneSegment } from './time-zone.js';

// reports periódicos
export type { ReportResponse, ReportPeriod, ReportSummary, ReportFacts, ReportDayFact, ReportPlayRef, ReportEntityRef, ReportGenre, ReportDecade, ReportDiscovery, ReportDiscoveryStat, ReportNewPick, ReportMonth } from './reports.js';
export { REPORT_TOP_LIMIT, REPORT_GENRES_LIMIT, REPORT_GENRES_PREV_LIMIT, REPORT_INDEX_HISTORY } from './constants.js';

// logo (wordmark "sis"): geometría compartida por la web, la imagen og y los assets
export type { Wordmark } from './brand.js';
export { WORDMARK, WORDMARK_BOLD, wordmarkHeight, wordmarkSvg } from './brand.js';
