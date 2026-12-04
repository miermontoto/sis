// Registro de conciertos asistidos. Anotación por usuario sobre un artista: la
// lectura resuelve el grupo de merge entero (un bolo dado de alta sobre un alias
// debe verse desde el artista canónico y al revés), la escritura aterriza en el
// id visitado — mismo contrato que las valoraciones de álbum.
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppVariables } from '../app.js';
import { getDb } from '../db/connection.js';
import { getEntityMergeGroup } from '../db/queries/merge.js';
import { dbRead } from '../db/read-pool.js';
import { hydrateConcerts, insertSetlistConcert, resolveActArtist, spotifyActArtists, actLineup, concertText as text } from '../services/concerts.js';
import { isSetlistfmConfigured, searchArtistShows, getShow, resolveAcceptedArtists, searchVenueShows, venueIdOf } from '../services/setlistfm-client.js';
import { createLogger } from '../services/logger.js';
import { invalidateRecordsCacheForUser } from '../services/records-cache.js';
import { refreshConcertCounts } from '../services/social.js';
import { billingLead, CONCERT_NOTES_MAX_CHARS } from '@sis/shared';
import type { ConcertActArtist, ConcertLineupAct, ConcertLineupResponse, ConcertStats, SetlistfmShow } from '@sis/shared';

const concerts = new Hono<{ Variables: AppVariables }>();
const log = createLogger('concerts');

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// El UNIQUE (user, artista, fecha) es la defensa contra registrar dos veces el
// mismo bolo, así que hay que distinguirlo de un fallo real. Drizzle envuelve el
// error de better-sqlite3 en uno propio ("Failed to run the query '...'"), de
// modo que el código SQLITE_CONSTRAINT_UNIQUE sólo aparece en la cadena de
// `cause`: mirar el mensaje de arriba devolvía siempre un 500.
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) return true;
    if (e instanceof Error && e.message.includes('UNIQUE constraint failed')) return true;
  }
  return false;
}

const DUPLICATE_ERROR = 'ya tienes un concierto de este artista en esa fecha';
const SAME_DAY_ERROR = 'un telonero toca el mismo día que el bolo que abre';
const FESTIVAL_SUPPORT_ERROR = 'en un festival no hay teloneros: todos los actos van al mismo nivel';

// fila propia con lo que necesitan las validaciones de evento
interface OwnedConcert {
  id: number;
  concert_date: string;
  venue: string | null;
  city: string | null;
  country: string | null;
  setlistfm_id: string | null;
  headliner_id: number | null;
  festival_id: number | null;
}

function ownedConcert(id: number, userId: number): OwnedConcert | undefined {
  return getDb().all(sql`
    SELECT id, concert_date, venue, city, country, setlistfm_id, headliner_id, festival_id
    FROM concerts WHERE id = ${id} AND user_id = ${userId}
  `)[0] as OwnedConcert | undefined;
}

// un concierto ya hidratado, con su cartel; null si no es del usuario
async function concertById(userId: number, id: number) {
  const rows = (await dbRead('getConcerts', userId, null)).filter(r => r.id === id);
  return (await hydrateConcerts(userId, rows))[0] ?? null;
}

// tras cada mutación del log: las cifras del perfil y los records de directo
// (mostConcerts / mostHeardLive) salen de él y no del historial, así que la
// cache los daría por vigentes hasta la siguiente escucha (su marca de agua es
// MAX(played_at))
async function concertsChanged(userId: number) {
  await refreshConcertCounts(userId);
  invalidateRecordsCacheForUser(userId);
}

// un festival sin actos no tiene nada que enseñar: se va con su último acto
function dropEmptyFestivals(userId: number) {
  getDb().run(sql`
    DELETE FROM festivals WHERE user_id = ${userId}
      AND id NOT IN (SELECT festival_id FROM concerts WHERE user_id = ${userId} AND festival_id IS NOT NULL)
  `);
}

