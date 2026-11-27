// rótulos de una lista de favoritos (generador Favourites y su escaparate del perfil): los
// dos sitios nombran igual la misma lista
import { getLocale } from '$lib/api';
import type { EntityType, FavouriteBasis, MusicSpan } from '@sis/shared';

export const FAVOURITE_NOUNS: Record<EntityType, string> = { track: 'tracks', album: 'albums', artist: 'artists' };

/** "2019", "marzo de 2019" (en el locale del usuario, como el resto de fechas), "2010s". */
export function spanLabel(span: MusicSpan): string {
  if (span.granularity === 'decade') return `${span.year}s`;
  if (span.granularity === 'year') return String(span.year);
  return new Date(Date.UTC(span.year, (span.month ?? 1) - 1, 1))
    .toLocaleDateString(getLocale(), { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** El periodo dentro de una frase: la década lleva artículo ("of the 2010s"). */
export function spanPhrase(span: MusicSpan): string {
  return `${span.granularity === 'decade' ? 'the ' : ''}${spanLabel(span)}`;
}

export function favouritesTitle(type: EntityType, span: MusicSpan): string {
  return `Favourite ${FAVOURITE_NOUNS[type]} of ${spanPhrase(span)}`;
}

/** Puesto por defecto de una elección (ajuste favouritesDefaultRank): dónde la deja la
 *  escucha sola en el periodo de la lista. undefined = no se pidió; null = fuera del top. */
export function defaultRankLabel(rank: number | null | undefined): string {
  if (rank === undefined) return '';
  return rank === null ? 'unranked' : `#${rank} by listening`;
}

/** La lista abierta en el generador (que lee estos parámetros al arrancar). */
export function favouritesHref(type: EntityType, basis: FavouriteBasis, span: string): string {
  return `/generators/favourites?${new URLSearchParams({ type, by: basis, span })}`;
}

/** Cómo se lee el periodo: por fecha de lanzamiento o por cuándo sonó. */
export function basisLine(basis: FavouriteBasis, span: MusicSpan): string {
  return `${basis === 'released' ? 'Released' : 'Played'} in ${spanPhrase(span)}`;
}
