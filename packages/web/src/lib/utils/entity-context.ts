import { contextMenu, type ContextMenuAction, type MenuPoint } from '$lib/stores/context-menu.svelte';
import { mergeModal } from '$lib/stores/merge-modal.svelte';
import { collectionModal } from '$lib/stores/collection-modal.svelte';
import { collectionsStore } from '$lib/stores/collections.svelte';
import { creditsModal } from '$lib/stores/credits-modal.svelte';
import { artistCompare } from '$lib/stores/artist-compare.svelte';
import { playlistPicker } from '$lib/stores/playlist-picker.svelte';
import { collectionMembersModal } from '$lib/stores/collection-members-modal.svelte';
import { hiddenStore } from '$lib/stores/hidden.svelte';
import { trackMoves } from '$lib/stores/track-moves.svelte';
import { parseCollectionKey } from '@sis/shared';
import IconPlay from '$lib/icons/IconPlay.svelte';
import IconQueue from '$lib/icons/IconQueue.svelte';
import IconPlus from '$lib/icons/IconPlus.svelte';
import IconLink from '$lib/icons/IconLink.svelte';
import IconAlbum from '$lib/icons/IconAlbum.svelte';
import IconArtist from '$lib/icons/IconArtist.svelte';
import IconSwap from '$lib/icons/IconSwap.svelte';
import IconEdit from '$lib/icons/IconEdit.svelte';
import IconTrash from '$lib/icons/IconTrash.svelte';
import IconEye from '$lib/icons/IconEye.svelte';
import IconEyeOff from '$lib/icons/IconEyeOff.svelte';
import IconRefresh from '$lib/icons/IconRefresh.svelte';

// `collection:` entra en la misma familia que local:/import:: un álbum lógico tiene
// fila en `albums` pero no existe en spotify, así que no hay nada que abrir, encolar
// ni reproducir por contexto (ver shared/collections.ts)
export function isSpotifyId(id: string): boolean {
  return !id.startsWith('local:') && !id.startsWith('import:') && !id.startsWith('collection:');
}

export type EntityType = 'album' | 'artist' | 'track';

export interface EntityContext {
  type: EntityType;
  id: string;
  name: string;
  imageUrl: string | null;
  /** artistId padre. Necesario para merges de album/track; ignorado para artist. */
  parentArtistId?: string;
}

/** Entradas que omite quien ya pinta la suya, que si no acaban con dos puertas al
 *  mismo sitio: `relations` las filas de la sección de relaciones, `playlists` las
 *  filas que ya llevan el badge de playlists/liked (que abre el mismo popover). */
export interface EntityMenuOptions {
  relations?: boolean;
  playlists?: boolean;
  // false en lo que ya está sonando (la hoja de now playing): Play lo reiniciaría
  play?: boolean;
}

// acciones del menú contextual de una entidad. Exportado para las filas que
// añaden acciones propias al mismo menú (la atribución de un setlist)
// contexto de un tema a partir de su TrackInfo (menú contextual de listas y
// tarjetas): la carátula del álbum como imagen y el primer artista como padre
export const trackEntity = (t: { id: string; name: string; album: { imageUrl: string | null } | null; artists: { id: string }[] }): EntityContext =>
  ({ type: 'track', id: t.id, name: t.name, imageUrl: t.album?.imageUrl ?? null, parentArtistId: t.artists[0]?.id });

/** Encola un tema o un álbum entero (el servidor lo manda tema a tema, en orden).
 *  Lo comparten el menú contextual de las filas y el del hero del álbum. */
export async function queueEntity(type: 'album' | 'track', id: string): Promise<void> {
  const { api } = await import('$lib/api');
  const { toastStore } = await import('$lib/stores/toast.svelte');
  const { nowPlayingStore } = await import('$lib/stores/now-playing.svelte');
  try {
    const res = type === 'track' ? await api.queueTrack(id) : await api.queueAlbum(id);
    // spotify pone lo encolado justo detrás del tema actual, así que el "next" del
    // sidebar acaba de quedarse obsoleto (también si un álbum se quedó a medias)
    if (res.success || res.queued) nowPlayingStore.refreshQueue();
    toastStore.show(res.success
      ? (type === 'album' ? `Added ${res.queued} ${res.queued === 1 ? 'track' : 'tracks'} to queue` : 'Added to queue')
      : res.error === 'no_active_device' ? 'No active Spotify device' : 'Failed to add to queue');
  } catch {
    toastStore.show('Failed to add to queue');
  }
}

