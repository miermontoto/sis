// Entidades ocultas: el usuario saca un tema, un álbum o un artista de TODOS sus
// rankings (tops, charts, records, reports, widgets, posiciones) sin tocar sus plays,
// que siguen contando para el artista, los totales y el historial. Es privado, como el
// resto de anotaciones: sólo cambia las cifras de quien oculta.
//
// Un álbum oculto arrastra a sus temas (salen también del top de temas); un artista
// oculto no arrastra nada: sus temas y álbumes siguen rankeando. Se guarda por el id
// canónico de merge, que es el que rankea.
import type { EntityType } from './settings.js';

const HIDDEN_TYPES: readonly EntityType[] = ['track', 'album', 'artist'];

export function isHiddenType(value: unknown): value is EntityType {
  return typeof value === 'string' && (HIDDEN_TYPES as readonly string[]).includes(value);
}

export interface HiddenEntity {
  type: EntityType;
  /** id canónico (el que rankea) */
  id: string;
  name: string;
  imageUrl: string | null;
  /** artista principal, para tema y álbum */
  artistName: string | null;
  hiddenAt: string;
}
