// Ensamblado de conciertos (fila + setlist + matching) y resolución read-only de
// las canciones de un setlist contra la librería del usuario.
//
// El matching es EVIDENCIA, no identidad: aquí nunca se acuña un track sintético.
// Un setlist demuestra que la banda tocó algo, no que el usuario lo haya
// escuchado; acuñar entidades desde aquí metería fantasmas en los rankings. Por
// eso track_id NULL es una respuesta de primera clase ("no está en tu librería"),
// y es justo la que hace legible el "ya te sabías 14 de 19".
import { sql } from 'drizzle-orm';
import { dbRead } from '../db/read-pool.js';
import { getDb } from '../db/connection.js';
import { artists } from '../db/schema.js';
import { getEntityMergeGroup } from '../db/queries/merge.js';
import { createLogger } from './logger.js';
import { spotifyFetch, SpotifyUnavailableError } from './spotify-client.js';
import { normalizeArtistName } from './ingestion/imports.js';
import { CONCERT_ACT_SPOTIFY_SEARCH_LIMIT, CONCERT_ACT_SPOTIFY_CONCURRENCY, CONCERT_ACT_SPOTIFY_CACHE_MS } from '../constants.js';
import { billingLead, eventLineup, CONCERT_TEXT_MAX_CHARS } from '@sis/shared';
import type { Concert, ConcertAct, ConcertActArtist, ConcertSong, SetlistfmShow } from '@sis/shared';
import type { ConcertRow, ConcertSongRow, ConcertActRow } from '../db/queries/index.js';
import type { SpotifySearchArtistResult } from '../types/spotify.js';

const log = createLogger('concerts');

/** Recorta y capa un campo de texto libre; '' se guarda como NULL para que la UI
 *  no tenga que distinguir vacío de ausente. */
export function concertText(value: unknown, max = CONCERT_TEXT_MAX_CHARS): string | null {
  return typeof value === 'string' ? value.trim().slice(0, max) || null : null;
}

const actLinks = (r: ConcertActRow) => ({ id: r.id, date: r.concert_date, headlinerId: r.headliner_id, festivalId: r.festival_id });

/** El cartel de un acto ya en la forma del DTO (ver eventLineup). */
export function actLineup(acts: ConcertActRow[], selfId: number): ConcertAct[] {
  const byId = new Map(acts.map(a => [a.id, a]));
  return eventLineup(acts.map(actLinks), selfId).map(({ id, role }) => {
    const a = byId.get(id)!;
    return {
      id,
      artistId: a.artist_id,
      artistName: a.artist_name,
      artistImageUrl: a.artist_image_url,
      date: a.concert_date,
      role,
      songsTotal: a.songs_total,
    };
  });
}

// misma normalización que el resto de emparejamientos por nombre del proyecto:
// minúsculas, sin diacríticos y con los espacios colapsados
const normalize = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();

// nombre base sin los calificativos de edición que Spotify cuelga del título
// ("- Live", "(Remastered 2011)", "- 2009 Mix"…). Sólo se usa como SEGUNDA
// pasada: un tema legítimamente titulado con guion ("Money - That's What I
// Want") se truncaría, y por eso nunca gana a una coincidencia exacta.
const baseName = (s: string) =>
  normalize(s).replace(/\s*[([][^)\]]*[)\]]\s*$/g, '').replace(/\s+-\s+.*$/, '').trim();

/** Índice nombre → id de un catálogo, con la primera aparición ganando (las
 *  queries ya devuelven los ids reales antes que los sintéticos). */
function buildIndex(rows: { spotify_id: string; name: string }[]): { exact: Map<string, string>; base: Map<string, string> } {
  const exact = new Map<string, string>();
  const base = new Map<string, string>();
  for (const row of rows) {
    const n = normalize(row.name);
    if (!exact.has(n)) exact.set(n, row.spotify_id);
    const b = baseName(row.name);
    if (b && !base.has(b)) base.set(b, row.spotify_id);
  }
  return { exact, base };
}

/** Resuelve las canciones de un setlist contra la librería. Dos consultas como
 *  mucho: el catálogo del artista (que cubre casi todo) y, sólo si el setlist
 *  trae versiones de otros, el catálogo de esos artistas — una cover no está
 *  acreditada al artista del bolo, así que jamás aparecería en la primera. */
