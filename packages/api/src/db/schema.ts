import { sqliteTable, text, integer, primaryKey, index, uniqueIndex, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { defineSessionTable } from '@platform/auth';

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  spotifyId: text('spotify_id').notNull().unique(),
  displayName: text('display_name'),
  imageUrl: text('image_url'),
  isAdmin: integer('is_admin', { mode: 'boolean' }).default(false),
  isActive: integer('is_active', { mode: 'boolean' }).default(true),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
});

// mbid/isrc: IDs externos estables (musicbrainz / industria) como evidencia de
// identidad multi-fuente. NULL = no consultado, '' = consultado sin resultado.
export const artists = sqliteTable('artists', {
  spotifyId: text('spotify_id').primaryKey(),
  name: text('name').notNull(),
  genres: text('genres', { mode: 'json' }).$type<string[]>().default([]),
  imageUrl: text('image_url'),
  popularity: integer('popularity'),
  mbid: text('mbid'),
  // barrido de fotos: NULL = nunca comprobado. imagePinned marca la elección manual
  // del usuario para que el barrido periódico no la sobrescriba (ver artist_images)
  imageCheckedAt: text('image_checked_at'),
  imagePinned: integer('image_pinned', { mode: 'boolean' }).notNull().default(false),
  // imagen de fondo del detalle, elegida a mano del pool de artist_images.
  // NULL = sin elección: el fondo cae a imageUrl
  backgroundUrl: text('background_url'),
  // cola de resolveImportArtists: último intento sin match en spotify de un artista
  // import:. NULL = nunca buscado
  resolveCheckedAt: text('resolve_checked_at'),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
});

export const albums = sqliteTable('albums', {
  spotifyId: text('spotify_id').primaryKey(),
  name: text('name').notNull(),
  imageUrl: text('image_url'),
  artistIds: text('artist_ids', { mode: 'json' }).$type<string[]>(),
  releaseDate: text('release_date'),
  totalTracks: integer('total_tracks'),
  albumType: text('album_type'),
  mbid: text('mbid'),
  // color manual (#rrggbb) para las gráficas y el tinte del hero; NULL = el extraído de la portada
  color: text('color'),
  // último tracklist completo pedido a spotify (ver ensureFullAlbumTracks)
  tracklistCheckedAt: text('tracklist_checked_at'),
  // nombre de la fuente cuando el usuario lo renombró; NULL = `name` es el de la fuente
  originalName: text('original_name'),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
});

export const tracks = sqliteTable('tracks', {
  spotifyId: text('spotify_id').primaryKey(),
  name: text('name').notNull(),
  albumId: text('album_id').references(() => albums.spotifyId),
  durationMs: integer('duration_ms').notNull(),
  trackNumber: integer('track_number'),
  discNumber: integer('disc_number'),
  explicit: integer('explicit', { mode: 'boolean' }).default(false),
  popularity: integer('popularity'),
  verifiedAlbum: integer('verified_album'),
  verifiedArtists: integer('verified_artists'),
  isrc: text('isrc'),
  mbid: text('mbid'),
  // nombre de la fuente cuando el usuario lo renombró; NULL = `name` es el de la fuente
  originalName: text('original_name'),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
});

export const trackArtists = sqliteTable('track_artists', {
  trackId: text('track_id').notNull().references(() => tracks.spotifyId),
  artistId: text('artist_id').notNull().references(() => artists.spotifyId),
  position: integer('position').notNull(),
}, (table) => [
  primaryKey({ columns: [table.trackId, table.artistId] }),
]);

export const listeningHistory = sqliteTable('listening_history', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  trackId: text('track_id').notNull().references(() => tracks.spotifyId),
  playedAt: text('played_at').notNull(),
  userId: integer('user_id').references(() => users.id),
  contextType: text('context_type'),
  contextUri: text('context_uri'),
  durationPlayedMs: integer('duration_played_ms'),
  // procedencia: 'spotify' | 'lastfm' | 'import' | clientes futuros. NULL = fila
  // anterior a la columna (fuente no comprobable)
  source: text('source'),
}, (table) => [
  uniqueIndex('idx_listening_history_user_played_at').on(table.userId, table.playedAt),
  index('idx_listening_history_played_at').on(table.playedAt),
  index('idx_listening_history_track_id').on(table.trackId),
  index('idx_listening_history_user_id').on(table.userId),
]);

