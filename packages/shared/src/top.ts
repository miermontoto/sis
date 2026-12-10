import type { TrackInfo } from './entities.js';

export interface TopTrackItem {
  trackId: string;
  playCount: number;
  totalMs: number;
  rankChange: number | null;
  previousRank: number | null;
  isNew: boolean;
  /** fuera del periodo anterior pero ya había estado en el chart (solo lo rellena el report) */
  isReentry?: boolean;
  track: TrackInfo | null;
}

export interface TopArtistItem {
  artistId: string;
  playCount: number;
  totalMs: number;
  rankChange: number | null;
  previousRank: number | null;
  isNew: boolean;
  isReentry?: boolean;
  artist: { name: string; imageUrl: string | null; genres: string[] } | null;
  /** sólo con `groups` (ver ArtistAxis): la fila es un grupo de artistas relacionados y
   *  `artistId`/`artist` son los de quien lo encabeza, el miembro más escuchado del rango */
  group?: TopArtistGroup;
}

export interface TopArtistGroup {
  // clave estable del grupo (`artist-group:…`): la que pide sus series y mide su cambio de puesto
  id: string;
  // todos los miembros visibles, por la métrica y con sus propias cifras en el rango (0 si no
  // sonaron); el primero es quien encabeza. No suman el total: un tema de dos miembros
  // cuenta una vez para el grupo y una para cada uno
  members: TopArtistGroupMember[];
}

export interface TopArtistGroupMember {
  id: string;
  name: string;
  imageUrl: string | null;
  playCount: number;
  totalMs: number;
}

/** Cómo cuenta el eje artista del top (/top → Artists, playlist del top y series de su
 *  gráfica): `primaryOnly` = sólo los temas en que es el principal (posición 0 de los
 *  créditos del usuario), sin colaboraciones ni feats; `groups` = cada componente de
 *  relaciones soft, seguidas de una en otra, rankea como una sola fila */
export interface ArtistAxis {
  primaryOnly: boolean;
  groups: boolean;
}

export const DEFAULT_ARTIST_AXIS: ArtistAxis = { primaryOnly: false, groups: false };

// nombre de cada opción en la query de la api y en la url de /top
export const ARTIST_AXIS_QUERY: Record<keyof ArtistAxis, string> = { primaryOnly: 'primary', groups: 'groups' };
const AXIS_ON = '1';
const AXIS_KEYS = Object.keys(ARTIST_AXIS_QUERY) as (keyof ArtistAxis)[];

/** Parámetros de query de las opciones encendidas (las apagadas no viajan: misma url, y
 *  misma entrada de cache, que sin ellas) */
export function artistAxisQuery(axis: ArtistAxis): Record<string, string> {
  return Object.fromEntries(AXIS_KEYS.filter(k => axis[k]).map(k => [ARTIST_AXIS_QUERY[k], AXIS_ON]));
}

export function parseArtistAxis(read: (name: string) => string | null | undefined): ArtistAxis {
  return Object.fromEntries(AXIS_KEYS.map(k => [k, read(ARTIST_AXIS_QUERY[k]) === AXIS_ON])) as unknown as ArtistAxis;
}

export const hasArtistAxis = (axis: ArtistAxis): boolean => AXIS_KEYS.some(k => axis[k]);

export interface TopAlbumItem {
  albumId: string;
  playCount: number;
  totalMs: number;
  rankChange: number | null;
  previousRank: number | null;
  isNew: boolean;
  isReentry?: boolean;
  /** artistas del álbum, para el subtítulo de las filas (opcional sólo por los payloads cacheados de antes de 2026-09-10) */
  artists?: { id: string; name: string }[];
  album: { name: string; imageUrl: string | null; releaseDate: string | null; color?: string | null } | null;
}
