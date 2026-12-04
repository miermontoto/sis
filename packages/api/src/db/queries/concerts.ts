import { sql } from 'drizzle-orm';
import type { Db } from './helpers.js';
import { trackArtistsFor, trackArtistsWhere } from './helpers.js';

// Conciertos asistidos: lectura sobre el grupo de merge del artista (igual que
// las valoraciones de álbum) y resolución read-only del setlist contra la
// librería. Aquí no se acuña nada: el matching es evidencia, no identidad.

export interface ConcertRow {
  id: number;
  artist_id: string;
  artist_name: string;
  artist_image_url: string | null;
  concert_date: string;
  venue: string | null;
  city: string | null;
  country: string | null;
  tour: string | null;
  notes: string | null;
  setlistfm_id: string | null;
  setlistfm_url: string | null;
  headliner_id: number | null;
  festival_id: number | null;
}

/** Fila ligera de un acto, para armar carteles sin hidratar setlists. */
export interface ConcertActRow {
  id: number;
  artist_id: string;
  artist_name: string;
  artist_image_url: string | null;
  concert_date: string;
  headliner_id: number | null;
  festival_id: number | null;
  setlistfm_id: string | null;
  songs_total: number;
}

export interface ConcertSongRow {
  concert_id: number;
  position: number;
  name: string;
  track_id: string | null;
  info: string | null;
  is_encore: number;
  cover_artist: string | null;
}

const idList = (ids: string[]) => sql.join(ids.map(id => sql`${id}`), sql`, `);

/** Evento al que pertenece un acto: su festival, o el bolo que encabeza o al que
 *  abrió. Es la unidad que cuenta como "un concierto" (decisión de Juan,
 *  2026-12-04: Jamiroquai con Cerrone de telonero es uno, un festival es uno);
 *  los artistas vistos siguen contando cada acto. */
export function concertEventKey(alias = '') {
  const col = (c: string) => sql.raw(alias ? `${alias}.${c}` : c);
  return sql`COALESCE('f' || ${col('festival_id')}, 'c' || COALESCE(${col('headliner_id')}, ${col('id')}))`;
}

const CONCERT_COLUMNS = sql.raw(`c.id, c.artist_id, a.name as artist_name, a.image_url as artist_image_url,
           c.concert_date, c.venue, c.city, c.country, c.tour, c.notes,
           c.setlistfm_id, c.setlistfm_url, c.headliner_id, c.festival_id`);

/** Conciertos del usuario, opcionalmente acotados a un grupo de artistas
 *  (el grupo de merge ya resuelto por el call site). Más recientes primero. */
export function getConcerts(db: Db, userId: number, artistIds?: string[] | null): ConcertRow[] {
  const artistFilter = artistIds && artistIds.length > 0
    ? sql`AND c.artist_id IN (${idList(artistIds)})`
    : sql``;

  return db.all(sql`
    SELECT ${CONCERT_COLUMNS}
    FROM concerts c
    JOIN artists a ON a.spotify_id = c.artist_id
    WHERE c.user_id = ${userId} ${artistFilter}
    ORDER BY c.concert_date DESC, c.id DESC
  `) as ConcertRow[];
}

/** Setlists de un lote de conciertos, en orden de interpretación. */
export function getConcertSongs(db: Db, concertIds: number[]): ConcertSongRow[] {
  if (concertIds.length === 0) return [];
  const ids = sql.join(concertIds.map(id => sql`${id}`), sql`, `);
  return db.all(sql`
    SELECT concert_id, position, name, track_id, info, is_encore, cover_artist
    FROM concert_songs
    WHERE concert_id IN (${ids})
    ORDER BY concert_id, position
  `) as ConcertSongRow[];
}

/** Escuchas de cada canción resuelta ANTERIORES a la fecha del bolo: es lo que
 *  distingue "ya te la sabías" de "la descubriste allí".
 *
 *  El CTE expande cada canción a su grupo de merge de track ANTES de tocar el
 *  historial, para que el filtro acabe siendo `lh.track_id = <id>` y ataque
 *  idx_lh_user_track. La forma directa —COALESCE(mr.target_id, lh.track_id) =
 *  cs.track_id— no es sargable y degenera en un scan completo del historial por
 *  fila. El CROSS JOIN fija ese orden (song_ids → historial), que es justo el
 *  que interesa. Una sola query para todo el lote. */
