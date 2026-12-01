// renombrar un tema o un álbum desde el menú del hero o el contextual de su fila. Vaciar
// el campo vuelve al nombre de la fuente (spotify, el fichero local o el export).
import { api } from '$lib/api';
import { entityNames } from '$lib/stores/entity-names.svelte';
import { toastStore } from '$lib/stores/toast.svelte';
import { errorMessage } from '$lib/utils/errors';

const LABELS = { album: 'Album', track: 'Track' } as const;

/** Devuelve si cambió algo; quien lo enseña relee solo vía attributionVersion(). */
export async function renameEntity(type: 'album' | 'track', id: string, current: string): Promise<boolean> {
  const input = prompt(`${LABELS[type]} name (leave empty to restore the original)`, current);
  if (input === null) return false;
  const name = input.trim();
  if (name === current) return false;
  try {
    const res = await api.renameEntity(type, id, name || null);
    entityNames.notifyChange();
    if (!name) toastStore.show(`Name restored to "${res.name}"`);
    return true;
  } catch (e) {
    toastStore.show(errorMessage(e, `Error renaming the ${type}`));
    return false;
  }
}
