// "Cambió a qué entidad cuenta un play": un merge, una colección o unos créditos
// corregidos. También ocultar o mostrar una entidad: no mueve ningún play, pero sí qué
// filas rankean, y un rename, que sin mover ninguna cifra cambia lo que pintan: las
// mismas vistas tienen que releerse. Mover un tema de álbum cambia las cifras de los dos. Cada mutación sube el changeVersion de su propio store; quien enseña cifras
// o posiciones lee los tres juntos con esto, y relee con cualquiera de ellos. Leerlos a
// mano dejaba fuera al que faltase: los merges no movían el dashboard, los tops ni las
// posiciones del hero del detalle. Las relaciones soft no entran, porque no tocan el
// tracking (ver relateModal.changeVersion)
import { mergeModal } from './merge-modal.svelte';
import { collectionsStore } from './collections.svelte';
import { creditsModal } from './credits-modal.svelte';
import { hiddenStore } from './hidden.svelte';
import { entityNames } from './entity-names.svelte';
import { trackMoves } from './track-moves.svelte';

export const attributionVersion = () =>
  `${mergeModal.changeVersion}:${collectionsStore.changeVersion}:${creditsModal.changeVersion}:${hiddenStore.changeVersion}:${entityNames.changeVersion}:${trackMoves.changeVersion}`;