export function getConcertSongPlays(db: Db, userId: number, concertIds: number[]): { concert_id: number; position: number; plays: number }[] {
  if (concertIds.length === 0) return [];
  const ids = sql.join(concertIds.map(id => sql`${id}`), sql`, `);
  return db.all(sql`
    WITH song_ids AS (
      SELECT cs.concert_id, cs.position, cs.track_id AS play_id, c.concert_date
      FROM concert_songs cs
      JOIN concerts c ON c.id = cs.concert_id
      WHERE cs.concert_id IN (${ids}) AND cs.track_id IS NOT NULL
      UNION ALL
      SELECT cs.concert_id, cs.position, mr.source_id AS play_id, c.concert_date
      FROM concert_songs cs
      JOIN concerts c ON c.id = cs.concert_id
      JOIN merge_rules mr ON mr.entity_type = 'track' AND mr.user_id = ${userId} AND mr.target_id = cs.track_id
      WHERE cs.concert_id IN (${ids}) AND cs.track_id IS NOT NULL
    )
    SELECT si.concert_id, si.position, count(*) as plays
    FROM song_ids si
    CROSS JOIN listening_history lh
      ON lh.user_id = ${userId}
     AND lh.track_id = si.play_id
     AND lh.played_at < si.concert_date || 'T00:00:00.000Z'
    GROUP BY si.concert_id, si.position
  `) as { concert_id: number; position: number; plays: number }[];
}

/** Totales del registro completo para la página global. El total y los años
 *  cuentan eventos (ver concertEventKey), fechados por su primer día; artistas,
 *  recintos y países salen de los actos. */
export function getConcertStats(db: Db, userId: number) {
  const totals = db.all(sql`
    SELECT
      (SELECT count(DISTINCT ${concertEventKey()}) FROM concerts WHERE user_id = ${userId}) as total,
      count(DISTINCT artist_id) as artists,
      count(DISTINCT venue) as venues,
      count(DISTINCT city) as cities,
      count(DISTINCT country) as countries,
      min(concert_date) as first_date,
      max(concert_date) as last_date
    FROM concerts WHERE user_id = ${userId}
  `)[0] as { total: number; artists: number; venues: number; cities: number; countries: number; first_date: string | null; last_date: string | null };

  const byYear = db.all(sql`
    WITH ev AS (
      SELECT ${concertEventKey()} as k, min(concert_date) as d
      FROM concerts WHERE user_id = ${userId}
      GROUP BY 1
    )
    SELECT substr(d, 1, 4) as year, count(*) as count
    FROM ev GROUP BY year ORDER BY year
  `) as { year: string; count: number }[];

  const topArtists = db.all(sql`
    SELECT c.artist_id, a.name, a.image_url, count(*) as count
    FROM concerts c
    JOIN artists a ON a.spotify_id = c.artist_id
    WHERE c.user_id = ${userId}
    GROUP BY c.artist_id
    ORDER BY count DESC, a.name COLLATE NOCASE ASC
  `) as { artist_id: string; name: string; image_url: string | null; count: number }[];

  return { totals, byYear, topArtists };
}

/** Todos los actos del usuario en ligero, con sus vínculos de evento: con ellos
 *  se arman los carteles y se resuelven los del día que pide el modal. Es una
 *  tabla de decenas de filas por usuario, así que leerla entera sale más simple
 *  (y no más caro) que perseguir los vínculos de un lote. */
export function getConcertActs(db: Db, userId: number): ConcertActRow[] {
  return db.all(sql`
    SELECT c.id, c.artist_id, a.name as artist_name, a.image_url as artist_image_url,
           c.concert_date, c.headliner_id, c.festival_id, c.setlistfm_id,
           (SELECT count(*) FROM concert_songs cs WHERE cs.concert_id = c.id) as songs_total
    FROM concerts c
    JOIN artists a ON a.spotify_id = c.artist_id
    WHERE c.user_id = ${userId}
    ORDER BY c.concert_date, c.id
  `) as ConcertActRow[];
}

export function getFestivals(db: Db, userId: number): { id: number; name: string }[] {
  return db.all(sql`SELECT id, name FROM festivals WHERE user_id = ${userId}`) as { id: number; name: string }[];
}

export interface FestivalSummaryRow {
  id: number;
  name: string;
  first_date: string;
  last_date: string;
  acts: number;
}

/** Festivales con sus fechas y cuántos actos llevan, del más reciente al más
 *  antiguo: el selector del alta de un acto. */
export function getFestivalSummaries(db: Db, userId: number): FestivalSummaryRow[] {
  return db.all(sql`
    SELECT f.id, f.name, MIN(c.concert_date) AS first_date, MAX(c.concert_date) AS last_date, COUNT(*) AS acts
    FROM festivals f
    JOIN concerts c ON c.festival_id = f.id AND c.user_id = f.user_id
    WHERE f.user_id = ${userId}
    GROUP BY f.id
    ORDER BY first_date DESC, f.id DESC
  `) as FestivalSummaryRow[];
}

/** Artistas del catálogo por nombre exacto (sin distinguir mayúsculas), para
 *  casar los actos de un cartel de setlist.fm. Por cada nombre, primero los ids
 *  reales y luego el que más temas tiene: un homónimo sintético sin historial no
 *  debe ganarle al artista que el usuario escucha. */
