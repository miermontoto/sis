import type { TrackInfo } from './entities.js';

// registro de conciertos a los que el usuario ha asistido: una anotación por
// usuario sobre un artista (misma familia que album_ratings) con setlist opcional
// importado de setlist.fm y sus canciones resueltas contra la librería.

// canción de un setlist. trackId es la resolución best-effort contra el catálogo
// del usuario: null = no la tiene (nunca la escuchó, o el nombre no casa). NUNCA
// se acuñan tracks sintéticos desde aquí — un setlist prueba que la banda tocó
// algo, no que el usuario lo haya escuchado.
export interface ConcertSong {
  position: number;
  name: string;
  trackId: string | null;
  // anotación de setlist.fm ("con X a la guitarra", "acústico", tease…)
  info: string | null;
  isEncore: boolean;
  // versión de otro artista: el nombre del original
  coverArtist: string | null;
  // escuchas del usuario ANTES de la fecha del concierto; sólo si trackId resolvió
  playsBefore?: number;
  // metadatos del track resuelto, para pintar la fila igual que en el resto de
  // listas (carátula, artistas). null = la canción no está en la librería
  track?: TrackInfo | null;
}

// papel de un acto dentro de su evento: un bolo con teloneros (cabeza de cartel
// y los que abrieron) o un festival (todos los actos al mismo nivel)
export type ConcertActRole = 'headliner' | 'support' | 'festival';

// otro acto del mismo evento: lo justo para nombrarlo, enlazar su ficha y
// pintarlo como fila (cada acto es un concierto completo, con su setlist)
export interface ConcertAct {
  id: number;
  artistId: string;
  artistName: string;
  artistImageUrl: string | null;
  date: string;
  role: ConcertActRole;
  songsTotal: number;
}

export interface ConcertFestival {
  id: number;
  name: string;
}

export interface Concert {
  id: number;
  artistId: string;
  artistName: string;
  artistImageUrl: string | null;
  // YYYY-MM-DD (fecha local del bolo, sin hora: setlist.fm tampoco la da)
  date: string;
  venue: string | null;
  city: string | null;
  country: string | null;
  tour: string | null;
  notes: string | null;
  // procedencia del setlist: null = alta manual
  setlistfmId: string | null;
  setlistfmUrl: string | null;
  songs: ConcertSong[];
  // resumen del matching, precalculado para no recorrer songs en el cliente
  songsMatched: number;
  songsTotal: number;
  // concierto al que este acto abrió (null = no es telonero)
  headlinerId: number | null;
  festival: ConcertFestival | null;
  // el cartel entero del evento, este acto incluido, en orden de actuación:
  // teloneros y luego cabeza de cartel, o los actos del festival por día. Vacío
  // si el bolo va solo
  lineup: ConcertAct[];
}

// referencia mínima a un concierto asistido, para las superficies que sólo
// necesitan decir "estuviste aquí" (el badge de directo en artista y track) sin
// arrastrar el setlist entero
export interface ConcertRef {
  id: number;
  artistId: string;
  artistName: string;
  date: string;
  venue: string | null;
  city: string | null;
}

// totales de la página global. byYear va completo (sin huecos) para la barra.
// `total` y `byYear` cuentan EVENTOS (un bolo con sus teloneros es uno, un
// festival es uno); `artists` cuenta cada acto
export interface ConcertStats {
  total: number;
  artists: number;
  venues: number;
  cities: number;
  countries: number;
  firstDate: string | null;
  lastDate: string | null;
  byYear: { year: string; count: number }[];
  topArtists: { artistId: string; name: string; imageUrl: string | null; count: number }[];
}

export interface ConcertListResponse {
  concerts: Concert[];
  stats: ConcertStats;
}

// --- setlist.fm ---

// un bolo tal y como lo devuelve setlist.fm, ya normalizado (su eventDate viene
// en dd-MM-yyyy y las canciones repartidas en sets anidados)
export interface SetlistfmShow {
  id: string;
  url: string;
  date: string;
  artistName: string;
  // id de recinto de setlist.fm: con la fecha, es lo que encuentra al resto del cartel
  venueId: string | null;
  venue: string | null;
  city: string | null;
  country: string | null;
  tour: string | null;
  songs: { name: string; info: string | null; isEncore: boolean; coverArtist: string | null }[];
}