export const authTokens = sqliteTable('auth_tokens', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').references(() => users.id).unique(),
  accessToken: text('access_token').notNull(),
  refreshToken: text('refresh_token').notNull(),
  expiresAt: text('expires_at').notNull(),
  scope: text('scope'),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
});

export const mergeRules = sqliteTable('merge_rules', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').references(() => users.id),
  entityType: text('entity_type').notNull(), // 'album' (extensible a 'track' en el futuro)
  sourceId: text('source_id').notNull(),
  targetId: text('target_id').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
});

// relación "soft" entre dos artistas: enlace simétrico y sin tipo que NO altera el
// tracking (a diferencia de un merge, la relación "hard": ahí un artista se absorbe
// dentro de otro). Sirve para dejar constancia de vínculos como "Julian Casablancas
// ←→ The Strokes", que son el mismo mundo pero no el mismo artista.
// El par se guarda normalizado (artist_a < artist_b) para que el UNIQUE deduplique
// las dos direcciones con un solo índice.
export const artistRelations = sqliteTable('artist_relations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  artistA: text('artist_a').notNull().references(() => artists.spotifyId),
  artistB: text('artist_b').notNull().references(() => artists.spotifyId),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  uniqueIndex('idx_artist_relations_pair').on(table.userId, table.artistA, table.artistB),
  index('idx_artist_relations_b').on(table.userId, table.artistB),
]);

// valoraciones de álbum por usuario: estrellas enteras (0-5, sin medias) + texto
// opcional. una fila por (user, album); el texto vive en la misma fila porque no
// existe review sin valoración. la lectura resuelve el grupo de merge entero.
export const albumRatings = sqliteTable('album_ratings', {
  userId: integer('user_id').notNull().references(() => users.id),
  albumId: text('album_id').notNull().references(() => albums.spotifyId),
  rating: integer('rating').notNull(),
  review: text('review'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  primaryKey({ columns: [table.userId, table.albumId] }),
]);

// festivales del usuario: agrupan actos (conciertos) de uno o varios días. Fecha
// y recinto salen de sus actos; aquí sólo vive lo que ningún acto tiene, el nombre
export const festivals = sqliteTable('festivals', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  name: text('name').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
});

// conciertos asistidos por usuario. una fila por (user, artista, fecha); el
// setlist vive en concert_songs. la lectura resuelve el grupo de merge del
// artista, igual que las valoraciones de álbum.
export const concerts = sqliteTable('concerts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  artistId: text('artist_id').notNull().references(() => artists.spotifyId),
  concertDate: text('concert_date').notNull(),
  venue: text('venue'),
  city: text('city'),
  country: text('country'),
  tour: text('tour'),
  notes: text('notes'),
  setlistfmId: text('setlistfm_id'),
  setlistfmUrl: text('setlistfm_url'),
  // el bolo al que este acto abrió (mismo día); null = no es telonero
  headlinerId: integer('headliner_id').references((): AnySQLiteColumn => concerts.id, { onDelete: 'set null' }),
  festivalId: integer('festival_id').references(() => festivals.id, { onDelete: 'set null' }),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  uniqueIndex('idx_concerts_unique').on(table.userId, table.artistId, table.concertDate),
  index('idx_concerts_user_date').on(table.userId, table.concertDate),
  index('idx_concerts_user_artist').on(table.userId, table.artistId),
  index('idx_concerts_headliner').on(table.headlinerId),
  index('idx_concerts_festival').on(table.festivalId),
]);