// grupo de merge del artista + comprobación de que existe. Devuelve null si el
// artista no está en el catálogo (id inventado o borrado por un dedup)
function artistGroup(artistId: string, userId: number): string[] | null {
  const db = getDb();
  const exists = db.all(sql`SELECT spotify_id FROM artists WHERE spotify_id = ${artistId}`)[0];
  if (!exists) return null;
  return getEntityMergeGroup(db, 'artist', artistId, userId);
}

// --- lectura ---

// registro completo del usuario + totales (página global)
concerts.get('/', async (c) => {
  const userId = c.get('userId');
  const [rows, stats] = await Promise.all([
    dbRead('getConcerts', userId, null),
    dbRead('getConcertStats', userId),
  ]);

  const payload: ConcertStats = {
    total: stats.totals.total,
    artists: stats.totals.artists,
    venues: stats.totals.venues,
    cities: stats.totals.cities,
    countries: stats.totals.countries,
    firstDate: stats.totals.first_date,
    lastDate: stats.totals.last_date,
    byYear: stats.byYear,
    topArtists: stats.topArtists.map(a => ({ artistId: a.artist_id, name: a.name, imageUrl: a.image_url, count: a.count })),
  };

  return c.json({ concerts: await hydrateConcerts(userId, rows), stats: payload });
});

// un concierto concreto, para su vista de detalle. Va ANTES de las rutas con
// prefijo fijo ya declaradas arriba, pero DESPUÉS de '/' para que hono no case
// '/artist/x' ni '/setlistfm/x' contra este :id
concerts.get('/:id{[0-9]+}', async (c) => {
  const concert = await concertById(c.get('userId'), Number(c.req.param('id')));
  if (!concert) return c.json({ error: 'concert not found' }, 404);
  return c.json(concert);
});

// conciertos de un artista (grupo de merge resuelto): lo pide la página de
// artista tras cada mutación, sin reventar el detail entero
concerts.get('/artist/:artistId', async (c) => {
  const userId = c.get('userId');
  const group = artistGroup(c.req.param('artistId'), userId);
  if (!group) return c.json({ error: 'artist not found' }, 404);
  return c.json(await hydrateConcerts(userId, await dbRead('getConcerts', userId, group)));
});

// --- escritura ---

// alta manual. El UNIQUE (user, artista, fecha) es el que impide duplicar un
// bolo ya registrado, incluido el que se importó de setlist.fm
concerts.post('/', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body) return c.json({ error: 'invalid body' }, 400);

  const artistId = typeof body.artistId === 'string' ? body.artistId : '';
  const date = typeof body.date === 'string' ? body.date : '';
  if (!artistId) return c.json({ error: 'artistId required' }, 400);
  if (!ISO_DATE.test(date)) return c.json({ error: 'date must be YYYY-MM-DD' }, 400);
  if (!artistGroup(artistId, userId)) return c.json({ error: 'artist not found' }, 404);

  const db = getDb();
  try {
    const result = db.run(sql`
      INSERT INTO concerts (user_id, artist_id, concert_date, venue, city, country, tour, notes)
      VALUES (${userId}, ${artistId}, ${date}, ${text(body.venue)}, ${text(body.city)},
              ${text(body.country)}, ${text(body.tour)}, ${text(body.notes, CONCERT_NOTES_MAX_CHARS)})
    `);
    await concertsChanged(userId);
    return c.json(await concertById(userId, Number(result.lastInsertRowid)), 201);
  } catch (err) {
    if (isUniqueViolation(err)) return c.json({ error: DUPLICATE_ERROR }, 409);
    throw err;
  }
});