// `configured` distingue "sin credenciales" de "sin resultados": la UI ofrece el
// alta manual en el primer caso en vez de un vacío sin explicación
export interface SetlistfmSearchResponse {
  configured: boolean;
  // nombre con el que el servidor buscó de verdad. La UI compara contra ESTE,
  // no contra el nombre que tenga en pantalla: son las giras co-cabecera
  // (acreditadas a otra entidad) lo que hay que marcar, y sólo el servidor sabe
  // qué buscó
  artistName: string;
  shows: SetlistfmShow[];
  page: number;
  totalPages: number;
  // ya registrados por el usuario, para marcarlos en la lista de candidatos
  importedIds: string[];
}

// payload de alta/edición manual (los campos de texto se recortan en la ruta)
export interface ConcertInput {
  artistId: string;
  date: string;
  venue?: string | null;
  city?: string | null;
  country?: string | null;
  tour?: string | null;
  notes?: string | null;
  // en qué evento va (alta y edición); sin él, la edición deja el que tuviera
  event?: ConcertEventInput;
}

// --- cartel (teloneros y festivales) ---

// el evento de un acto: un bolo propio (con o sin teloneros), telonero de otro
// bolo del mismo día o un acto de un festival, existente o nuevo
export type ConcertEventInput =
  | { kind: 'show' }
  | { kind: 'support'; headlinerId: number }
  | { kind: 'festival'; festivalId: number }
  | { kind: 'festival'; name: string };

// un festival del usuario, para elegirlo al dar de alta un acto
export interface FestivalSummary {
  id: number;
  name: string;
  firstDate: string;
  lastDate: string;
  acts: number;
}

// la página de un festival: sus actos, por día y orden de alta
export interface FestivalDetail {
  festival: ConcertFestival;
  acts: Concert[];
}

export interface ConcertActArtist {
  id: string;
  name: string;
  imageUrl: string | null;
  // false = sólo está en spotify: añadir el acto lo da de alta en el catálogo
  inLibrary: boolean;
}

// un acto que setlist.fm tiene en el mismo recinto y día y el usuario aún no ha registrado
export interface ConcertLineupAct {
  setlistId: string;
  artistName: string;
  songs: number;
  tour: string | null;
  // de la biblioteca o, si no está, de spotify por nombre exacto (sin coincidencia
  // el acto no se ofrece). null = spotify no respondió: se resuelve al añadirlo
  artist: ConcertActArtist | null;
}

export interface ConcertLineupResponse {
  configured: boolean;
  // día consultado: en un festival se recorren sus días desde el modal
  date: string;
  // bolos del usuario ese día que aún no están en este evento
  logged: Omit<ConcertAct, 'role'>[];
  acts: ConcertLineupAct[];
}

// vínculos de evento de un acto: lo mínimo para armar su cartel
export interface ConcertLinks {
  id: number;
  date: string;
  headlinerId: number | null;
  festivalId: number | null;
}

/** Evento al que pertenece un acto: su festival, o el bolo que encabeza o al que
 *  abrió. Misma regla que concertEventKey en la api, que es la que cuenta. */
export function eventKeyOf(act: ConcertLinks): string {
  return act.festivalId !== null ? `f${act.festivalId}` : `c${act.headlinerId ?? act.id}`;
}

/** Cartel del evento de un acto, él incluido, en orden de actuación: los
 *  teloneros por orden de alta y luego la cabeza de cartel, o los actos del
 *  festival por día. [] si el acto va solo (un festival de un acto sí es cartel:
 *  el festival existe aunque sólo vieras a uno). */
export function eventLineup<T extends ConcertLinks>(acts: T[], selfId: number): (T & { role: ConcertActRole })[] {
  const self = acts.find(a => a.id === selfId);
  if (!self) return [];
  if (self.festivalId !== null) {
    return acts
      .filter(a => a.festivalId === self.festivalId)
      .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)
      .map(a => ({ ...a, role: 'festival' as const }));
  }
  const root = self.headlinerId ?? self.id;
  const show = acts.filter(a => a.festivalId === null && (a.id === root || a.headlinerId === root));
  if (show.length < 2) return [];
  return show
    .sort((a, b) => Number(a.id === root) - Number(b.id === root) || a.id - b.id)
    .map(a => ({ ...a, role: a.id === root ? 'headliner' as const : 'support' as const }));
}