// canciones del setlist en orden de interpretación. trackId es la resolución
// contra la librería (NULL = el usuario no tiene esa canción): evidencia del
// matching, nunca una clave — de ahí que no lleve FK con cascada.
export const concertSongs = sqliteTable('concert_songs', {
  concertId: integer('concert_id').notNull().references(() => concerts.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  name: text('name').notNull(),
  trackId: text('track_id'),
  info: text('info'),
  isEncore: integer('is_encore').notNull().default(0),
  coverArtist: text('cover_artist'),
}, (table) => [
  primaryKey({ columns: [table.concertId, table.position] }),
]);

export const userSettings = sqliteTable('user_settings', {
  userId: text('user_id').notNull(),
  key: text('key').notNull(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  primaryKey({ columns: [table.userId, table.key] }),
]);

// playlists generadas por el usuario
export const generatedPlaylists = sqliteTable('generated_playlists', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  spotifyPlaylistId: text('spotify_playlist_id'),
  name: text('name').notNull(),
  strategy: text('strategy').notNull(), // 'top_tracks' | 'deep_cuts' | 'time_vibes' | 'rediscovery'
  params: text('params', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  trackCount: integer('track_count').notNull().default(0),
  // auto-regeneración programada: si autoRegenerate, el scheduler reejecuta la
  // estrategia cada regenerateIntervalMs (daily/weekly/monthly). lastRegeneratedAt
  // ancla el cálculo de "próxima ejecución" (fallback a createdAt si null)
  autoRegenerate: integer('auto_regenerate', { mode: 'boolean' }).notNull().default(false),
  regenerateIntervalMs: integer('regenerate_interval_ms'),
  lastRegeneratedAt: text('last_regenerated_at'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  index('idx_generated_playlists_user_id').on(table.userId),
]);

export const generatedPlaylistTracks = sqliteTable('generated_playlist_tracks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  playlistId: integer('playlist_id').notNull().references(() => generatedPlaylists.id),
  trackId: text('track_id').notNull().references(() => tracks.spotifyId),
  position: integer('position').notNull(),
}, (table) => [
  index('idx_gpt_playlist_id').on(table.playlistId),
]);

// playlists sincronizadas de spotify (biblioteca del usuario)
export const spotifyPlaylists = sqliteTable('spotify_playlists', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  spotifyId: text('spotify_id').notNull(),
  name: text('name').notNull(),
  imageUrl: text('image_url'),
  ownerName: text('owner_name'),
  isOwned: integer('is_owned', { mode: 'boolean' }).default(false),
  isAlgorithmic: integer('is_algorithmic', { mode: 'boolean' }).default(false),
  trackCount: integer('track_count').default(0),
  snapshotId: text('snapshot_id'),
  lastSyncedAt: text('last_synced_at'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  uniqueIndex('idx_spotify_playlists_user_spotify').on(table.userId, table.spotifyId),
]);

export const spotifyPlaylistTracks = sqliteTable('spotify_playlist_tracks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  playlistId: integer('playlist_id').notNull().references(() => spotifyPlaylists.id),
  trackId: text('track_id').notNull().references(() => tracks.spotifyId),
  position: integer('position').notNull(),
  addedAt: text('added_at'),
}, (table) => [
  index('idx_spt_playlist_id').on(table.playlistId),
  uniqueIndex('idx_spt_playlist_track').on(table.playlistId, table.trackId),
]);

// espejo de los "liked songs" de spotify. track_id va SIN FK a tracks a
// propósito: es una copia del conjunto que vive en spotify, no catálogo — la
// biblioteca guardada incluye temas nunca escuchados, y con foreign_keys = ON
// la FK obligaría a upsertear todo ese catálogo para poder guardarlos.
// track_id es el id que tiene SPOTIFY, no el del catálogo (con él se quita el like);
// isrc + duración son la evidencia con la que se cruza al catálogo al leer
export const likedTracks = sqliteTable('liked_tracks', {
  userId: integer('user_id').notNull().references(() => users.id),
  trackId: text('track_id').notNull(),
  addedAt: text('added_at'),
  isrc: text('isrc'),
  durationMs: integer('duration_ms'),
}, (table) => [
  primaryKey({ columns: [table.userId, table.trackId] }),
]);

// marca del último sync del espejo. `total` es el que reportó spotify entonces:
// comparar contra él (y no contra nuestro recuento) detecta altas y bajas sin
// paginar, y sobrevive a los temas que saltamos (ficheros locales)
export const likedSyncState = sqliteTable('liked_sync_state', {
  userId: integer('user_id').primaryKey().references(() => users.id),
  total: integer('total').notNull().default(0),
  syncedAt: text('synced_at').notNull().$defaultFn(() => new Date().toISOString()),
});

// tabla canónica de sesiones de la plataforma (@platform/auth). reemplaza a la
// tabla `sessions` legacy (denormalizaba spotifyId/isAdmin); la física vieja queda
// huérfana hasta una migración de limpieza.
export const authSessions = defineSessionTable(() => users.id);

// cuentas last.fm vinculadas (sso + fuente de scrobbles). el cursor y el estado
// de backfill viven aquí y no en polling_state: la integración es opcional por
// usuario y se borra entera al desvincular.
export const lastfmAccounts = sqliteTable('lastfm_accounts', {
  userId: integer('user_id').primaryKey().references(() => users.id),
  username: text('username').notNull().unique(),
  sessionKey: text('session_key'),
  lastScrobbleUts: integer('last_scrobble_uts'),
  backfillDone: integer('backfill_done', { mode: 'boolean' }).notNull().default(false),
  // último sync que last.fm respondió, y el error del último intento (NULL = fue bien)
  lastSyncAt: text('last_sync_at'),
  lastSyncError: text('last_sync_error'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
});

// tokens de scrobbling (API compatible listenbrainz): un token por usuario,
// regenerable. los clientes push (pano scrobbler, web scrobbler…) lo mandan en
// Authorization: Token <x>
export const listenTokens = sqliteTable('listen_tokens', {
  userId: integer('user_id').primaryKey().references(() => users.id),
  token: text('token').notNull().unique(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  lastUsedAt: text('last_used_at'),
});

// cuentas id.mier.info vinculadas (sso propio, oidc). solo identidad: el sub
// es el identificador estable del issuer; username es informativo (ui/logs)
export const mieridAccounts = sqliteTable('mierid_accounts', {
  userId: integer('user_id').primaryKey().references(() => users.id),
  sub: text('sub').notNull().unique(),
  username: text('username'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
});

export const pollingState = sqliteTable('polling_state', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').references(() => users.id).unique(),
  lastRecentlyPlayedCursor: text('last_recently_played_cursor'),
  lastPollAt: text('last_poll_at'),
  lastCurrentlyPlayingTrackId: text('last_currently_playing_track_id'),
  lastCurrentlyPlayingAt: text('last_currently_playing_at'),
  lastCurrentlyPlayingAlbumId: text('last_currently_playing_album_id'),
});

// relación social dirigida (follower → followed), par único
export const follows = sqliteTable('follows', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  followerId: integer('follower_id').notNull().references(() => users.id),
  followedId: integer('followed_id').notNull().references(() => users.id),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  uniqueIndex('idx_follows_pair').on(table.followerId, table.followedId),
  index('idx_follows_follower').on(table.followerId),
  index('idx_follows_followed').on(table.followedId),
]);

// notificaciones push: tokens de dispositivo (FCM android/ios, PushSubscription web)
// para web el token = JSON.stringify(PushSubscription). FK a users.id (INTEGER).
export const deviceTokens = sqliteTable('device_tokens', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  token: text('token').notNull().unique(),
  platform: text('platform').notNull(), // 'android' | 'ios' | 'web'
  userAgent: text('user_agent'),
  isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  lastActiveAt: text('last_active_at'),
}, (table) => [
  index('idx_device_tokens_user_active').on(table.userId, table.isActive),
]);

// notificaciones push: dedup de envíos. entity_id/period usan '' NOT NULL (no NULL)
// para que el UNIQUE deduplique (SQLite trata los NULL como distintos).
export const sentNotifications = sqliteTable('sent_notifications', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull(),
  notificationType: text('notification_type').notNull(),
  entityId: text('entity_id').notNull().default(''),
  period: text('period').notNull().default(''),
  rank: integer('rank'),
  // formato 'YYYY-MM-DD HH:MM:SS' UTC igual que datetime('now') del DDL, para que la
  // comparación de string del throttle (sent_at >= datetime('now','-1 day')) sea correcta
  // aunque se inserte vía drizzle (el runtime usa raw SQL y el default del DDL)
  sentAt: text('sent_at').notNull().$defaultFn(() => new Date().toISOString().slice(0, 19).replace('T', ' ')),
}, (table) => [
  uniqueIndex('idx_sent_notifications_dedup').on(table.userId, table.notificationType, table.entityId, table.period),
]);