export function getArtistsByNames(db: Db, names: string[]): { spotify_id: string; name: string; image_url: string | null }[] {
  if (names.length === 0) return [];
  const lowered = sql.join(names.map(n => sql`${n.toLowerCase()}`), sql`, `);
  return db.all(sql`
    SELECT a.spotify_id, a.name, a.image_url
    FROM artists a
    WHERE LOWER(a.name) IN (${lowered})
    ORDER BY CASE WHEN a.spotify_id LIKE 'local:%' OR a.spotify_id LIKE 'import:%' THEN 1 ELSE 0 END,
             (SELECT count(*) FROM track_artists ta WHERE ta.artist_id = a.spotify_id) DESC
  `) as { spotify_id: string; name: string; image_url: string | null }[];
}

/** Catálogo (nombre → spotify_id) de los tracks acreditados a un grupo de
 *  artistas. Lo consume el matching del setlist en memoria: una query por
 *  import en vez de una por canción. El orden deja los ids reales por delante
 *  de los sintéticos (import:/local:), misma preferencia que el ladder de
 *  identidad de history-import. Con los créditos del usuario: el resultado es suyo y
 *  tiene que casar con lo que enseña la página del artista. */
export function getArtistTrackCatalog(db: Db, artistIds: string[], userId: number): { spotify_id: string; name: string }[] {
  if (artistIds.length === 0) return [];
  return db.all(sql`
    SELECT t.spotify_id, t.name
    FROM tracks t
    JOIN ${trackArtistsFor(userId)} ta ON ta.track_id = t.spotify_id
    WHERE ta.artist_id IN (${idList(artistIds)})
    ORDER BY CASE
      WHEN t.spotify_id LIKE 'local:%' THEN 2
      WHEN t.spotify_id LIKE 'import:%' THEN 1
      ELSE 0
    END
  `) as { spotify_id: string; name: string }[];
}

/** Tracks de la librería cuyo artista principal es alguno de los nombres dados.
 *  Sirve para resolver las versiones (covers) del setlist, que por definición no
 *  están acreditadas al artista del bolo. */
export function getTracksByArtistNames(db: Db, artistNames: string[], userId: number): { spotify_id: string; name: string; artist_name: string }[] {
  if (artistNames.length === 0) return [];
  const names = sql.join(artistNames.map(n => sql`${n.toLowerCase()}`), sql`, `);
  return db.all(sql`
    SELECT t.spotify_id, t.name, a.name as artist_name
    FROM tracks t
    JOIN ${trackArtistsWhere(userId, col => sql`${col('position')} = 0 AND ${col('artist_id')} IN (SELECT spotify_id FROM artists WHERE LOWER(name) IN (${names}))`)} ta ON ta.track_id = t.spotify_id
    JOIN artists a ON a.spotify_id = ta.artist_id
    ORDER BY CASE
      WHEN t.spotify_id LIKE 'local:%' THEN 2
      WHEN t.spotify_id LIKE 'import:%' THEN 1
      ELSE 0
    END
  `) as { spotify_id: string; name: string; artist_name: string }[];
}

/** Ids de setlist.fm ya registrados por el usuario, para marcar en la búsqueda
 *  los bolos que ya tiene. */
export function getImportedSetlistIds(db: Db, userId: number, artistIds: string[]): string[] {
  if (artistIds.length === 0) return [];
  const rows = db.all(sql`
    SELECT setlistfm_id FROM concerts
    WHERE user_id = ${userId} AND setlistfm_id IS NOT NULL
      AND artist_id IN (${idList(artistIds)})
  `) as { setlistfm_id: string }[];
  return rows.map(r => r.setlistfm_id);
}

/** Conciertos asistidos en cuyo setlist figura alguno de estos tracks (el grupo
 *  de merge del tema visitado). Es la otra dirección del matching del setlist:
 *  desde el track, "¿lo llegué a escuchar en directo?".
 *
 *  DISTINCT porque un bolo puede tener el mismo tema dos veces (bis, medley) y
 *  aquí interesa el concierto, no cada interpretación. */
export function getTrackLiveConcerts(db: Db, userId: number, trackIds: string[]): (ConcertRow & { concert_date: string })[] {
  if (trackIds.length === 0) return [];
  return db.all(sql`
    SELECT DISTINCT ${CONCERT_COLUMNS}
    FROM concert_songs cs
    JOIN concerts c ON c.id = cs.concert_id
    JOIN artists a ON a.spotify_id = c.artist_id
    WHERE c.user_id = ${userId} AND cs.track_id IN (${idList(trackIds)})
    ORDER BY c.concert_date DESC
  `) as (ConcertRow & { concert_date: string })[];
}

/** Conteos de conciertos para la tarjeta de identidad del perfil: eventos y
 *  artistas, como la página global. */
export function getConcertCounts(db: Db, userId: number): { concerts_attended: number; artists_seen_live: number } {
  return db.all(sql`
    SELECT count(DISTINCT ${concertEventKey()}) as concerts_attended, count(DISTINCT artist_id) as artists_seen_live
    FROM concerts WHERE user_id = ${userId}
  `)[0] as { concerts_attended: number; artists_seen_live: number };
}