export async function resolveSetlistSongs(
  artistIds: string[],
  songs: SetlistfmShow['songs'],
  userId: number,
): Promise<{ trackId: string | null }[]> {
  if (songs.length === 0) return [];

  const own = buildIndex(await dbRead('getArtistTrackCatalog', artistIds, userId));
  const resolved: (string | null)[] = songs.map(song => {
    const n = normalize(song.name);
    return own.exact.get(n) ?? own.base.get(baseName(song.name)) ?? null;
  });

  // segunda pasada sólo para las covers que siguen sin resolver
  const coverArtists = [...new Set(
    songs.filter((s, i) => resolved[i] === null && s.coverArtist).map(s => s.coverArtist!),
  )];
  if (coverArtists.length > 0) {
    const covers = buildIndex(await dbRead('getTracksByArtistNames', coverArtists, userId));
    songs.forEach((song, i) => {
      if (resolved[i] !== null || !song.coverArtist) return;
      resolved[i] = covers.exact.get(normalize(song.name)) ?? covers.base.get(baseName(song.name)) ?? null;
    });
  }

  const matched = resolved.filter(id => id !== null).length;
  log.debug(`setlist resuelto: ${matched}/${songs.length} canciones en la librería`);
  return resolved.map(trackId => ({ trackId }));
}

/** Compone los Concert completos (fila + setlist + escuchas previas) de un lote
 *  de conciertos ya leídos. Tres consultas para todo el lote, no por concierto. */
export async function hydrateConcerts(userId: number, rows: ConcertRow[]): Promise<Concert[]> {
  if (rows.length === 0) return [];
  const ids = rows.map(r => r.id);

  const [songRows, playRows, acts, festivals] = await Promise.all([
    dbRead('getConcertSongs', ids),
    dbRead('getConcertSongPlays', userId, ids),
    dbRead('getConcertActs', userId),
    dbRead('getFestivals', userId),
  ]);
  const festivalName = new Map(festivals.map(f => [f.id, f.name]));

  // metadatos de los tracks resueltos en un solo batch: la vista de detalle
  // pinta cada canción como una fila de lista normal (carátula + artistas)
  const resolvedIds = (songRows as ConcertSongRow[]).map(r => r.track_id).filter((id): id is string => id !== null);
  const tracks = resolvedIds.length > 0 ? await dbRead('enrichTracksBatch', resolvedIds, userId) : new Map();

  const playsByKey = new Map(playRows.map(p => [`${p.concert_id}:${p.position}`, p.plays]));
  const songsByConcert = new Map<number, ConcertSong[]>();
  for (const row of songRows as ConcertSongRow[]) {
    const song: ConcertSong = {
      position: row.position,
      name: row.name,
      trackId: row.track_id,
      info: row.info,
      isEncore: !!row.is_encore,
      coverArtist: row.cover_artist,
      // sin track resuelto no hay escuchas que contar: undefined (no 0) para que
      // la UI distinga "no la tienes" de "la tienes y no la habías puesto"
      ...(row.track_id ? { playsBefore: playsByKey.get(`${row.concert_id}:${row.position}`) ?? 0 } : {}),
      track: row.track_id ? tracks.get(row.track_id) ?? null : null,
    };
    songsByConcert.set(row.concert_id, [...(songsByConcert.get(row.concert_id) ?? []), song]);
  }

  return rows.map(row => {
    const songs = songsByConcert.get(row.id) ?? [];
    return {
      id: row.id,
      artistId: row.artist_id,
      artistName: row.artist_name,
      artistImageUrl: row.artist_image_url,
      date: row.concert_date,
      venue: row.venue,
      city: row.city,
      country: row.country,
      tour: row.tour,
      notes: row.notes,
      setlistfmId: row.setlistfm_id,
      setlistfmUrl: row.setlistfm_url,
      songs,
      songsMatched: songs.filter(s => s.trackId !== null).length,
      songsTotal: songs.length,
      headlinerId: row.headliner_id,
      festival: row.festival_id !== null ? { id: row.festival_id, name: festivalName.get(row.festival_id) ?? '' } : null,
      lineup: actLineup(acts, row.id),
    };
  });
}

/** Busca en spotify al artista de un acto por nombre exacto (normalizado) y lo
 *  da de alta en el catálogo si aún no está: id real, sin escuchas. Es lo que
 *  permite registrar a un telonero que nunca has escuchado (decisión de Juan,
 *  2026-12-04). Sin coincidencia exacta no se acepta el primero a secas: un
 *  homónimo equivocado sería un "visto en directo" falso. */
type SpotifyArtistHit = NonNullable<SpotifySearchArtistResult['artists']>['items'][number];

// nombre normalizado → artista de spotify con ese nombre exacto (null = ninguno).
// Es la respuesta del catálogo, igual para todos los usuarios
const spotifyActCache = new Map<string, { hit: SpotifyArtistHit | null; at: number }>();

/** El artista de spotify que se llama exactamente así, o null si no hay ninguno.
 *  `undefined` = spotify no respondió: ni se recuerda ni prueba que no exista. */