// notificaciones push: último periodo procesado por usuario y granularidad, para
// detectar cierres de chart ('week') y el cambio de día de los eventos diarios
// ('day') en el tick de polling sin refirar.
export const notificationPeriodState = sqliteTable('notification_period_state', {
  userId: integer('user_id').notNull(),
  granularity: text('granularity').notNull(), // 'week' | 'day' (extensible a 'month'|'year')
  lastPeriod: text('last_period').notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.granularity] }),
]);

// tokens públicos revocables que exponen un snapshot de perfil sin sesión
export const shareLinks = sqliteTable('share_links', {
  token: text('token').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id),
  kind: text('kind').notNull(), // 'profile' (extensible en el futuro)
  range: text('range'), // TimeRange congelado del enlace; null = lo elige el visitante
  label: text('label'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  revokedAt: text('revoked_at'), // soft-revoke; null = activo
  lastAccessedAt: text('last_accessed_at'),
}, (table) => [
  index('idx_share_links_user').on(table.userId),
]);

// "álbum lógico": contenedor creado por el usuario que agrega otros álbumes y temas
// sueltos del mismo artista (una trilogía, una era, los singles de un año). A
// diferencia de un merge NO absorbe a sus miembros —sus páginas siguen enteras—,
// pero en los rankings SÍ los sustituye: sus plays se atribuyen a la colección.
//
// La colección ES un álbum: tiene su fila en `albums` con el id `collection:<id>`, y
// por eso hereda sin más portada, color, valoración, buscador y la vista de detalle
// entera. Esta tabla sólo guarda lo que un álbum no tiene: de quién es y de qué
// artista. La fila de `albums` nace con `artist_ids` y `release_date` a NULL a
// propósito: es lo que mantiene a los cuatro barridos de dedup lejos de ella (todos
// exigen tracks, créditos o una fecha real).
export const albumCollections = sqliteTable('album_collections', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  // artista dueño: quien presta la sección del detalle donde se listan y, sobre todo,
  // quien decide qué puede entrar (ver isEligibleMember)
  artistId: text('artist_id').notNull().references(() => artists.spotifyId),
  notes: text('notes'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  index('idx_album_collections_user').on(table.userId),
  index('idx_album_collections_user_artist').on(table.userId, table.artistId),
]);

