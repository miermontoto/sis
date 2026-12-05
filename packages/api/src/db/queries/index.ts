// tipos y helpers
export type { Db, EntityType, Sort, StatsRow, AggregateRow, SeriesRow, RecentPlayRow } from './helpers.js';
export { getRangeStart, parseAsOf, namedRangeWindow, getPreviousPeriodRange, getPreviousPeriodRangeCustom, getLookbackPreviousPeriodRange, getDateTrunc, getDateTruncForDays, albumIdIn } from './helpers.js';

// queries genéricas de entidad
export { getEntityStats, getTrackPlayCounts, getTopEntities, getPrevPeriodEntities, getEntitySeries, getEntitySeriesBatch, getGlobalSeries, getRecentPlays, getHistoryPage, deleteHistoryEntries, getTrackLiveIds } from './entity.js';

// rankings
export { computeRankings, computeRankingsBatch, computeProjectedRankings, computeProjectedRankingsBatch, getRankingHistory, getRankingHistoryWithCrossovers, getRankingsWithHistory, getRecentRankChanges, scanProjectionBase, scanProjectionDelta } from './rankings.js';
export { getProjectionSession } from './projections.js';

// queries específicas
export { getArtistTopTracks, getArtistTopAlbums, getArtistOverlap, getArtistScopedRank, getArtistReleases } from './artist.js';
export { getAlbumArtists, getAlbumTracks, getAlbumRelatedSingles, getAlbumRating } from './album.js';
export { getFavouriteList, getFavouriteLists, getEntityFavouritePicks, getFavouriteDefaultRanks, getProfileRatings } from './favourites.js';
export { enrichTrack, enrichTracksBatch, getTrackAlbumBreakdown, getTrackVersions } from './track.js';
export { getTrackMoveAlbum } from './track-moves.js';
export { planTrackDedup, planAlbumDedup, planImportTrackMerges, planOrphanSearchIndex, planDuplicatePlays, planBasicExtendedDuplicates, planCrossTrackDuplicates } from './sweeps.js';
export { getRecords } from './records.js';
export type { EntityTypeFilter } from './records.js';
export { getChart, getChartPeaks, getChartRankSlice, chartPeakSlices, prevPeriod, getAvailablePeriods, getEntityChartHistory, fetchEntityMetadata } from './charts.js';

// conciertos asistidos + resolución del setlist contra la librería
export { getConcerts, getConcertSongs, getConcertSongPlays, getConcertStats, getArtistTrackCatalog, getTracksByArtistNames, getImportedSetlistIds, getConcertCounts, getTrackLiveConcerts, getConcertActs, getFestivals, getFestivalSummaries, getArtistsByNames, concertEventKey } from './concerts.js';
export type { ConcertRow, ConcertSongRow, ConcertActRow, FestivalSummaryRow } from './concerts.js';

// colecciones ("álbumes lógicos"): agregan álbumes y temas de un artista y sustituyen
// a sus miembros en los rankings (la capa que lo hace vive en helpers.ts)
export { getCollectionSummary, getArtistCollections, getCollectionMembers, getCollectionStats, getCollectionSeries, getCollectionTracks, getCollectionRecentPlays, getCollectionScope, getCollectionAlbumMembers, getCollectionRefs, getCollectionArtists, getCollectionCandidates, getEligibleCollections, getCollectionsIndex, getCollectionPlayOrder } from './collections.js';
export type { CollectionScope } from './collections.js';

// merge (genérico para albums / artists / tracks)
export { resolveEntityIds, getEntityMergeInfo, getEntityMergeGroup, getMergeSuggestions, listMergeRules } from './merge.js';
export type { MergeInfo, MergeSuggestionRow } from './merge.js';

// plegado automático de singles de adelanto en su álbum (ajuste autoMergeSingles)
export { planSingleFolds } from './single-fold.js';
export { planUpcomingFolds, releasedAlbumOfCollection, upcomingCandidateArtists, upcomingContextCandidates } from './upcoming.js';
export type { SingleFoldPlan } from './single-fold.js';

// relaciones soft entre artistas (sin efecto en el tracking)
export { getArtistRelations, getRelationStats } from './relations.js';
export type { RelatedArtistRow, RelationStatsRow } from './relations.js';

// créditos corregidos por el usuario (la capa que los aplica vive en helpers.ts)
export { getEntityCredits } from './credits.js';

// entity formatters
export { lookupArtist, lookupAlbum, formatTopTrackRows, formatTopArtistRow, formatTopAlbumRow, formatRecentPlays, formatArtistTrackRows, formatArtistAlbumRow } from './formatters.js';

// playlist library analytics
export { getLibraryPlaylists, getPlaylistTrackStats, getPlaylistGenres, getPlaylistSeries, getTrackPlaylistPresence, getArtistPlaylistPresence, getAlbumPlaylistPresence } from './playlist-library.js';

// social: perfil, compare, feed, streaks
export { getProfileSummary, composeComparison, getFeedActivity, getUserStreaks, getRecentPlaysForUsers, getUserPlayCount } from './social.js';
export type { ProfileSummaryRow, ComparisonResult, FeedActivityRow, SharedItemRow, StreaksRow, FeedPlayRow } from './social.js';

// export del historial del usuario
export { getExportBody } from './export.js';

// reports periódicos (semana / mes / año cerrados)
export { getReport, getNewEntities } from './reports.js';

// recuerdos de una fecha (widgets del dashboard y push diaria de aniversarios)
export { getOnThisDay, getReleaseAnniversaries, getFirstListenAnniversaries, getMemories } from './memories.js';
export type { OnThisDayYear, AnniversaryRow } from './memories.js';

// inline queries extraídas de stats.ts
export { getTopGenres, getHeatmap, getMonthlyDistribution, getStreakDays, getDiscoverySeries, searchEntities, lookupArtistById, lookupAlbumById, lookupTrackById, getTrackArtists, getAlbumCovers, setAlbumCover, insertAlbumCover, getArtistImages, rebuildPlaylistSearchIndex } from './inline.js';

// playlist strategies
export { strategyTopRange, strategyTopArtist, strategyTopGenre, strategyDeepCuts, strategyTimeVibes, strategyRediscovery, strategyTop, strategyChart, resolveEntitiesToTracks } from './playlists.js';
export type { TopRangeParams, TopArtistParams, TopGenreParams, DeepCutsParams, TimeVibesParams, RediscoveryParams, TopParams, ChartParams } from './playlists.js';
