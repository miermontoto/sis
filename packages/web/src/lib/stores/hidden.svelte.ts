// Índice de lo que el usuario oculta de sus rankings (ver shared/hidden.ts), cargado una
// vez por sesión como el de colecciones y por lo mismo: el menú contextual se arma de
// forma SÍNCRONA y tiene que saber si la fila ya está oculta para decir "Hide" o "Show".
// Es además la lista de Settings → Data y lo que pinta el badge "Hidden" del hero.
import { api, type HiddenEntity } from '$lib/api';
import type { EntityType } from '@sis/shared';
import { toastStore } from './toast.svelte';

let items = $state<HiddenEntity[]>([]);
// contador de mutaciones: entra en attributionVersion(), así que las vistas de ranking
// se releen al ocultar o mostrar algo (el cache ya lo purgó el fallback de la mutación)
let changeVersion = $state(0);
let loaded = false;
let inflight: Promise<void> | null = null;

async function load(): Promise<void> {
  try {
    items = await api.hiddenEntities();
    loaded = true;
  } catch {
    // sin índice el menú ofrece "Hide" a todo: ocultar algo ya oculto es idempotente
    items = [];
  } finally {
    inflight = null;
  }
}

export const hiddenStore = {
  get items() { return items; },
  get changeVersion() { return changeVersion; },

  ensure(): Promise<void> {
    if (loaded) return Promise.resolve();
    inflight ??= load();
    return inflight;
  },

  /** Por el id canónico: es el que guarda el servidor y el que llevan las filas de
   *  ranking. La página de un alias no se ve oculta, pero puede deshacerlo igual. */
  isHidden(type: EntityType, id: string): boolean {
    return items.some(h => h.type === type && h.id === id);
  },

  /** Oculta o vuelve a mostrar, con su toast. Recarga el índice y avisa a las vistas
   *  en una sola llamada, como collectionsStore.invalidate(). */
  async setHidden(type: EntityType, id: string, hidden: boolean): Promise<void> {
    try {
      await (hidden ? api.hideEntity(type, id) : api.unhideEntity(type, id));
      toastStore.show(hidden ? 'Hidden from rankings' : 'Shown in rankings again');
    } catch {
      toastStore.show(hidden ? 'Failed to hide' : 'Failed to show again');
      return;
    }
    loaded = false;
    inflight = load();
    changeVersion++;
    await inflight;
  },
};
