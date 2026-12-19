// Barrel re-export del módulo de ingestión, split en sub-archivos por concern:
// - upsert.ts: upsert de track/artist/album + inserción de plays
// - enrichment.ts: enriquecimiento desde Spotify API + MusicBrainz
// - imports.ts: limpieza y resolución de entidades importadas desde Spotify Extended
// - dedup.ts: deduplicación de tracks/álbumes/plays
// - guest-credits.ts: invitados de los temas locales e importados
// - identity.ts: cosecha de isrc/mbid y convergencia de sintéticos por identidad

export { resolveLocalFileIds, resolveDuplicateTrackId, isSameSong, upsertTrack, insertLocalPlay, insertPlay } from './ingestion/upsert.js';
export { creditGuests } from './ingestion/guest-credits.js';
export { harvestTrackIsrcs, enrichImportTrackIdentity, mergeTracksByIdentity, mergeDuplicateTracksByIsrc } from './ingestion/identity.js';
export { ensureFullAlbumTracks, enrichArtistMetadata, enrichAlbumMetadata, fixVideoCovers, recoverSingleCovers, enrichLocalAlbumCovers, enrichImportTrackDurations } from './ingestion/enrichment.js';
export {
  cleanOrphanImports, cleanNonMusicImports,
  resolveImportArtists, resolveImportAlbums,
  fixTrackAlbumAssignments, fixTrackArtistAssociations,
  mergeImportTracks,
} from './ingestion/imports.js';
export { deduplicateTracks, deduplicateAlbums, deduplicateAlbumShells, deduplicateEmptyAlbumShells, deduplicateLocalAlbums, deduplicateSyntheticTracks, pruneOrphanSearchIndex, cleanDuplicatePlays, cleanBasicExtendedDuplicates, cleanCrossTrackDuplicates, cleanStartEndTwins, cleanStaleShortDurations } from './ingestion/dedup.js';