// miembros de una colección: álbumes enteros o temas sueltos. `user_id` va
// denormalizado para que el lookup del ranking sea una sola bajada de índice, igual
// que en merge_rules. El UNIQUE(user_id, entity_type, entity_id) es la pieza que
// sostiene "la colección sustituye a sus miembros": si un álbum pudiera estar en dos,
// sus plays se contarían dos veces y el ranking saldría inflado.
export const albumCollectionMembers = sqliteTable('album_collection_members', {
  collectionId: integer('collection_id').notNull().references(() => albumCollections.id, { onDelete: 'cascade' }),
  userId: integer('user_id').notNull().references(() => users.id),
  // member_type / member_id y no entity_type / entity_id: las queries de ranking
  // alias su columna de agrupación como `entity_id`, y con ese nombre aquí el
  // GROUP BY se vuelve ambiguo en cuanto el join de pertenencia entra en la query
  memberType: text('member_type').notNull(), // 'album' | 'track'
  memberId: text('member_id').notNull(),
  position: integer('position').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  primaryKey({ columns: [table.collectionId, table.memberType, table.memberId] }),
  uniqueIndex('idx_acm_unique_member').on(table.userId, table.memberType, table.memberId),
]);

// créditos corregidos por el usuario (shared/credits.ts): si un tema o un álbum tiene
// filas aquí para un usuario, ESAS son su lista de artistas para él —sustitución
// entera, con la posición 0 como principal—. Sin FK en subject_id ni en artist_id: el
// tema, el álbum y el artista pueden fusionarse o renombrarse físicamente (con
// foreign_keys = ON una FK tumbaría el barrido entero), y los barridos los re-apuntan
// (reassignTrackRefs/reassignAlbumRefs, resolveImportArtists).
// subject_* y no entity_*: por lo mismo que album_collection_members (el GROUP BY
// entity_id de las queries de ranking se volvería ambiguo).
export const creditOverrides = sqliteTable('credit_overrides', {
  userId: integer('user_id').notNull().references(() => users.id),
  subjectType: text('subject_type').notNull(), // 'track' | 'album'
  subjectId: text('subject_id').notNull(),
  artistId: text('artist_id').notNull(),
  position: integer('position').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  primaryKey({ columns: [table.userId, table.subjectType, table.subjectId, table.artistId] }),
  index('idx_credit_overrides_artist').on(table.userId, table.subjectType, table.artistId),
]);

