<script lang="ts">
  // Marca de "esta entidad está oculta de tus rankings": pegada al nombre en el hero,
  // como la de alias, porque explica la página entera (sin posiciones, sin chart stats,
  // sin records). Pulsarla la vuelve a mostrar; el menú del hero tiene la misma acción.
  // Sólo se pinta si está oculta: lee el índice de hiddenStore, sin petición propia.
  import IconEyeOff from '$lib/icons/IconEyeOff.svelte';
  import { hiddenStore } from '$lib/stores/hidden.svelte';
  import type { EntityType } from '$lib/utils/entity-context';

  let { entityType, id }: { entityType: EntityType; id: string } = $props();
</script>

{#if hiddenStore.isHidden(entityType, id)}
  <button
    type="button"
    class="alias-badge hidden-badge"
    title="Hidden from your rankings (its plays still count). Click to show it again"
    onclick={() => hiddenStore.setHidden(entityType, id, false)}
  ><IconEyeOff size={10} /><span class="alias-badge-label">hidden</span></button>
{/if}

<style>
  .hidden-badge {
    background: none;
    cursor: pointer;
  }
</style>