// edición de los campos manuales. No toca el setlist: si el bolo vino de
// setlist.fm, corregirle el recinto no debe invalidar las canciones importadas
concerts.put('/:id', async (c) => {
  const userId = c.get('userId');
  const id = Number(c.req.param('id'));
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body) return c.json({ error: 'invalid body' }, 400);
  if (body.date !== undefined && !(typeof body.date === 'string' && ISO_DATE.test(body.date))) {
    return c.json({ error: 'date must be YYYY-MM-DD' }, 400);
  }

  const db = getDb();
  const existing = ownedConcert(id, userId);
  if (!existing) return c.json({ error: 'concert not found' }, 404);

  const date = typeof body.date === 'string' ? body.date : existing.concert_date;
  try {
    // otra fecha deshace el bolo con teloneros (este acto y los que abrían para
    // él): un telonero toca el mismo día que su cabeza de cartel. El festival se
    // queda, que dura varios días
    if (date !== existing.concert_date) {
      db.run(sql`UPDATE concerts SET headliner_id = NULL WHERE user_id = ${userId} AND (id = ${id} OR headliner_id = ${id})`);
    }
    db.run(sql`
      UPDATE concerts SET
        concert_date = ${date},
        venue = ${text(body.venue)},
        city = ${text(body.city)},
        country = ${text(body.country)},
        tour = ${text(body.tour)},
        notes = ${text(body.notes, CONCERT_NOTES_MAX_CHARS)},
        updated_at = datetime('now')
      WHERE id = ${id} AND user_id = ${userId}
    `);
  } catch (err) {
    if (isUniqueViolation(err)) return c.json({ error: DUPLICATE_ERROR }, 409);
    throw err;
  }

  return c.json(await concertById(userId, id));
});

// baja. Las canciones caen por ON DELETE CASCADE (la conexión abre con
// foreign_keys = ON), así que no hace falta borrarlas a mano; sus teloneros se
// quedan como bolos sueltos (SET NULL) y un festival que se quede sin actos se va
concerts.delete('/:id', async (c) => {
  const userId = c.get('userId');
  const id = Number(c.req.param('id'));
  const db = getDb();
  const result = db.run(sql`DELETE FROM concerts WHERE id = ${id} AND user_id = ${userId}`);
  if (result.changes === 0) return c.json({ error: 'concert not found' }, 404);
  dropEmptyFestivals(userId);
  await concertsChanged(userId);
  return c.json({ success: true });
});

// reasignar a qué track de la librería corresponde una canción del setlist.
// El matching automático es una heurística por nombre: falla con títulos
// repetidos entre discos, con directos y con las canciones que no encontró.
// trackId null la desvincula ("no la tengo"), que también es una corrección
// válida cuando el matcher se inventó un parecido.
concerts.put('/:id{[0-9]+}/songs/:position{[0-9]+}', async (c) => {
  const userId = c.get('userId');
  const id = Number(c.req.param('id'));
  const position = Number(c.req.param('position'));
  const body = await c.req.json<{ trackId?: unknown }>().catch(() => null);
  if (!body) return c.json({ error: 'invalid body' }, 400);
  if (body.trackId !== null && typeof body.trackId !== 'string') {
    return c.json({ error: 'trackId must be a string or null' }, 400);
  }
  const trackId = body.trackId as string | null;

  const db = getDb();
  const owned = db.all(sql`SELECT id FROM concerts WHERE id = ${id} AND user_id = ${userId}`)[0];
  if (!owned) return c.json({ error: 'concert not found' }, 404);

  // el track tiene que existir: la atribución es evidencia sobre el catálogo,
  // no una vía para inventar entidades
  if (trackId) {
    const track = db.all(sql`SELECT spotify_id FROM tracks WHERE spotify_id = ${trackId}`)[0];
    if (!track) return c.json({ error: 'track not found' }, 404);
  }

  const result = db.run(sql`
    UPDATE concert_songs SET track_id = ${trackId}
    WHERE concert_id = ${id} AND position = ${position}
  `);
  if (result.changes === 0) return c.json({ error: 'song not found' }, 404);
  invalidateRecordsCacheForUser(userId);
  return c.json(await concertById(userId, id));
});

// --- setlist.fm ---

