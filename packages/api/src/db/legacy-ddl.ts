// el esquema de sis, fuera de drizzle: las tablas base (base-schema.ts), columnas e índices
// añadidos ad-hoc, tablas multi-user/social, fts5 y la tabla canónica de sesiones de la
// plataforma. se ejecuta en cada boot (idempotente), sólo en el main thread.
import type Database from 'better-sqlite3';
import { ALBUM_RATING_MIN, ALBUM_RATING_MAX } from '@sis/shared';
import { createLogger } from '../services/logger.js';
import { BASE_INDEXES, BASE_TABLES } from './base-schema.js';

const log = createLogger('db');
export function applyLegacyDdl(sqlite: Database.Database): void {
  // lo primero, y sin capturar el error: casi todo lo de abajo cuelga de estas tablas y va en
  // un try/catch mudo, que es justo lo que escondía que en una bd nueva no existieran
  sqlite.exec(BASE_TABLES);
  for (const ddl of BASE_INDEXES) {
    try { sqlite.exec(ddl); } catch (err) { log.warn(`índice base no creado (${ddl}):`, err); }
  }

  // columnas e índices adicionales no gestionados por drizzle
  try { sqlite.exec('ALTER TABLE tracks ADD COLUMN verified_album INTEGER'); } catch {}
  try { sqlite.exec('ALTER TABLE tracks ADD COLUMN verified_artists INTEGER'); } catch {}
  try { sqlite.exec('ALTER TABLE tracks ADD COLUMN disc_number INTEGER'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tracks_album_id ON tracks(album_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_track_artists_track_id ON track_artists(track_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_track_artists_artist_id ON track_artists(artist_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_lh_user_track ON listening_history(user_id, track_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_lh_user_track_played_at ON listening_history(user_id, track_id, played_at)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_merge_rules_lookup ON merge_rules(entity_type, source_id, user_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_merge_rules_target ON merge_rules(user_id, entity_type, target_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_ta_artist_position ON track_artists(artist_id, position)'); } catch {}
  // identidad multi-fuente: IDs externos estables como EVIDENCIA de resolución, no
  // como claves. isrc viene de spotify (external_ids del track), mbid de last.fm /
  // musicbrainz. convención de centinela: NULL = no consultado, '' = consultado sin
  // resultado (misma que image_url en enrichment).
  try { sqlite.exec('ALTER TABLE tracks ADD COLUMN isrc TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE tracks ADD COLUMN mbid TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE artists ADD COLUMN mbid TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE albums ADD COLUMN mbid TEXT'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tracks_isrc ON tracks(isrc)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tracks_mbid ON tracks(mbid)'); } catch {}

  // procedencia del play: 'spotify' (polling) | 'lastfm' (sync de scrobbles) |
  // 'import' (ficheros de export) | futuros clientes de scrobbling. el backfill corre
  // solo cuando el ALTER acaba de crear la columna (si ya existía, lanza y salta al
  // catch): heurística best-effort — tracks sintéticos vinieron de imports/scrobbles;
  // el resto queda NULL (= anterior a la columna, fuente no comprobable).
  try {
    sqlite.exec('ALTER TABLE listening_history ADD COLUMN source TEXT');
    sqlite.exec(`UPDATE listening_history SET source = 'import'
      WHERE track_id LIKE 'import:%' OR track_id LIKE 'local:%'`);
  } catch {}

  try { sqlite.exec('ALTER TABLE polling_state ADD COLUMN is_playing INTEGER DEFAULT 0'); } catch {}
  try { sqlite.exec('ALTER TABLE polling_state ADD COLUMN session_started_at TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE polling_state ADD COLUMN progress_ms INTEGER'); } catch {}
  // el álbum del que suena el tema, que no tiene por qué ser el de su fila (ver now-playing.ts)
  try { sqlite.exec('ALTER TABLE polling_state ADD COLUMN last_currently_playing_album_id TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE albums ADD COLUMN artist_ids TEXT'); } catch {}

  // auto-regeneración de playlists generadas (scheduler reejecuta la estrategia)
  try { sqlite.exec('ALTER TABLE generated_playlists ADD COLUMN auto_regenerate INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { sqlite.exec('ALTER TABLE generated_playlists ADD COLUMN regenerate_interval_ms INTEGER'); } catch {}
  try { sqlite.exec('ALTER TABLE generated_playlists ADD COLUMN last_regenerated_at TEXT'); } catch {}

  // multi-user: tabla de usuarios
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      spotify_id TEXT NOT NULL UNIQUE,
      display_name TEXT,
      image_url TEXT,
      is_admin INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  } catch {}

  // multi-user: userId en tablas existentes
  try { sqlite.exec('ALTER TABLE auth_tokens ADD COLUMN user_id INTEGER REFERENCES users(id)'); } catch {}
  try { sqlite.exec('ALTER TABLE polling_state ADD COLUMN user_id INTEGER REFERENCES users(id)'); } catch {}
  try { sqlite.exec('ALTER TABLE listening_history ADD COLUMN user_id INTEGER REFERENCES users(id)'); } catch {}
  try { sqlite.exec('ALTER TABLE merge_rules ADD COLUMN user_id INTEGER REFERENCES users(id)'); } catch {}

  // multi-user: reemplazar unique en played_at por composite (user_id, played_at)
  try { sqlite.exec('DROP INDEX IF EXISTS listening_history_played_at_unique'); } catch {}
  try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_listening_history_user_played_at ON listening_history(user_id, played_at)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_listening_history_user_id ON listening_history(user_id)'); } catch {}

  // album covers: historial de portadas observadas + uploads
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS album_covers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      album_id TEXT NOT NULL,
      image_url TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'spotify',
      observed_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(album_id, image_url)
    )`);
  } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_album_covers_album_id ON album_covers(album_id)'); } catch {}

  // artist images: historial de fotos observadas + uploads (espejo de album_covers).
  // a diferencia de las portadas —reobservadas en cada play ingerido— las fotos de
  // artista solo llegan por /v1/artists, así que quien alimenta el historial es el
  // barrido periódico de enrichArtistMetadata (ver image_checked_at abajo)
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS artist_images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id TEXT NOT NULL,
      image_url TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'spotify',
      observed_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(artist_id, image_url)
    )`);
    // sembrar el historial con la foto actual de cada artista: el catálogo ya enriquecido
    // nunca se repide entero, así que sin esto el picker saldría vacío para siempre.
    // solo la primera vez (tabla vacía): en cada boot sería un scan de artists inútil
    if (!sqlite.prepare('SELECT 1 FROM artist_images LIMIT 1').get()) {
      sqlite.exec(`INSERT OR IGNORE INTO artist_images (artist_id, image_url, source)
        SELECT spotify_id, image_url, 'spotify' FROM artists
        WHERE image_url IS NOT NULL AND image_url != ''`);
    }
  } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_artist_images_artist_id ON artist_images(artist_id)'); } catch {}

  // barrido round-robin de fotos de artista: NULL = nunca comprobado (va primero).
  // columna propia y no artists.updated_at porque cada play ingerido refresca esa,
  // con lo que los artistas más escuchados jamás llegarían a la cabeza de la cola
  try { sqlite.exec('ALTER TABLE artists ADD COLUMN image_checked_at TEXT'); } catch {}
  // foto elegida a mano (upload o pick en el picker): el barrido no la pisa
  try { sqlite.exec('ALTER TABLE artists ADD COLUMN image_pinned INTEGER NOT NULL DEFAULT 0'); } catch {}
  // imagen de fondo del detalle: pick independiente de la foto redonda. NULL = sin
  // elección, el fondo cae a image_url (barrido de spotify). sale del mismo pool de
  // artist_images, así que no necesita historial propio
  try { sqlite.exec('ALTER TABLE artists ADD COLUMN background_url TEXT'); } catch {}
  // cola de resolveImportArtists: cuándo se buscó en spotify un artista import: sin
  // encontrarlo (NULL = nunca, va primero). sustituye al rename a unresolved:, que
  // cambiaba la PK con track_artists apuntándola y la FK lo rechazaba
  try { sqlite.exec('ALTER TABLE artists ADD COLUMN resolve_checked_at TEXT'); } catch {}
  // color manual del álbum (#rrggbb) para las gráficas y el tinte del hero. NULL = el que
  // se extrae de la portada en el cliente, que sigue siendo el valor por defecto
  try { sqlite.exec('ALTER TABLE albums ADD COLUMN color TEXT'); } catch {}
  // última vez que ensureFullAlbumTracks pidió el tracklist a spotify y lo terminó: con
  // él no se repite durante ALBUM_TRACKLIST_RECHECK_MS aunque el recuento no cuadre
  try { sqlite.exec('ALTER TABLE albums ADD COLUMN tracklist_checked_at TEXT'); } catch {}
  // nombre renombrado a mano (services/entity-names.ts): `name` es el que se enseña y aquí
  // queda el de la fuente, que es con el que siguen llegando plays e imports. NULL = sin
  // renombrar
  try { sqlite.exec('ALTER TABLE albums ADD COLUMN original_name TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE tracks ADD COLUMN original_name TEXT'); } catch {}
  // el reuso de álbum por nombre de upsertTrack (sourceNameIs) corre en cada tema ingestado
  // y sin índice barría la tabla entera (5ms → 0.05ms, MULTI-INDEX OR). Las expresiones
  // tienen que casar con las de sourceNameIs, y el de original_name no puede ser parcial:
  // sqlite no deduce `original_name IS NOT NULL` de `lower(original_name) = ?` y el OR
  // entero volvería al scan
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_albums_lower_name ON albums(lower(name))'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_albums_lower_original_name ON albums(lower(original_name))'); } catch {}
  // lo mismo para la escalera de nombres de history-import: sin ellos cada título barría el
  // catálogo (45ms) y un backfill de 365k scrobbles paraba el main thread ~20min (ahora ~8s)
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tracks_lower_name ON tracks(lower(name))'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tracks_lower_original_name ON tracks(lower(original_name))'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_artists_lower_name ON artists(lower(name))'); } catch {}

  // multi-user: unique en user_id para auth_tokens y polling_state
  try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_tokens_user_id ON auth_tokens(user_id)'); } catch {}
  try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_polling_state_user_id ON polling_state(user_id)'); } catch {}

  // social: follows (relación dirigida follower → followed)
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS follows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      follower_id INTEGER NOT NULL REFERENCES users(id),
      followed_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  } catch {}
  try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_follows_pair ON follows(follower_id, followed_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_follows_follower ON follows(follower_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_follows_followed ON follows(followed_id)'); } catch {}

  // social: share links (tokens públicos revocables)
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS share_links (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL,
      range TEXT,
      label TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      revoked_at TEXT,
      last_accessed_at TEXT
    )`);
  } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_share_links_user ON share_links(user_id)'); } catch {}

  // FTS5: índice de búsqueda full-text para artistas, álbumes y tracks
  try {
    sqlite.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(
      entity_id UNINDEXED,
      entity_type UNINDEXED,
      name,
      extra_text,
      tokenize='unicode61 remove_diacritics 2'
    )`);

    // sólo si está vacío: de ahí en adelante lo mantienen los triggers de abajo y lo purga
    // pruneOrphanSearchIndex (medido contra una reconstrucción tras altas, renombres, cambios
    // de créditos, merges físicos y scrobbles: sin deriva). reconstruirlo en cada arranque
    // eran ~0.6s y ~105k filas reescritas. si cambias qué se indexa, añade aquí un DROP TABLE
    // de una sola vez, igual que el resto del ddl legacy
    const emptyIndex = !sqlite.prepare('SELECT 1 FROM search_index LIMIT 1').get();
    if (emptyIndex) {
      sqlite.exec('BEGIN');
      sqlite.exec(`INSERT INTO search_index (entity_id, entity_type, name, extra_text)
        SELECT spotify_id, 'artist', name, '' FROM artists WHERE spotify_id NOT LIKE 'import:%'`);
      sqlite.exec(`INSERT INTO search_index (entity_id, entity_type, name, extra_text)
        SELECT spotify_id, 'album', name, '' FROM albums WHERE spotify_id NOT LIKE 'import:%'`);
      sqlite.exec(`INSERT INTO search_index (entity_id, entity_type, name, extra_text)
        SELECT t.spotify_id, 'track', t.name, COALESCE(ar.name, '')
        FROM tracks t
        LEFT JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.position = 0
        LEFT JOIN artists ar ON ar.spotify_id = ta.artist_id
        WHERE t.spotify_id NOT LIKE 'import:%'`);
      sqlite.exec(`INSERT INTO search_index (entity_id, entity_type, name, extra_text)
        SELECT CAST(id AS TEXT), 'playlist_library', name, COALESCE(owner_name, '') FROM spotify_playlists`);
      sqlite.exec(`INSERT INTO search_index (entity_id, entity_type, name, extra_text)
        SELECT CAST(id AS TEXT), 'playlist_generated', name, strategy FROM generated_playlists`);
      sqlite.exec('COMMIT');
      log.info('índice FTS5 poblado');
    }

    // triggers para mantener el índice sincronizado con inserts/updates.
    // los AFTER UPDATE llevan guarda de cambio: un `ON CONFLICT DO UPDATE SET name = …`
    // los dispara aunque el valor no cambie, y cada disparo borra de search_index por
    // entity_id (UNINDEXED en fts5 → recorre el índice entero, ~16ms). sin la guarda,
    // upsertTrack costaba 108ms en vez de 5ms y el sync de playlists bloqueaba el
    // event loop 11-12s por página
    for (const trigger of [
      'fts_artists_ai',
      'fts_artists_au',
      'fts_albums_ai',
      'fts_albums_au',
      'fts_tracks_ai',
      'fts_tracks_au',
      'fts_track_artists_ai',
      'fts_track_artists_au',
      'fts_track_artists_ad',
    ]) {
      sqlite.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
    }
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS fts_artists_ai AFTER INSERT ON artists
      WHEN NEW.spotify_id NOT LIKE 'import:%' BEGIN
        DELETE FROM search_index WHERE entity_id = NEW.spotify_id AND entity_type = 'artist';
        INSERT INTO search_index(entity_id, entity_type, name, extra_text)
        VALUES (NEW.spotify_id, 'artist', NEW.name, '');
      END`);
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS fts_artists_au AFTER UPDATE OF name ON artists
      WHEN NEW.spotify_id NOT LIKE 'import:%' AND OLD.name IS NOT NEW.name BEGIN
        DELETE FROM search_index WHERE entity_id = NEW.spotify_id AND entity_type = 'artist';
        INSERT INTO search_index(entity_id, entity_type, name, extra_text)
        VALUES (NEW.spotify_id, 'artist', NEW.name, '');
        DELETE FROM search_index
        WHERE entity_type = 'track'
          AND entity_id IN (
            SELECT ta.track_id FROM track_artists ta WHERE ta.artist_id = NEW.spotify_id AND ta.position = 0
          );
        INSERT INTO search_index(entity_id, entity_type, name, extra_text)
        SELECT t.spotify_id, 'track', t.name, NEW.name
        FROM tracks t
        JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.artist_id = NEW.spotify_id AND ta.position = 0
        WHERE t.spotify_id NOT LIKE 'import:%';
      END`);
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS fts_albums_ai AFTER INSERT ON albums
      WHEN NEW.spotify_id NOT LIKE 'import:%' BEGIN
        DELETE FROM search_index WHERE entity_id = NEW.spotify_id AND entity_type = 'album';
        INSERT INTO search_index(entity_id, entity_type, name, extra_text)
        VALUES (NEW.spotify_id, 'album', NEW.name, '');
      END`);
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS fts_albums_au AFTER UPDATE OF name ON albums
      WHEN NEW.spotify_id NOT LIKE 'import:%' AND OLD.name IS NOT NEW.name BEGIN
        DELETE FROM search_index WHERE entity_id = NEW.spotify_id AND entity_type = 'album';
        INSERT INTO search_index(entity_id, entity_type, name, extra_text)
        VALUES (NEW.spotify_id, 'album', NEW.name, '');
      END`);
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS fts_tracks_ai AFTER INSERT ON tracks
      WHEN NEW.spotify_id NOT LIKE 'import:%' BEGIN
        DELETE FROM search_index WHERE entity_id = NEW.spotify_id AND entity_type = 'track';
        INSERT INTO search_index(entity_id, entity_type, name, extra_text)
        VALUES (
          NEW.spotify_id,
          'track',
          NEW.name,
          COALESCE((
            SELECT a.name
            FROM track_artists ta
            JOIN artists a ON a.spotify_id = ta.artist_id
            WHERE ta.track_id = NEW.spotify_id AND ta.position = 0
            LIMIT 1
          ), '')
        );
      END`);
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS fts_tracks_au AFTER UPDATE OF name ON tracks
      WHEN NEW.spotify_id NOT LIKE 'import:%' AND OLD.name IS NOT NEW.name BEGIN
        DELETE FROM search_index WHERE entity_id = NEW.spotify_id AND entity_type = 'track';
        INSERT INTO search_index(entity_id, entity_type, name, extra_text)
        VALUES (
          NEW.spotify_id,
          'track',
          NEW.name,
          COALESCE((
            SELECT a.name
            FROM track_artists ta
            JOIN artists a ON a.spotify_id = ta.artist_id
            WHERE ta.track_id = NEW.spotify_id AND ta.position = 0
            LIMIT 1
          ), '')
        );
      END`);
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS fts_track_artists_ai AFTER INSERT ON track_artists
      WHEN NEW.position = 0 BEGIN
        DELETE FROM search_index WHERE entity_id = NEW.track_id AND entity_type = 'track';
        INSERT INTO search_index(entity_id, entity_type, name, extra_text)
        SELECT t.spotify_id, 'track', t.name, COALESCE(a.name, '')
        FROM tracks t
        LEFT JOIN artists a ON a.spotify_id = NEW.artist_id
        WHERE t.spotify_id = NEW.track_id AND t.spotify_id NOT LIKE 'import:%';
      END`);
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS fts_track_artists_au AFTER UPDATE OF artist_id, position ON track_artists
      WHEN OLD.artist_id IS NOT NEW.artist_id OR OLD.position IS NOT NEW.position
        OR OLD.track_id IS NOT NEW.track_id BEGIN
        DELETE FROM search_index WHERE entity_id IN (OLD.track_id, NEW.track_id) AND entity_type = 'track';
        INSERT INTO search_index(entity_id, entity_type, name, extra_text)
        SELECT t.spotify_id, 'track', t.name, COALESCE(a.name, '')
        FROM tracks t
        LEFT JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.position = 0
        LEFT JOIN artists a ON a.spotify_id = ta.artist_id
        WHERE t.spotify_id IN (OLD.track_id, NEW.track_id) AND t.spotify_id NOT LIKE 'import:%';
      END`);
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS fts_track_artists_ad AFTER DELETE ON track_artists
      WHEN OLD.position = 0 BEGIN
        DELETE FROM search_index WHERE entity_id = OLD.track_id AND entity_type = 'track';
        INSERT INTO search_index(entity_id, entity_type, name, extra_text)
        SELECT t.spotify_id, 'track', t.name, COALESCE(a.name, '')
        FROM tracks t
        LEFT JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.position = 0
        LEFT JOIN artists a ON a.spotify_id = ta.artist_id
        WHERE t.spotify_id = OLD.track_id AND t.spotify_id NOT LIKE 'import:%';
      END`);

  } catch (err) {
    try { sqlite.exec('ROLLBACK'); } catch {}
    log.error('error creando índice FTS5:', err);
  }

  // tabla canónica de sesiones de la plataforma (@platform/auth). ddl ad-hoc en vez
  // de migración drizzle: el journal de sis no está saneado (migrate corre en modo warn).
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS auth_session (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      user_agent TEXT
    )`);
  } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_session_expires ON auth_session(expires_at)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_session_user ON auth_session(user_id)'); } catch {}

  // el changelog ya no existe en la app. limpieza de las tablas que sembraban las
  // versiones anteriores (contenido derivado, nada que conservar); se mantiene el
  // drop para las bases de datos que aún las arrastren.
  try { sqlite.exec('DROP TABLE IF EXISTS changelog_entry'); } catch {}
  try { sqlite.exec('DROP TABLE IF EXISTS changelog_seen'); } catch {}

  // notificaciones push: tokens de dispositivo (FCM android/ios, PushSubscription web).
  // ddl ad-hoc (path garantizado en runtime); drizzle migrate corre en modo warn.
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS device_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      token TEXT NOT NULL UNIQUE,
      platform TEXT NOT NULL,
      user_agent TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_active_at TEXT
    )`);
  } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_device_tokens_user_active ON device_tokens(user_id, is_active)'); } catch {}

  // notificaciones push: dedup de envíos. entity_id/period usan '' NOT NULL (no NULL)
  // para que el UNIQUE deduplique (SQLite trata los NULL como distintos).
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS sent_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      notification_type TEXT NOT NULL,
      entity_id TEXT NOT NULL DEFAULT '',
      period TEXT NOT NULL DEFAULT '',
      rank INTEGER,
      sent_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, notification_type, entity_id, period)
    )`);
  } catch {}

  // notificaciones push: último periodo (chart) procesado por usuario y granularidad
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS notification_period_state (
      user_id INTEGER NOT NULL,
      granularity TEXT NOT NULL,
      last_period TEXT NOT NULL,
      PRIMARY KEY(user_id, granularity)
    )`);
  } catch {}

  // relaciones "soft" entre artistas (par simétrico normalizado a < b). el UNIQUE
  // sobre (user_id, artist_a, artist_b) es el que deduplica las dos direcciones.
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS artist_relations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      artist_a TEXT NOT NULL REFERENCES artists(spotify_id),
      artist_b TEXT NOT NULL REFERENCES artists(spotify_id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  } catch {}
  try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_artist_relations_pair ON artist_relations(user_id, artist_a, artist_b)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_artist_relations_b ON artist_relations(user_id, artist_b)'); } catch {}

  // last.fm: cuentas vinculadas (sso + sync de scrobbles). ddl ad-hoc como el
  // resto: drizzle migrate corre en modo warn.
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS lastfm_accounts (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      username TEXT NOT NULL UNIQUE,
      session_key TEXT,
      last_scrobble_uts INTEGER,
      backfill_done INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  } catch {}
  // en las cuentas que ya había, updated_at es el último avance del cursor: se siembra con
  // él una sola vez (en el siguiente boot el primer ALTER ya falla)
  try {
    sqlite.exec('ALTER TABLE lastfm_accounts ADD COLUMN last_sync_error TEXT');
    sqlite.exec('ALTER TABLE lastfm_accounts ADD COLUMN last_sync_at TEXT');
    sqlite.exec('UPDATE lastfm_accounts SET last_sync_at = updated_at');
  } catch {}

  // tokens de scrobbling (API compatible listenbrainz): un token por usuario,
  // regenerable; los clientes (pano scrobbler, web scrobbler, navidrome…) lo
  // mandan en Authorization: Token <x> hacia /1/submit-listens
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS listen_tokens (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      token TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_used_at TEXT
    )`);
  } catch {}

  // valoraciones de álbum (estrellas enteras + texto opcional). el CHECK duplica el
  // rango validado en la ruta como red de seguridad ante escrituras fuera de la api
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS album_ratings (
      user_id INTEGER NOT NULL REFERENCES users(id),
      album_id TEXT NOT NULL REFERENCES albums(spotify_id),
      rating INTEGER NOT NULL CHECK (rating BETWEEN ${ALBUM_RATING_MIN} AND ${ALBUM_RATING_MAX}),
      review TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, album_id)
    )`);
  } catch {}

  // conciertos asistidos: anotación por usuario sobre un artista, con setlist
  // opcional importado de setlist.fm. el UNIQUE impide reimportar el mismo bolo
  // (un usuario no ve dos veces al mismo artista el mismo día)
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS concerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      artist_id TEXT NOT NULL REFERENCES artists(spotify_id),
      concert_date TEXT NOT NULL,
      venue TEXT,
      city TEXT,
      country TEXT,
      tour TEXT,
      notes TEXT,
      setlistfm_id TEXT,
      setlistfm_url TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (user_id, artist_id, concert_date)
    )`);
  } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_concerts_user_date ON concerts(user_id, concert_date)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_concerts_user_artist ON concerts(user_id, artist_id)'); } catch {}

  // canciones del setlist. track_id es la resolución contra la librería del
  // usuario: NULL = no la tiene. la FK va sin cascada a propósito — un track
  // puede desaparecer en un merge/dedup y eso no debe borrar la canción del
  // setlist, que es un hecho del bolo, no una referencia al catálogo.
  // el ON DELETE CASCADE de concert_id sí es real: la plataforma abre la
  // conexión con foreign_keys = ON.
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS concert_songs (
      concert_id INTEGER NOT NULL REFERENCES concerts(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      name TEXT NOT NULL,
      track_id TEXT,
      info TEXT,
      is_encore INTEGER NOT NULL DEFAULT 0,
      cover_artist TEXT,
      PRIMARY KEY (concert_id, position)
    )`);
  } catch {}

  // eventos de varios actos. Cada acto sigue siendo un concierto completo (su
  // setlist, su artista, su "visto en directo"); lo que se añade es el vínculo:
  // headliner_id = el bolo al que este acto abrió (mismo día) y festival_id = el
  // festival del que forma parte. Los dos con SET NULL: borrar la cabecera o el
  // festival deja a los demás actos como bolos sueltos, nunca los borra
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS festivals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  } catch {}
  try { sqlite.exec('ALTER TABLE concerts ADD COLUMN headliner_id INTEGER REFERENCES concerts(id) ON DELETE SET NULL'); } catch {}
  try { sqlite.exec('ALTER TABLE concerts ADD COLUMN festival_id INTEGER REFERENCES festivals(id) ON DELETE SET NULL'); } catch {}
  // claves hijas de las dos FK: sin índice, cada borrado recorre la tabla entera
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_concerts_headliner ON concerts(headliner_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_concerts_festival ON concerts(festival_id)'); } catch {}

  // pertenencia por TEMA: el único índice de spotify_playlist_tracks es
  // (playlist_id, track_id), que no sirve para preguntar "¿en qué playlists está
  // este tema?" — sin éste, cada badge de una lista escanea la tabla entera
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_spt_track ON spotify_playlist_tracks(track_id)'); } catch {}

  // espejo de los liked songs de spotify (ver schema.ts): track_id sin FK, que
  // la biblioteca guardada incluye temas que nunca hemos ingestado. liked_sync_state
  // guarda el `total` que reportó spotify en el último sync completo, que es lo que
  // permite descartar un ciclo entero con una sola petición
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS liked_tracks (
      user_id INTEGER NOT NULL REFERENCES users(id),
      track_id TEXT NOT NULL,
      added_at TEXT,
      PRIMARY KEY (user_id, track_id)
    )`);
  } catch {}
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS liked_sync_state (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      total INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  } catch {}
  // evidencia para cruzar cada like con el catálogo al leer (gemelos isrc: el single
  // guardado en spotify y el corte del álbum que enseña la lista). El total a -1 sólo
  // la primera vez: fuerza un resync completo que la rellena sin dejar de servir el espejo
  try {
    sqlite.exec('ALTER TABLE liked_tracks ADD COLUMN isrc TEXT');
    sqlite.exec('ALTER TABLE liked_tracks ADD COLUMN duration_ms INTEGER');
    sqlite.exec('UPDATE liked_sync_state SET total = -1');
  } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_liked_tracks_isrc ON liked_tracks(user_id, isrc)'); } catch {}

  // id.mier.info: cuentas vinculadas (sso propio, oidc)
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS mierid_accounts (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      sub TEXT NOT NULL UNIQUE,
      username TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  } catch {}

  // álbumes lógicos (colecciones): la colección ES un álbum —su fila vive en
  // `albums` con el id `collection:<id>`, de donde salen nombre, portada, color y
  // valoración— y esta tabla sólo guarda de quién es y de qué artista. Ver schema.ts.
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS album_collections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      artist_id TEXT NOT NULL REFERENCES artists(spotify_id),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  } catch {}
  // la tabla nació con nombre/portada/color propios y esos metadatos se mudaron a la
  // fila de `albums` para que la colección herede la vista de álbum entera. Se migra
  // en vez de recrearse a secas: puede haber colecciones ya creadas
  try {
    const cols = sqlite.prepare('PRAGMA table_info(album_collections)').all() as { name: string }[];
    if (cols.some(c => c.name === 'name')) {
      sqlite.exec(`INSERT OR IGNORE INTO albums (spotify_id, name, image_url, color, album_type, updated_at)
        SELECT 'collection:' || id, name, image_url, color, 'collection', datetime('now') FROM album_collections`);
      sqlite.exec(`CREATE TABLE album_collections_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        artist_id TEXT NOT NULL REFERENCES artists(spotify_id),
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      sqlite.exec('INSERT INTO album_collections_new SELECT id, user_id, artist_id, notes, created_at, updated_at FROM album_collections');
      sqlite.exec('DROP TABLE album_collections');
      sqlite.exec('ALTER TABLE album_collections_new RENAME TO album_collections');
    }
  } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_album_collections_user ON album_collections(user_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_album_collections_user_artist ON album_collections(user_id, artist_id)'); } catch {}
  // la tabla de miembros nació el mismo día con las columnas entity_type/entity_id y
  // se renombraron a member_* en cuanto se vio que volvían ambiguo el GROUP BY de las
  // queries de ranking. CREATE TABLE IF NOT EXISTS no arregla una tabla ya creada con
  // la forma vieja, así que se tira: sólo puede existir en un dev que arrancó a medio
  // camino, y nunca llegó a tener filas con significado
  try {
    const cols = sqlite.prepare('PRAGMA table_info(album_collection_members)').all() as { name: string }[];
    if (cols.some(c => c.name === 'entity_id')) sqlite.exec('DROP TABLE album_collection_members');
  } catch {}
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS album_collection_members (
      collection_id INTEGER NOT NULL REFERENCES album_collections(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      member_type TEXT NOT NULL,
      member_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (collection_id, member_type, member_id)
    )`);
  } catch {}
  try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_acm_unique_member ON album_collection_members(user_id, member_type, member_id)'); } catch {}

  // créditos corregidos por el usuario: la lista de artistas de un tema o un álbum que
  // sustituye a la del catálogo sólo para él. Ver shared/credits.ts y trackArtistsFor
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS credit_overrides (
      user_id INTEGER NOT NULL REFERENCES users(id),
      subject_type TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      artist_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, subject_type, subject_id, artist_id)
    )`);
  } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_credit_overrides_artist ON credit_overrides(user_id, subject_type, artist_id)'); } catch {}

  // singles ya plegados en su álbum por el barrido automático (services/single-fold.ts):
  // la fila impide volver a plegar uno cuyo merge el usuario deshizo
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS single_folds (
      user_id INTEGER NOT NULL REFERENCES users(id),
      single_id TEXT NOT NULL,
      album_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, single_id)
    )`);
  } catch {}

  // álbumes anunciados que aún no han salido (services/upcoming-albums.ts). Catálogo, no
  // del usuario: los encuentra un enlace, el contexto de un play o una preventa de iTunes,
  // y la misma fila junta las dos fuentes por (artista, nombre). `tracks` es json de
  // UpcomingTrack: con `trackId` lo que dio spotify, sólo nombre + duración lo de iTunes
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS upcoming_albums (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id TEXT NOT NULL,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      release_date TEXT NOT NULL,
      spotify_album_id TEXT,
      itunes_collection_id TEXT,
      image_url TEXT,
      tracks TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL DEFAULT 'upcoming',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (artist_id, name_key)
    )`);
  } catch {}

  // la colección que el barrido creó para cada usuario y álbum que viene. La fila es la
  // memoria: si el usuario borra la colección (collection_id apunta a nada) o el álbum ya
  // salió y se disolvió (NULL), no se vuelve a crear
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS upcoming_folds (
      user_id INTEGER NOT NULL REFERENCES users(id),
      upcoming_id INTEGER NOT NULL,
      collection_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, upcoming_id)
    )`);
  } catch {}

  // entidades ocultas por el usuario: no salen en ningún ranking (tops, charts, records,
  // reports, widgets) pero sus plays siguen contando para todo lo demás. Se guardan por
  // su id canónico de merge, igual que los miembros de colección. hidden_* y no entity_*
  // por el GROUP BY entity_id ambiguo (ver album_collection_members). Sin FK en el id:
  // reassignTrackRefs/reassignAlbumRefs lo re-apuntan
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS hidden_entities (
      user_id INTEGER NOT NULL REFERENCES users(id),
      hidden_type TEXT NOT NULL,
      hidden_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, hidden_type, hidden_id)
    )`);
  } catch {}

  // rotación del barrido de iTunes: cuándo se preguntó por última vez por cada artista
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS upcoming_artist_checks (
      artist_id TEXT PRIMARY KEY,
      checked_at TEXT NOT NULL
    )`);
  } catch {}

  // listas del generador Favourites (shared/favourites.ts): una fila por puesto, y la
  // lista es (usuario, tipo, lectura, periodo). Sin tabla padre a propósito: con user_id
  // en cada fila el borrado de cuenta la descubre sola, y una lista vacía no existe. Sin
  // FK en item_id, como colecciones y créditos: los merges físicos la repuntan
  // (reassignTrackRefs, reassignAlbumRefs y el resolver de artistas import:)
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS favourite_items (
      user_id INTEGER NOT NULL REFERENCES users(id),
      item_type TEXT NOT NULL,
      basis TEXT NOT NULL,
      span TEXT NOT NULL,
      position INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, item_type, basis, span, position)
    )`);
  } catch {}
  // un ítem, un puesto por lista: es lo que hace seguro el OR IGNORE de los repuntes
  try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_favourite_items_item ON favourite_items(user_id, item_type, basis, span, item_id)'); } catch {}

  // temas movidos por el usuario a otro álbum (ver shared/track-moves.ts). Por el id
  // canónico de merge del tema, como colecciones y ocultos; sin FK en los ids, que los
  // barridos físicos re-apuntan (reassignTrackRefs, reassignAlbumRefs). La numeración es
  // la del tema DENTRO de su nuevo álbum: NULL = al final del tracklist
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS track_album_overrides (
      user_id INTEGER NOT NULL REFERENCES users(id),
      track_id TEXT NOT NULL,
      album_id TEXT NOT NULL,
      disc_number INTEGER,
      track_number INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, track_id)
    )`);
  } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_track_album_overrides_album ON track_album_overrides(user_id, album_id)'); } catch {}

  // el último horneado de records de cada usuario (services/records-cache.ts), para que
  // un deploy no deje la cache fría: cada arranque obligaba a esperar ~35s al primer
  // accolade. `stale` = invalidado (o de otra versión del código): se sirve igual
  // mientras se rehornea
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS records_cache (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      cache_key TEXT NOT NULL,
      data_ts TEXT,
      version TEXT NOT NULL,
      stale INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL,
      baked_at TEXT NOT NULL
    )`);
  } catch {}

  applyCatalogVersionTriggers(sqlite);
}

// versión del catálogo resuelto de cada usuario (db/queries/catalog-view.ts): la sube
// cualquier escritura en lo que decide a qué álbum cuenta un play, venga de una ruta o
// de un barrido, sin que ningún llamador tenga que acordarse. user_id 0 = el catálogo
// compartido (tracks.album_id). random() y no +1: un valor deshecho por un ROLLBACK no
// puede volver a aparecer con otros datos. /4096 lo deja dentro de los enteros exactos
// de js, que es como lo compara catalog-view
// (el WHERE es además lo que el parser exige a un upsert sobre INSERT … SELECT)
const CATALOG_BUMP = (row: 'NEW' | 'OLD', cond: (row: string) => string) =>
  `INSERT INTO catalog_versions (user_id, version) SELECT ${row}.user_id, random() / 4096
    WHERE ${row}.user_id IS NOT NULL AND ${cond(row)}
    ON CONFLICT (user_id) DO UPDATE SET version = excluded.version;`;

// tablas por usuario que entran en el catálogo resuelto y la condición que las acota
// (los merges de artista no tocan el eje álbum)
const CATALOG_USER_TABLES: { table: string; cond: (row: string) => string }[] = [
  { table: 'merge_rules', cond: row => `${row}.entity_type != 'artist'` },
  { table: 'album_collection_members', cond: () => '1' },
  { table: 'track_album_overrides', cond: () => '1' },
];

function applyCatalogVersionTriggers(sqlite: Database.Database): void {
  try {
    sqlite.exec('CREATE TABLE IF NOT EXISTS catalog_versions (user_id INTEGER PRIMARY KEY, version INTEGER NOT NULL)');
    for (const { table, cond } of CATALOG_USER_TABLES) {
      sqlite.exec(`CREATE TRIGGER IF NOT EXISTS cv_${table}_ai AFTER INSERT ON ${table}
        BEGIN ${CATALOG_BUMP('NEW', cond)} END`);
      sqlite.exec(`CREATE TRIGGER IF NOT EXISTS cv_${table}_ad AFTER DELETE ON ${table}
        BEGIN ${CATALOG_BUMP('OLD', cond)} END`);
      // un UPDATE puede cambiar de usuario o de tipo: se avisa a los dos lados
      sqlite.exec(`CREATE TRIGGER IF NOT EXISTS cv_${table}_au AFTER UPDATE ON ${table}
        BEGIN ${CATALOG_BUMP('OLD', cond)} ${CATALOG_BUMP('NEW', cond)} END`);
    }
    // el catálogo compartido sólo cambia de álbum en los barridos físicos (dedup,
    // resolución de imports): los upserts de cada play no tocan album_id
    const bumpCatalog = `INSERT INTO catalog_versions (user_id, version) VALUES (0, random() / 4096)
      ON CONFLICT (user_id) DO UPDATE SET version = excluded.version;`;
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS cv_tracks_au AFTER UPDATE OF album_id ON tracks
      WHEN OLD.album_id IS NOT NEW.album_id BEGIN ${bumpCatalog} END`);
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS cv_tracks_ad AFTER DELETE ON tracks BEGIN ${bumpCatalog} END`);
  } catch (err) {
    log.warn('triggers de catalog_versions no creados:', err);
  }
}
