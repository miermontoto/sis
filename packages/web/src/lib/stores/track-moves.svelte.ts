// Temas movidos de álbum (ver shared/track-moves.ts): el índice, cargado una vez por
// sesión como el de ocultos y por lo mismo (el menú contextual se arma de forma síncrona
// y tiene que saber si ofrecer "Restore original album"), y el buscador de destino: una
// instancia de <SearchModal> en modo pick vive en el layout y se abre con `pick()`.
import { api, type TrackMove } from '$lib/api';
import { toastStore } from './toast.svelte';

export interface TrackMoveTarget {
  id: string;
  name: string;
}

let items = $state<TrackMove[]>([]);
let target = $state<TrackMoveTarget | null>(null);
// entra en attributionVersion(): mover un tema cambia las cifras de dos álbumes
let changeVersion = $state(0);
let loaded = false;
let inflight: Promise<void> | null = null;

async function load(): Promise<void> {
  try {
    items = await api.trackMoves();
    loaded = true;
  } catch {
    // sin índice el menú no ofrece deshacer; el hero lo sigue sabiendo por su ficha
    items = [];
  } finally {
    inflight = null;
  }
}

async function mutate(request: () => Promise<unknown>, ok: string, failed: string): Promise<void> {
  try {
    await request();
    toastStore.show(ok);
  } catch {
    toastStore.show(failed);
    return;
  }
  loaded = false;
  inflight = load();
  changeVersion++;
  await inflight;
}

export const trackMoves = {
  get target() { return target; },
  get changeVersion() { return changeVersion; },

  ensure(): Promise<void> {
    if (loaded) return Promise.resolve();
    inflight ??= load();
    return inflight;
  },

  /** Por el id canónico, que es el que guarda el servidor y el que llevan las filas. */
  isMoved(trackId: string): boolean {
    return items.some(m => m.trackId === trackId);
  },

  pick(track: TrackMoveTarget) { target = track; },
  close() { target = null; },

  move(trackId: string, albumName: string, albumId: string): Promise<void> {
    return mutate(() => api.moveTrack(trackId, albumId), `Moved to ${albumName}`, 'Failed to move the track');
  },

  restore(trackId: string): Promise<void> {
    return mutate(() => api.restoreTrackAlbum(trackId), 'Back in its original album', 'Failed to restore the album');
  },
};
