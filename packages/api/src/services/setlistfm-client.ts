// cliente http para la api de setlist.fm. autentica por cabecera x-api-key; si
// falta SETLISTFM_API_KEY el cliente informa como no configurado y los flujos
// que dependen de él hacen no-op — mismo patrón que last.fm y push.
//
// setlist.fm indexa por MBID de MusicBrainz, pero la búsqueda de bolos va SIEMPRE
// por nombre: allí un MBID es una sola entidad y cada variante de crédito (la
// gira co-cabecera incluida) es otra. artists.mbid sólo desempata homónimos.
import { SETLISTFM_API_BASE, SETLISTFM_REQUEST_SPACING_MS, SETLISTFM_PAGE_SIZE, SETLISTFM_TIMEOUT_MS, SETLISTFM_MAX_ATTEMPTS, SETLISTFM_RETRY_BACKOFF_MS, SETLISTFM_MAX_RETRY_WAIT_MS, SETLISTFM_LINEUP_MAX_PAGES } from '../constants.js';
import { createLogger } from './logger.js';
import { serviceUserAgent } from './public-origin.js';
import { isTransientStatus, retryWaitMs } from './http-retry.js';
import { acceptedSetlistfmArtists } from '@sis/shared';
import type { SetlistfmShow } from '@sis/shared';

const log = createLogger('setlistfm');

export function isSetlistfmConfigured(): boolean {
  return !!process.env.SETLISTFM_API_KEY;
}