// candidatos para un artista. `configured: false` distingue "faltan credenciales"
// de "no hay bolos": la UI ofrece el alta manual en vez de un vacío sin explicar
concerts.get('/setlistfm/:artistId', async (c) => {
  const userId = c.get('userId');
  const artistId = c.req.param('artistId');
  const group = artistGroup(artistId, userId);
  if (!group) return c.json({ error: 'artist not found' }, 404);

  const db = getDb();
  // el NOMBRE sale siempre del artista visitado: coger uno cualquiera del grupo
  // de merge hacía buscar bolos de otro (un alias absorbido, o el artista de una
  // colaboración) y devolver un listado entero que no era el suyo
  const visited = db.all(sql`SELECT name FROM artists WHERE spotify_id = ${artistId}`)[0] as { name: string } | undefined;
  if (!visited) return c.json({ error: 'artist not found' }, 404);

  const empty = { artistName: visited.name, shows: [], page: 1, totalPages: 0, importedIds: [] };
  if (!isSetlistfmConfigured()) return c.json({ configured: false, ...empty });

  // el MBID sí puede venir de cualquier miembro del grupo: identifica a la misma
  // persona. NO es la clave de búsqueda (ver searchArtistShows): sólo desempata
  // homónimos, y sólo si aparece entre las entidades que devuelve el nombre.
  // Lo acreta el reconciliador de sintéticos y a veces es de otro artista
  const withMbid = db.all(sql`
    SELECT mbid FROM artists
    WHERE spotify_id IN (${sql.join(group.map(id => sql`${id}`), sql`, `)})
      AND mbid IS NOT NULL AND mbid != ''
    LIMIT 1
  `)[0] as { mbid: string } | undefined;
  const artist = { name: visited.name, mbid: withMbid?.mbid ?? null };

  const page = Math.max(1, Number(c.req.query('page') ?? 1) || 1);
  // filtro por año: se ignora si no son cuatro dígitos. Es un filtro, no un
  // identificador — devolver 400 por un valor raro sería más ruidoso que útil
  const yearParam = c.req.query('year');
  const year = yearParam && /^\d{4}$/.test(yearParam) ? yearParam : null;
  try {
    // entidades que cuentan como bolos suyos (la propia + las giras que
    // encabeza). Sin esto, buscar por nombre arrastra los conciertos de otro en
    // los que estaba acreditado
    const accepted = await resolveAcceptedArtists(artist.name, artist.mbid);
    const acceptMbids = new Set(accepted.map(a => a.mbid));
    const found = await searchArtistShows({ artistName: artist.name, page, year, acceptMbids });
    const importedIds = await dbRead('getImportedSetlistIds', userId, group);
    return c.json({ configured: true, artistName: artist.name, ...found, importedIds });
  } catch (err) {
    log.error(`búsqueda de bolos de "${artist.name}" fallida:`, err);
    return c.json({ error: 'setlist.fm no responde' }, 502);
  }
});

// importa un setlist concreto como concierto asistido. Se vuelve a pedir a
// setlist.fm en vez de fiarse del payload del cliente: es la fuente de verdad y
// evita que un cliente inyecte un setlist arbitrario
concerts.post('/setlistfm/:artistId', async (c) => {
  const userId = c.get('userId');
  const artistId = c.req.param('artistId');
  const group = artistGroup(artistId, userId);
  if (!group) return c.json({ error: 'artist not found' }, 404);
  if (!isSetlistfmConfigured()) return c.json({ error: 'setlist.fm no configurado' }, 503);

  const body = await c.req.json<{ setlistId?: unknown }>().catch(() => null);
  const setlistId = typeof body?.setlistId === 'string' ? body.setlistId : '';
  if (!setlistId) return c.json({ error: 'setlistId required' }, 400);

  let show: SetlistfmShow | null;
  try {
    show = await getShow(setlistId);
  } catch (err) {
    log.error(`import del setlist ${setlistId} fallido:`, err);
    return c.json({ error: 'setlist.fm no responde' }, 502);
  }
  if (!show) return c.json({ error: 'setlist not found' }, 404);

  let concertId: number;
  try {
    concertId = await insertSetlistConcert(userId, artistId, show);
  } catch (err) {
    if (isUniqueViolation(err)) return c.json({ error: DUPLICATE_ERROR }, 409);
    throw err;
  }

  await concertsChanged(userId);
  log.info(`concierto importado de setlist.fm: ${show.artistName} ${show.date} (${show.songs.length} canciones)`);
  return c.json(await concertById(userId, concertId), 201);
});