/** "Hide from rankings" / "Show in rankings": la saca de tops, charts, records y
 *  reports sin tocar sus plays (ver shared/hidden.ts). La comparten el menú contextual
 *  de cualquier fila y el del hero del detalle. */
// onClick sin argumentos: así encaja también en el MenuAction de EntityActionsMenu
export function hiddenAction(type: EntityType, id: string): Omit<ContextMenuAction, 'onClick'> & { onClick: () => void } {
  const hidden = hiddenStore.isHidden(type, id);
  return {
    label: hidden ? 'Show in rankings' : 'Hide from rankings',
    icon: hidden ? IconEye : IconEyeOff,
    onClick: () => { void hiddenStore.setHidden(type, id, !hidden); },
  };
}

/** "Move to album…" y, si ya lo movió, "Restore original album": el tema cuenta para
 *  otro álbum existente en las cifras del usuario (ver shared/track-moves.ts). Lo
 *  comparten el menú contextual de cualquier fila de tema y el del hero. */
export function trackMoveActions(id: string, name: string): (Omit<ContextMenuAction, 'onClick'> & { onClick: () => void })[] {
  return [
    { label: 'Move to album…', icon: IconAlbum, onClick: () => trackMoves.pick({ id, name }) },
    ...(trackMoves.isMoved(id) ? [{ label: 'Restore original album', icon: IconRefresh, onClick: () => { void trackMoves.restore(id); } }] : []),
  ];
}

/** Menú de una colección (también de un álbum que viene, que lo es por debajo): no tiene
 *  uri, así que Play y la cola van por su tracklist natural; no se mergea, así que sus
 *  "Relations" son lo que tiene dentro (decisión de Juan, 2026-11-17: todas las
 *  colecciones, no sólo las que vienen). */
function collectionContextActions(collectionId: number, entity: EntityContext, relations: boolean): ContextMenuAction[] {
  const upcoming = collectionsStore.isUpcoming(collectionId);
  const actions = () => import('$lib/utils/collection-actions');
  return [
    { label: 'Play', icon: IconPlay, onClick: async () => (await actions()).playCollection(collectionId) },
    { label: 'Add to queue', icon: IconQueue, onClick: () => queueEntity('album', entity.id) },
    ...(relations ? [{ label: 'Relations', icon: IconLink, onClick: () => collectionMembersModal.open({ id: collectionId, name: entity.name }) }] : []),
    { label: 'Rename', icon: IconEdit, onClick: async () => { await (await actions()).renameCollection(collectionId, entity.name); } },
    {
      label: upcoming ? 'Stop tracking' : 'Delete collection',
      icon: IconTrash,
      danger: true,
      onClick: async () => { await (await actions()).deleteCollection(collectionId, entity.name, upcoming); },
    },
    hiddenAction('album', entity.id),
  ];
}