// espaciado mínimo entre requests: el tier gratuito corta a ~2 req/s
let lastRequestAt = 0;
async function throttle(): Promise<void> {
  const wait = lastRequestAt + SETLISTFM_REQUEST_SPACING_MS - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

// forma cruda de la api (sólo los campos que consumimos). los sets llegan
// anidados y con nombres opcionales, de ahí los `?` en cascada
interface RawSong {
  name?: string;
  info?: string;
  // intro/outro grabada: no es una interpretación de la banda
  tape?: boolean;
  cover?: { name?: string };
}
interface RawSetlist {
  id?: string;
  url?: string;
  eventDate?: string;
  artist?: { name?: string; mbid?: string };
  venue?: { id?: string; name?: string; city?: { name?: string; country?: { name?: string } } };
  tour?: { name?: string };
  sets?: { set?: { encore?: number; song?: RawSong[] }[] };
}
interface RawArtistSearchResponse {
  artist?: { mbid?: string; name?: string }[];
}
interface RawSearchResponse {
  setlist?: RawSetlist[];
  total?: number;
  page?: number;
  itemsPerPage?: number;
}

async function setlistfmRequest<T>(path: string, params: Record<string, string> = {}): Promise<T | null> {
  if (!isSetlistfmConfigured()) throw new Error('setlist.fm no configurado (SETLISTFM_API_KEY)');

  const url = new URL(`${SETLISTFM_API_BASE}${path}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));

  for (let attempt = 1; attempt <= SETLISTFM_MAX_ATTEMPTS; attempt++) {
    await throttle();

    const res = await fetch(url.toString(), {
      headers: {
        'x-api-key': process.env.SETLISTFM_API_KEY!,
        // sin Accept explícito la api responde XML
        Accept: 'application/json',
        'User-Agent': serviceUserAgent(),
      },
      signal: AbortSignal.timeout(SETLISTFM_TIMEOUT_MS),
    });

    // 404 es la respuesta normal a "este artista no tiene setlists" (o a pedir
    // una página más allá del final): no es un error, sólo una búsqueda vacía
    if (res.status === 404) return null;
    if (res.ok) return await res.json() as T;

    // 429 y 5xx son transitorios: la API falla a ratos bajo ráfagas y sin
    // reintento ese fallo suelto se ve como "faltan conciertos" — la página que
    // tocaba vuelve vacía mientras las de al lado responden bien
    if (!isTransientStatus(res.status) || attempt === SETLISTFM_MAX_ATTEMPTS) {
      throw new Error(`setlist.fm ${path}: http ${res.status}`);
    }
    // backoff lineal de respaldo y acotado, para no dejar el modal colgado
    const wait = retryWaitMs(res, SETLISTFM_RETRY_BACKOFF_MS * attempt, SETLISTFM_MAX_RETRY_WAIT_MS);
    log.warn(`${path} http ${res.status}, reintento ${attempt}/${SETLISTFM_MAX_ATTEMPTS - 1} en ${wait}ms`);
    await new Promise(r => setTimeout(r, wait));
  }

  // inalcanzable: el bucle sale por return o por throw
  return null;
}

// eventDate viene en dd-MM-yyyy; el resto del proyecto trabaja en ISO
function toIsoDate(eventDate: string | undefined): string | null {
  if (!eventDate) return null;
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(eventDate);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

// aplana los sets anidados a una lista ordenada. las entradas con tape=true son
// cintas de intro/salida: se descartan porque no son interpretaciones, y las
// posiciones se reindexan después para que el orden quede contiguo
function flattenSongs(raw: RawSetlist): SetlistfmShow['songs'] {
  const out: SetlistfmShow['songs'] = [];
  for (const set of raw.sets?.set ?? []) {
    const isEncore = !!set.encore;
    for (const song of set.song ?? []) {
      if (song.tape || !song.name) continue;
      out.push({
        name: song.name,
        info: song.info?.trim() || null,
        isEncore,
        coverArtist: song.cover?.name ?? null,
      });
    }
  }
  return out;
}

function normalizeShow(raw: RawSetlist): SetlistfmShow | null {
  const date = toIsoDate(raw.eventDate);
  if (!raw.id || !date) return null;
  return {
    id: raw.id,
    url: raw.url ?? `https://www.setlist.fm/setlist/${raw.id}.html`,
    date,
    artistName: raw.artist?.name ?? '',
    venueId: raw.venue?.id ?? null,
    venue: raw.venue?.name ?? null,
    city: raw.venue?.city?.name ?? null,
    country: raw.venue?.city?.country?.name ?? null,
    tour: raw.tour?.name ?? null,
    songs: flattenSongs(raw),
  };
}

// Entidades de setlist.fm por nombre de artista, cacheadas en memoria: resolverlas
// cuesta una llamada más y no cambian de un minuto a otro. Se cachea la lista
// cruda y se clasifica en cada llamada (es barato), así el MBID de desempate no
// forma parte de la clave. Clave normalizada.
const entityCache = new Map<string, { at: number; entities: { mbid?: string; name?: string }[] }>();
const ENTITY_TTL_MS = 60 * 60_000;

/** Entidades de setlist.fm que cuentan como conciertos de este artista.
 *
 *  setlist.fm crea una entidad por variante de crédito ("J Balvin, Dua Lipa,
 *  Bad Bunny, Tainy", "Kendrick Lamar & SZA", "Myke Towers feat. Bad Bunny"…) y
 *  la búsqueda por nombre las mezcla todas. Resolverlas y quedarse con las que
 *  el artista encabeza es lo que separa su gira co-cabecera —que sí es suya— de
 *  los bolos de otro en los que aparecía acreditado.
 *
 *  `knownMbid` (artists.mbid) sólo desempata homónimos, ver
 *  acceptedSetlistfmArtists: si no está entre las entidades se ignora. */
export async function resolveAcceptedArtists(artistName: string, knownMbid?: string | null): Promise<ReturnType<typeof acceptedSetlistfmArtists>> {
  const key = artistName.toLowerCase().trim();
  const hit = entityCache.get(key);
  let entities = hit && Date.now() - hit.at < ENTITY_TTL_MS ? hit.entities : null;
  if (!entities) {
    const data = await setlistfmRequest<RawArtistSearchResponse>('/search/artists', { artistName, sort: 'relevance' });
    entities = data?.artist ?? [];
    entityCache.set(key, { at: Date.now(), entities });
  }
  const accepted = acceptedSetlistfmArtists(entities, artistName, knownMbid);
  log.debug(`"${artistName}": ${accepted.length} entidades aceptadas de ${entities.length} (${accepted.map(a => a.name).join(' | ')})`);
  return accepted;
}

/** Bolos de un artista por nombre, filtrados por `acceptMbids`. Devuelve la
 *  página pedida ya normalizada + el total de páginas.
 *
 *  SIEMPRE por nombre, nunca por `artistMbid`: en setlist.fm un MBID es UNA
 *  entidad y la gira co-cabecera es otra ("Kendrick Lamar & SZA" tiene la Grand
 *  National Tour entera: el MBID de Kendrick devolvía 14 bolos de 2025 y el
 *  nombre devuelve 54). El nombre casa por subcadena con todas las variantes de
 *  crédito y `acceptMbids` decide cuáles son suyas. Además artists.mbid es
 *  evidencia acretada que a veces es de otro (Bad Bunny llevaba el de J Balvin):
 *  buscar por él traía la gira de J Balvin, el filtro la vaciaba y el modal
 *  decía "sin bolos".
 *
 *  `year` acota la búsqueda a un año: un artista de gira larga acumula cientos
 *  de bolos (Bad Bunny pasa de 500, 27 páginas de 20) y paginar hasta el tuyo no
 *  es viable. La API devuelve 404 cuando ese año no tiene setlists, que el
 *  wrapper ya traduce a búsqueda vacía. */
export async function searchArtistShows(
  opts: { artistName: string; page?: number; year?: string | null; acceptMbids?: Set<string> | null },
): Promise<{ shows: SetlistfmShow[]; page: number; totalPages: number }> {
  const page = Math.max(1, opts.page ?? 1);
  if (!opts.artistName) return { shows: [], page, totalPages: 0 };
  const params: Record<string, string> = { artistName: opts.artistName, p: String(page) };
  if (opts.year) params.year = opts.year;

  const data = await setlistfmRequest<RawSearchResponse>('/search/setlists', params);
  if (!data) return { shows: [], page, totalPages: 0 };

  // se filtra por MBID: la búsqueda por nombre casa por subcadena y arrastra
  // entidades que no son este artista. Una entidad sin mbid sólo pasa si su
  // nombre coincide exactamente (defensivo: no se puede comprobar de otro modo)
  const accept = opts.acceptMbids;
  const wanted = (raw: RawSetlist) => {
    if (!accept || accept.size === 0) return true;
    const mbid = raw.artist?.mbid;
    if (mbid) return accept.has(mbid);
    return (raw.artist?.name ?? '').toLowerCase().trim() === opts.artistName.toLowerCase().trim();
  };
  const shows = (data.setlist ?? []).filter(wanted).map(normalizeShow).filter((s): s is SetlistfmShow => s !== null);
  const perPage = data.itemsPerPage || SETLISTFM_PAGE_SIZE;
  const totalPages = Math.ceil((data.total ?? shows.length) / perPage);
  log.debug(`búsqueda name=${opts.artistName}${opts.year ? ` year=${opts.year}` : ''} p${page}: ${shows.length} bolos`);
  return { shows, page, totalPages };
}

/** Un setlist concreto por id (el import lo re-pide para traerse las canciones
 *  completas aunque la búsqueda venga de una página cacheada en el cliente). */
export async function getShow(setlistId: string): Promise<SetlistfmShow | null> {
  const data = await setlistfmRequest<RawSetlist>(`/setlist/${encodeURIComponent(setlistId)}`);
  return data ? normalizeShow(data) : null;
}

// recinto de cada setlist ya consultado: no cambia, y el modal del cartel lo pide
// cada vez que se cambia de día
const venueCache = new Map<string, string | null>();

/** Id de recinto de setlist.fm de un setlist. */
export async function venueIdOf(setlistId: string): Promise<string | null> {
  if (venueCache.has(setlistId)) return venueCache.get(setlistId)!;
  const show = await getShow(setlistId);
  const venueId = show?.venueId ?? null;
  venueCache.set(setlistId, venueId);
  return venueId;
}

// dd-MM-yyyy, el formato de fecha que acepta la búsqueda
const toEventDate = (iso: string) => `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}`;

/** El cartel de un recinto en un día: todos los setlists que setlist.fm tiene ahí
 *  esa fecha (cabeza de cartel, teloneros o el día entero de un festival). Es la
 *  única forma de encontrarlos: la API no modela ni teloneros ni festivales.
 *
 *  Por `venueId` cuando el bolo vino de setlist.fm; si no, por nombre de recinto
 *  y ciudad, que casan por subcadena y pueden traer de más (el usuario elige). */
export async function searchVenueShows(
  opts: { date: string; venueId?: string | null; venueName?: string | null; cityName?: string | null },
): Promise<SetlistfmShow[]> {
  const params: Record<string, string> = { date: toEventDate(opts.date) };
  if (opts.venueId) params.venueId = opts.venueId;
  else if (opts.venueName) {
    params.venueName = opts.venueName;
    if (opts.cityName) params.cityName = opts.cityName;
  } else return [];

  const shows: SetlistfmShow[] = [];
  for (let page = 1; page <= SETLISTFM_LINEUP_MAX_PAGES; page++) {
    const data = await setlistfmRequest<RawSearchResponse>('/search/setlists', { ...params, p: String(page) });
    const batch = (data?.setlist ?? []).map(normalizeShow).filter((s): s is SetlistfmShow => s !== null);
    shows.push(...batch);
    const perPage = data?.itemsPerPage || SETLISTFM_PAGE_SIZE;
    if (!data || page * perPage >= (data.total ?? 0)) break;
  }
  log.debug(`cartel ${opts.venueId ?? opts.venueName} ${opts.date}: ${shows.length} actos`);
  return shows;
}