// --- cartel: teloneros y festivales ---
//
// Cada acto sigue siendo un concierto completo; un evento es un vínculo entre
// ellos. Un bolo con teloneros cuelga de su cabeza de cartel (headliner_id, un
// solo nivel) y un festival agrupa actos de uno o varios días (festival_id). Las
// dos formas no se mezclan: en un festival todos los actos van al mismo nivel.

// el cartel que setlist.fm tiene en el recinto de este bolo un día (el suyo por
// defecto: en un festival el modal recorre los demás), más los bolos propios de
// ese día que aún no están en el evento. No se cachea en el cliente: lleva
// `configured`, como la búsqueda de setlists
concerts.get('/lineup/:id{[0-9]+}', async (c) => {
  const userId = c.get('userId');
  const concert = ownedConcert(Number(c.req.param('id')), userId);
  if (!concert) return c.json({ error: 'concert not found' }, 404);
  const dateParam = c.req.query('date');
  const date = dateParam && ISO_DATE.test(dateParam) ? dateParam : concert.concert_date;

  const acts = await dbRead('getConcertActs', userId);
  const inEvent = new Set([concert.id, ...actLineup(acts, concert.id).map(a => a.id)]);
  const sameDay = acts.filter(a => a.concert_date === date);
  const logged = sameDay.filter(a => !inEvent.has(a.id)).map(a => ({
    id: a.id,
    artistId: a.artist_id,
    artistName: a.artist_name,
    artistImageUrl: a.artist_image_url,
    date: a.concert_date,
    songsTotal: a.songs_total,
  }));
  const respond = (body: ConcertLineupResponse) => c.json(body);
  if (!isSetlistfmConfigured()) return respond({ configured: false, date, logged, acts: [] });

  let shows: SetlistfmShow[];
  try {
    const venueId = concert.setlistfm_id ? await venueIdOf(concert.setlistfm_id) : null;
    shows = await searchVenueShows({ date, venueId, venueName: concert.venue, cityName: concert.city });
  } catch (err) {
    log.error(`cartel del bolo ${concert.id} (${date}) fallido:`, err);
    return c.json({ error: 'setlist.fm no responde' }, 502);
  }

  // fuera lo ya registrado: por setlist importado o por artista ese mismo día
  const imported = new Set(acts.map(a => a.setlistfm_id).filter(Boolean));
  const loggedArtists = new Set(sameDay.map(a => a.artist_id));
  const leads = new Map(shows.map(s => [s.artistName, billingLead(s.artistName)]));
  const names = [...new Set(shows.flatMap(s => [s.artistName, leads.get(s.artistName)]).filter((n): n is string => !!n))];
  // la query ya ordena por preferencia: se queda el primero de cada nombre
  const library = new Map<string, ConcertActArtist>();
  for (const a of await dbRead('getArtistsByNames', names)) {
    const key = a.name.toLowerCase();
    if (!library.has(key)) library.set(key, { id: a.spotify_id, name: a.name, imageUrl: a.image_url, inLibrary: true });
  }
  const libraryArtist = (name: string) =>
    library.get(name.toLowerCase()) ?? library.get(leads.get(name)?.toLowerCase() ?? '') ?? null;

  // lo que la biblioteca no tiene se comprueba en spotify (decisión de Juan,
  // 2026-12-04): sin artista con ese nombre exacto no se ofrece
  const pending = shows.filter(s => !imported.has(s.id) && !libraryArtist(s.artistName));
  const spotify = await spotifyActArtists(userId, [...new Set(pending.map(s => s.artistName))]);

  const lineup: ConcertLineupAct[] = shows
    .filter(s => !imported.has(s.id) && spotify.get(s.artistName) !== null)
    .map(s => ({
      setlistId: s.id, artistName: s.artistName, songs: s.songs.length, tour: s.tour,
      artist: libraryArtist(s.artistName) ?? spotify.get(s.artistName) ?? null,
    }))
    .filter(a => !(a.artist && loggedArtists.has(a.artist.id)));
  return respond({ configured: true, date, logged, acts: lineup });
});

