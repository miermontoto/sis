// favoritos del generador Favourites y valoraciones de álbum tal como los enseña el
// perfil (/u/:id). Una lista es (tipo, lectura, periodo): `span` es la clave de
// music-spans y `basis` dice si el periodo es de lanzamiento o de escucha. Los ítems
// viajan con la forma de las filas de top-* (y sin cifras: el perfil no las pinta),
// así que el cliente los normaliza igual que cualquier otra lista
import type { EntityType } from './settings.js';
import type { TopAlbumItem, TopArtistItem, TopTrackItem } from './top.js';

export type FavouriteBasis = 'released' | 'listened';

/** Tope de ítems por lista (el mayor tamaño que ofrece el generador). */
export const FAVOURITES_MAX_ITEMS = 50;

export function isFavouriteBasis(value: unknown): value is FavouriteBasis {
  return value === 'released' || value === 'listened';
}

export interface FavouriteList {
  type: EntityType;
  basis: FavouriteBasis;
  span: string;
  updatedAt: string;
  items: (TopTrackItem | TopAlbumItem | TopArtistItem)[];
  /** puesto "por defecto" de cada ítem (alineado con items): el que le da la escucha del
   *  dueño en el periodo de la lista, sin elegir nada; null = fuera del top. Sólo se
   *  calcula si se pide (?ranks=1): es un escaneo del periodo por lista */
  defaultRanks?: (number | null)[];
}

/** Un puesto de la entidad en una lista del usuario (accolade del hero de detalle). */
export interface FavouritePick {
  basis: FavouriteBasis;
  span: string;
  /** puesto 1-based dentro de la lista */
  rank: number;
  total: number;
  /** puesto por escucha en el periodo de la lista (ver FavouriteList.defaultRanks) */
  defaultRank?: number | null;
}

/** Id de la entidad de un ítem de lista, sea del tipo que sea. */
export function favouriteItemId(item: FavouriteList['items'][number]): string {
  return 'trackId' in item ? item.trackId : 'albumId' in item ? item.albumId : item.artistId;
}

export interface ProfileRating {
  albumId: string;
  album: NonNullable<TopAlbumItem['album']>;
  artists: { id: string; name: string }[];
  rating: number;
  review: string | null;
  updatedAt: string;
}

/** Lo que el usuario ha elegido enseñar de sí mismo, aparte de sus cifras. */
export interface ProfileShowcase {
  favourites: FavouriteList[];
  ratings: ProfileRating[];
}