/** Acciones del menú contextual de una entidad (ver EntityMenuOptions). */
export function entityContextActions(entity: EntityContext, { relations = true, playlists = true, play = true }: EntityMenuOptions = {}): ContextMenuAction[] {
  const collectionId = entity.type === 'album' ? parseCollectionKey(entity.id) : null;
  if (collectionId !== null) return collectionContextActions(collectionId, entity, relations);
  const actions: ContextMenuAction[] = [];
  if (isSpotifyId(entity.id)) {
    if (play) actions.push({
      label: 'Play',
      icon: IconPlay,
      onClick: async () => {
        const { nowPlayingStore } = await import('$lib/stores/now-playing.svelte');
        const opts = entity.type === 'track'
          ? { uris: [`spotify:track:${entity.id}`] }
          : { context_uri: `spotify:${entity.type}:${entity.id}` };
        nowPlayingStore.playContext(opts);
      },
    });
    // un artista no se encola: spotify no acepta un contexto en la cola
    if (entity.type !== 'artist') {
      const type = entity.type;
      actions.push({
        label: 'Add to queue',
        icon: IconQueue,
        onClick: () => queueEntity(type, entity.id),
      });
    }
    // el badge de una fila sólo existe si el tema ya está en alguna playlist o en los
    // liked (y sólo en las listas que lo pintan): para el resto, ésta es la puerta al
    // mismo popover, abierto donde estaba el menú
    if (entity.type === 'track' && playlists) {
      actions.push({
        label: 'Add to playlist',
        icon: IconPlus,
        onClick: (at) => playlistPicker.open(entity.id, at),
      });
    }
  }
  // "Add to collection" sólo si el artista de la fila TIENE alguna colección: sin
  // ninguna, la entrada no lleva a nada útil (habría que crearla primero, y eso se hace
  // desde la página del artista). El índice está cargado en memoria, así que la
  // decisión es síncrona — ver stores/collections.svelte.ts.
  // Una colección no entra en otra: anidarlas contaría sus plays dos veces.
  if ((entity.type === 'album' || entity.type === 'track')
    && !entity.id.startsWith('collection:')
    && collectionsStore.hasForArtist(entity.parentArtistId)) {
    actions.push({
      label: 'Add to collection',
      icon: IconAlbum,
      onClick: () => collectionModal.open({
        entityType: entity.type as 'album' | 'track',
        entity: { id: entity.id, name: entity.name, imageUrl: entity.imageUrl },
        artistId: entity.parentArtistId!,
        artistName: collectionsStore.artistName(entity.parentArtistId),
      }),
    });
  }
  // créditos corregidos: a quién cuenta este tema, o de quién es este álbum. Un álbum
  // lógico no tiene créditos propios (su artista es el dueño de la colección)
  if ((entity.type === 'album' || entity.type === 'track') && !entity.id.startsWith('collection:')) {
    actions.push({
      label: 'Credits',
      icon: IconArtist,
      onClick: () => creditsModal.open({
        type: entity.type as 'album' | 'track',
        entity: { id: entity.id, name: entity.name, imageUrl: entity.imageUrl },
      }),
    });
    if (entity.type === 'track') actions.push(...trackMoveActions(entity.id, entity.name));
    // renombrar (del catálogo: lo ve toda la instancia). Una colección va por su propio
    // Rename, que es otro nombre (el de album_collections)
    const type = entity.type;
    actions.push({
      label: 'Rename',
      icon: IconEdit,
      onClick: async () => { await (await import('$lib/utils/rename-entity')).renameEntity(type, entity.id, entity.name); },
    });
  }
  if (entity.type === 'artist') {
    actions.push({
      label: 'Compare with…',
      icon: IconSwap,
      onClick: () => artistCompare.open({ id: entity.id, name: entity.name }),
    });
  }
  // UNA sola entrada para merges y relaciones: son la misma sección del detalle, y dos
  // entradas seguidas eran dos nombres para el mismo concepto. Abre el modal de merges,
  // que en artistas trae pestaña hacia el de relaciones (ver ModalTabs); un álbum o un
  // tema no se "relaciona", así que ahí es la única cara.
  // un álbum lógico tampoco se mergea: no es un lanzamiento, y su menú del hero
  // tampoco ofrece la entrada
  if (relations && !entity.id.startsWith('collection:')) {
    actions.push({
      label: 'Relations',
      icon: IconLink,
      onClick: () => mergeModal.open({
        entityType: entity.type,
        target: { id: entity.id, name: entity.name, imageUrl: entity.imageUrl },
        parentId: entity.parentArtistId,
      }),
    });
  }
  actions.push(hiddenAction(entity.type, entity.id));
  return actions;
}

/**
 * Para usar inline: `oncontextmenu={openEntityContextMenu(entity)}`.
 * `onAction` se ejecuta antes de cualquier acción: sirve para que un anfitrión efímero
 * (el modal de búsqueda) se cierre y no quede apilado bajo el modal de merge/relate.
 */
export function openEntityContextMenu(entity: EntityContext, { onAction, ...options }: EntityMenuOptions & { onAction?: () => void } = {}) {
  return (e: MouseEvent) => {
    const actions = entityContextActions(entity, options);
    // sin acciones no se abre nada: un panel vacío es peor que ninguno
    if (actions.length === 0) return;
    contextMenu.open(e, onAction
      ? actions.map(a => ({ ...a, onClick: (at: MenuPoint) => { onAction(); return a.onClick(at); } }))
      : actions);
  };
}