// añade un acto al evento de este bolo: al festival si va en uno y, si no, como
// telonero del bolo que encabeza. Desde un setlist de setlist.fm (su artista se
// resuelve en la biblioteca o en spotify) o, a mano, desde un artista del
// catálogo con la fecha y el recinto de este bolo. Devuelve este bolo, con el
// cartel ya actualizado
concerts.post('/:id{[0-9]+}/acts', async (c) => {
  const userId = c.get('userId');
  const concert = ownedConcert(Number(c.req.param('id')), userId);
  if (!concert) return c.json({ error: 'concert not found' }, 404);
  const body = await c.req.json<{ setlistId?: unknown; artistId?: unknown }>().catch(() => null);
  if (!body) return c.json({ error: 'invalid body' }, 400);

  const link = concert.festival_id !== null
    ? { festivalId: concert.festival_id }
    : { headlinerId: concert.headliner_id ?? concert.id };

  try {
    if (typeof body.setlistId === 'string' && body.setlistId) {
      if (!isSetlistfmConfigured()) return c.json({ error: 'setlist.fm no configurado' }, 503);
      let show: SetlistfmShow | null;
      try {
        show = await getShow(body.setlistId);
      } catch (err) {
        log.error(`acto ${body.setlistId} fallido:`, err);
        return c.json({ error: 'setlist.fm no responde' }, 502);
      }
      if (!show) return c.json({ error: 'setlist not found' }, 404);
      if (link.headlinerId !== undefined && show.date !== concert.concert_date) return c.json({ error: SAME_DAY_ERROR }, 422);
      const artistId = await resolveActArtist(userId, show.artistName);
      if (!artistId) return c.json({ error: `no hay ningún artista "${show.artistName}" en spotify` }, 404);
      await insertSetlistConcert(userId, artistId, show, link);
      log.info(`acto añadido al bolo ${concert.id}: ${show.artistName} ${show.date}`);
    } else if (typeof body.artistId === 'string' && body.artistId) {
      if (!artistGroup(body.artistId, userId)) return c.json({ error: 'artist not found' }, 404);
      getDb().run(sql`
        INSERT INTO concerts (user_id, artist_id, concert_date, venue, city, country, headliner_id, festival_id)
        VALUES (${userId}, ${body.artistId}, ${concert.concert_date}, ${concert.venue}, ${concert.city}, ${concert.country},
                ${link.headlinerId ?? null}, ${link.festivalId ?? null})
      `);
    } else {
      return c.json({ error: 'setlistId or artistId required' }, 400);
    }
  } catch (err) {
    if (isUniqueViolation(err)) return c.json({ error: DUPLICATE_ERROR }, 409);
    throw err;
  }

  await concertsChanged(userId);
  return c.json(await concertById(userId, concert.id), 201);
});

// este acto abrió para otro bolo del mismo día (null lo suelta). Si el destino es
// a su vez telonero, cuenta su cabeza de cartel; si es uno de los teloneros de
// éste, se intercambian los papeles (era al revés). Los teloneros que tuviera
// éste pasan a serlo de la nueva cabeza: todos abrieron la misma noche
concerts.put('/:id{[0-9]+}/headliner', async (c) => {
  const userId = c.get('userId');
  const concert = ownedConcert(Number(c.req.param('id')), userId);
  if (!concert) return c.json({ error: 'concert not found' }, 404);
  const body = await c.req.json<{ headlinerId?: unknown }>().catch(() => null);
  if (!body || (body.headlinerId !== null && typeof body.headlinerId !== 'number')) {
    return c.json({ error: 'headlinerId must be a number or null' }, 400);
  }

  const db = getDb();
  if (body.headlinerId === null) {
    db.run(sql`UPDATE concerts SET headliner_id = NULL WHERE id = ${concert.id}`);
  } else {
    const target = ownedConcert(body.headlinerId, userId);
    if (!target || target.id === concert.id) return c.json({ error: 'headliner not found' }, 404);
    if (target.concert_date !== concert.concert_date) return c.json({ error: SAME_DAY_ERROR }, 422);
    if (target.festival_id !== null || concert.festival_id !== null) return c.json({ error: FESTIVAL_SUPPORT_ERROR }, 409);
    const root = target.headliner_id ?? target.id;
    db.transaction(() => {
      if (root === concert.id) {
        // el destino abría para éste: pasa a encabezar y éste, con el resto, abre
        db.run(sql`UPDATE concerts SET headliner_id = ${target.id} WHERE headliner_id = ${concert.id} AND id != ${target.id}`);
        db.run(sql`UPDATE concerts SET headliner_id = NULL WHERE id = ${target.id}`);
        db.run(sql`UPDATE concerts SET headliner_id = ${target.id} WHERE id = ${concert.id}`);
      } else {
        db.run(sql`UPDATE concerts SET headliner_id = ${root} WHERE headliner_id = ${concert.id}`);
        db.run(sql`UPDATE concerts SET headliner_id = ${root} WHERE id = ${concert.id}`);
      }
    });
  }

  await concertsChanged(userId);
  return c.json(await concertById(userId, concert.id));
});