// listas del generador Favourites: una fila por puesto; la lista es (usuario, tipo,
// lectura, periodo). item_id sin FK: los merges físicos la repuntan (ver legacy-ddl)
export const favouriteItems = sqliteTable('favourite_items', {
  userId: integer('user_id').notNull().references(() => users.id),
  itemType: text('item_type').notNull(), // 'track' | 'album' | 'artist'
  basis: text('basis').notNull(), // 'released' | 'listened'
  span: text('span').notNull(), // clave de shared/music-spans
  position: integer('position').notNull(),
  itemId: text('item_id').notNull(),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  primaryKey({ columns: [table.userId, table.itemType, table.basis, table.span, table.position] }),
  uniqueIndex('idx_favourite_items_item').on(table.userId, table.itemType, table.basis, table.span, table.itemId),
]);

// entidades que el usuario oculta de los rankings (ver legacy-ddl.ts). Por su id
// canónico de merge; un álbum oculto arrastra a sus temas (hiddenFilter en helpers.ts)
export const hiddenEntities = sqliteTable('hidden_entities', {
  userId: integer('user_id').notNull().references(() => users.id),
  hiddenType: text('hidden_type').notNull(), // 'track' | 'album' | 'artist'
  hiddenId: text('hidden_id').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  primaryKey({ columns: [table.userId, table.hiddenType, table.hiddenId] }),
]);

// temas que el usuario movió a otro álbum (ver legacy-ddl.ts y db/queries/catalog-view.ts).
// Por el id canónico de merge del tema; sin FK en los ids, que los barridos re-apuntan
export const trackAlbumOverrides = sqliteTable('track_album_overrides', {
  userId: integer('user_id').notNull().references(() => users.id),
  trackId: text('track_id').notNull(),
  albumId: text('album_id').notNull(),
  discNumber: integer('disc_number'),
  trackNumber: integer('track_number'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  primaryKey({ columns: [table.userId, table.trackId] }),
  index('idx_track_album_overrides_album').on(table.userId, table.albumId),
]);

// versión del catálogo resuelto de cada usuario (0 = el compartido). La suben triggers
// (legacy-ddl.ts), nunca el código: ver db/queries/catalog-view.ts
export const catalogVersions = sqliteTable('catalog_versions', {
  userId: integer('user_id').primaryKey(),
  version: integer('version').notNull(),
});

// singles que el barrido automático (services/single-fold.ts) ya plegó en su álbum para
// un usuario. Es la memoria que impide repetirlo: deshacer el merge a mano tiene que
// durar, y sin esta fila la pasada siguiente lo volvería a crear. Sin FK en los ids por
// lo mismo que credit_overrides; reassignAlbumRefs los re-apunta
export const singleFolds = sqliteTable('single_folds', {
  userId: integer('user_id').notNull().references(() => users.id),
  singleId: text('single_id').notNull(),
  albumId: text('album_id').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  primaryKey({ columns: [table.userId, table.singleId] }),
]);

// último horneado de records por usuario (services/records-cache.ts): sobrevive al deploy
// y se sirve, marcado como provisional, mientras se rehornea
export const recordsCache = sqliteTable('records_cache', {
  userId: integer('user_id').primaryKey().references(() => users.id),
  cacheKey: text('cache_key').notNull(),
  dataTs: text('data_ts'),
  version: text('version').notNull(),
  stale: integer('stale').notNull().default(0),
  payload: text('payload').notNull(),
  bakedAt: text('baked_at').notNull(),
});