async function lookupSpotifyArtist(userId: number, name: string): Promise<SpotifyArtistHit | null | undefined> {
  const wanted = normalizeArtistName(name);
  const cached = spotifyActCache.get(wanted);
  if (cached && Date.now() - cached.at < CONCERT_ACT_SPOTIFY_CACHE_MS) return cached.hit;
  try {
    const data = await spotifyFetch<SpotifySearchArtistResult>('/search', {
      userId, strict: true, params: { q: name, type: 'artist', limit: String(CONCERT_ACT_SPOTIFY_SEARCH_LIMIT) },
    });
    const hit = data?.artists?.items?.find(a => normalizeArtistName(a.name) === wanted) ?? null;
    spotifyActCache.set(wanted, { hit, at: Date.now() });
    return hit;
  } catch (err) {
    if (err instanceof SpotifyUnavailableError) return undefined;
    throw err;
  }
}

function insertSpotifyArtist(hit: SpotifyArtistHit): string {
  const db = getDb();
  const image = hit.images[0]?.url ?? null;
  const inserted = db.insert(artists)
    .values({ spotifyId: hit.id, name: hit.name, imageUrl: image, genres: hit.genres, popularity: hit.popularity, updatedAt: new Date().toISOString() })
    .onConflictDoNothing()
    .run();
  if (inserted.changes > 0) {
    if (image) db.run(sql`INSERT OR IGNORE INTO artist_images (artist_id, image_url, source) VALUES (${hit.id}, ${image}, 'spotify')`);
    log.info(`artista de un acto añadido desde spotify: ${hit.name} (${hit.id})`);
  }
  return hit.id;
}

// un cartel compartido ("Vald, Vladimir Cauchemar & Todiefor") cae, si el nombre
// entero no aparece, a quien lo encabeza
const actNames = (name: string) => [name, billingLead(name)].filter((n): n is string => !!n);

/** Artista del catálogo para el nombre de un acto de setlist.fm: el de la
 *  biblioteca si casa, si no el de spotify, que lo da de alta. */
export async function resolveActArtist(userId: number, name: string): Promise<string | null> {
  for (const candidate of actNames(name)) {
    const [known] = await dbRead('getArtistsByNames', [candidate]);
    if (known) return known.spotify_id;
    const hit = await lookupSpotifyArtist(userId, candidate);
    if (hit) return insertSpotifyArtist(hit);
  }
  return null;
}

/** Comprueba en spotify, sin dar nada de alta, los actos que no están en la
 *  biblioteca. Por nombre: el artista exacto, `null` si spotify dice que no hay
 *  ninguno (el acto no se ofrece) y `undefined` si no respondió (se ofrece igual:
 *  al añadirlo se vuelve a preguntar). */
export async function spotifyActArtists(userId: number, names: string[]): Promise<Map<string, ConcertActArtist | null | undefined>> {
  const out = new Map<string, ConcertActArtist | null | undefined>();
  const one = async (name: string) => {
    let unanswered = false;
    for (const candidate of actNames(name)) {
      const hit = await lookupSpotifyArtist(userId, candidate);
      if (hit) return out.set(name, { id: hit.id, name: hit.name, imageUrl: hit.images[0]?.url ?? null, inLibrary: false });
      unanswered ||= hit === undefined;
    }
    out.set(name, unanswered ? undefined : null);
  };
  for (let i = 0; i < names.length; i += CONCERT_ACT_SPOTIFY_CONCURRENCY) {
    await Promise.all(names.slice(i, i + CONCERT_ACT_SPOTIFY_CONCURRENCY).map(one));
  }
  return out;
}

/** Da de alta un setlist de setlist.fm como concierto del usuario, con sus
 *  canciones resueltas contra la biblioteca y, si va en un evento, su vínculo.
 *  Lanza el error del UNIQUE (usuario, artista, fecha) tal cual: es la ruta
 *  quien lo traduce a 409. */
export async function insertSetlistConcert(
  userId: number,
  artistId: string,
  show: SetlistfmShow,
  link: { headlinerId?: number | null; festivalId?: number | null } = {},
): Promise<number> {
  const db = getDb();
  const group = getEntityMergeGroup(db, 'artist', artistId, userId);
  const resolved = await resolveSetlistSongs(group, show.songs, userId);
  return db.transaction(() => {
    const result = db.run(sql`
      INSERT INTO concerts (user_id, artist_id, concert_date, venue, city, country, tour, setlistfm_id, setlistfm_url, headliner_id, festival_id)
      VALUES (${userId}, ${artistId}, ${show.date}, ${concertText(show.venue)}, ${concertText(show.city)},
              ${concertText(show.country)}, ${concertText(show.tour)}, ${show.id}, ${show.url},
              ${link.headlinerId ?? null}, ${link.festivalId ?? null})
    `);
    const newId = Number(result.lastInsertRowid);
    show.songs.forEach((song, i) => {
      db.run(sql`
        INSERT INTO concert_songs (concert_id, position, name, track_id, info, is_encore, cover_artist)
        VALUES (${newId}, ${i}, ${song.name.slice(0, CONCERT_TEXT_MAX_CHARS)}, ${resolved[i].trackId},
                ${concertText(song.info)}, ${song.isEncore ? 1 : 0}, ${concertText(song.coverArtist)})
      `);
    });
    return newId;
  });
}