// mete el bolo en un festival: uno existente (festivalId) o uno nuevo (name). Va
// el bolo entero —cabecera y teloneros— y deja de ser un bolo con teloneros: en
// un festival todos los actos van al mismo nivel
concerts.put('/:id{[0-9]+}/festival', async (c) => {
  const userId = c.get('userId');
  const concert = ownedConcert(Number(c.req.param('id')), userId);
  if (!concert) return c.json({ error: 'concert not found' }, 404);
  const body = await c.req.json<{ festivalId?: unknown; name?: unknown }>().catch(() => null);
  if (!body) return c.json({ error: 'invalid body' }, 400);

  const db = getDb();
  let festivalId: number | null = null;
  const name = text(body.name);
  if (typeof body.festivalId === 'number') {
    const owned = db.all(sql`SELECT id FROM festivals WHERE id = ${body.festivalId} AND user_id = ${userId}`)[0];
    if (!owned) return c.json({ error: 'festival not found' }, 404);
    festivalId = body.festivalId;
  } else if (!name) {
    return c.json({ error: 'festivalId or name required' }, 400);
  }

  const root = concert.headliner_id ?? concert.id;
  db.transaction(() => {
    const fid = festivalId ?? Number(db.run(sql`INSERT INTO festivals (user_id, name) VALUES (${userId}, ${name})`).lastInsertRowid);
    db.run(sql`
      UPDATE concerts SET festival_id = ${fid}, headliner_id = NULL, updated_at = datetime('now')
      WHERE user_id = ${userId} AND (id = ${root} OR headliner_id = ${root})
    `);
    dropEmptyFestivals(userId);
  });

  await concertsChanged(userId);
  return c.json(await concertById(userId, concert.id));
});

// saca este acto de su festival (los demás se quedan)
concerts.delete('/:id{[0-9]+}/festival', async (c) => {
  const userId = c.get('userId');
  const id = Number(c.req.param('id'));
  const result = getDb().run(sql`UPDATE concerts SET festival_id = NULL WHERE id = ${id} AND user_id = ${userId}`);
  if (result.changes === 0) return c.json({ error: 'concert not found' }, 404);
  dropEmptyFestivals(userId);
  await concertsChanged(userId);
  return c.json(await concertById(userId, id));
});

concerts.put('/festivals/:id{[0-9]+}', async (c) => {
  const userId = c.get('userId');
  const id = Number(c.req.param('id'));
  const body = await c.req.json<{ name?: unknown }>().catch(() => null);
  const name = text(body?.name);
  if (!name) return c.json({ error: 'name required' }, 400);
  const result = getDb().run(sql`
    UPDATE festivals SET name = ${name}, updated_at = datetime('now') WHERE id = ${id} AND user_id = ${userId}
  `);
  if (result.changes === 0) return c.json({ error: 'festival not found' }, 404);
  return c.json({ id, name });
});

export default concerts;
