<script lang="ts" module>
  export interface FilterChip {
    key: string;
    label: string;
    // sin él la ficha sólo informa (y abre el panel)
    onremove?: () => void;
  }
</script>

<script lang="ts">
  // barra de filtros de una vista: el rango en una línea, el botón de filtros con su
  // cuenta, las acciones al final y, debajo, una ficha por filtro activo. El panel es
  // un popover en escritorio y una hoja desde el pie en móvil; su contenido lo trae
  // la vista (snippet panel) con las clases .filter-section / .filter-check de aquí
  import type { Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import IconFilter from '$lib/icons/IconFilter.svelte';
  import { mobileLayout } from '$lib/stores/mobile-layout.svelte';
  import { positionPopover } from '$lib/utils/popover';

  interface Props {
    chips: FilterChip[];
    open?: boolean;
    // "Reset" en la cabecera del panel: quita todos los filtros de las fichas
    onreset?: () => void;
    // el control principal (el rango): se queda con el ancho y se desplaza de lado
    controls: Snippet;
    panel: Snippet;
    actions?: Snippet;
  }

  let { chips, open = $bindable(false), onreset, controls, panel, actions }: Props = $props();

  let anchorEl = $state<HTMLElement | null>(null);
  let panelEl = $state<HTMLElement | null>(null);
  let sheet = $derived(mobileLayout.current);

  const close = () => { open = false; };

  function handleOutside(e: PointerEvent) {
    const target = e.target as Node;
    if (!panelEl?.contains(target) && !anchorEl?.contains(target)) close();
  }

  // un calendario abierto dentro del panel se cierra antes que el panel
  function handleKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && !panelEl?.querySelector('.dp-pop')) close();
  }

  $effect(() => {
    if (!browser || !open) return;
    // la hoja se cierra con su velo, que ya es "fuera"
    if (!sheet) document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  });
</script>

{#snippet panelHeader()}
  <div class="filter-panel-header">
    <span class="filter-panel-title">Filters</span>
    <div class="filter-panel-actions">
      {#if onreset && chips.length}
        <button class="filter-panel-btn" onclick={onreset}>Reset</button>
      {/if}
      <button class="filter-panel-btn filter-panel-btn--done" onclick={close}>Done</button>
    </div>
  </div>
{/snippet}

<div class="filter-bar">
  <div class="filter-bar-row">
    <div class="filter-bar-controls">{@render controls()}</div>
    <div class="filter-bar-end">
      <div class="filter-anchor" bind:this={anchorEl}>
        <button
          class="range-btn filter-toggle"
          class:filter-toggle--on={chips.length > 0 || open}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={chips.length ? `Filters (${chips.length} active)` : 'Filters'}
          title="Filters"
          onclick={() => { open = !open; }}
        >
          <IconFilter />
          <span class="filter-toggle-label">Filters</span>
          {#if chips.length}<span class="filter-count">{chips.length}</span>{/if}
        </button>
        {#if open && !sheet}
          <div class="filter-panel filter-panel--pop" role="dialog" aria-label="Filters" bind:this={panelEl} use:positionPopover={'below-end'}>
            {@render panelHeader()}
            {@render panel()}
          </div>
        {/if}
      </div>
      {@render actions?.()}
    </div>
  </div>
  {#if chips.length}
    <div class="filter-chips">
      {#each chips as chip (chip.key)}
        <span class="filter-chip">
          <button class="filter-chip-label" onclick={() => { open = true; }}>{chip.label}</button>
          {#if chip.onremove}
            <button class="filter-chip-remove" aria-label="Remove {chip.label}" title="Remove" onclick={chip.onremove}>&times;</button>
          {/if}
        </span>
      {/each}
    </div>
  {/if}
</div>

{#if open && sheet}
  <!-- el velo es el "fuera" de la hoja: tocarlo la cierra (Escape y Done también) -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="filter-scrim" onclick={close}></div>
  <div class="filter-panel filter-panel--sheet" role="dialog" aria-modal="true" aria-label="Filters" bind:this={panelEl}>
    {@render panelHeader()}
    {@render panel()}
  </div>
{/if}

<style>
  .filter-bar {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  /* el rango crece desde cero (lo que no cabe se desplaza dentro de su línea) y el
     final de la barra no salta nunca de renglón */
  .filter-bar-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .filter-bar-controls {
    flex: 1 1 0;
    min-width: 0;
  }
  .filter-bar-end {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    flex-shrink: 0;
  }

  .filter-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
  }
  .filter-toggle--on {
    border-color: var(--accent);
    color: var(--accent);
  }
  .filter-count {
    min-width: 1.3em;
    padding: 0 0.3em;
    border-radius: var(--radius);
    background: var(--accent);
    color: var(--on-accent);
    font-size: var(--fs-2xs);
    line-height: 1.5;
    text-align: center;
  }

  .filter-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
  .filter-chip {
    display: inline-flex;
    align-items: stretch;
    border: 1px solid var(--accent-a25);
    border-radius: var(--radius);
    background: var(--accent-a10);
    color: var(--accent);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    text-transform: uppercase;
    letter-spacing: var(--track-tight);
  }
  .filter-chip button {
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    letter-spacing: inherit;
    text-transform: inherit;
    cursor: pointer;
  }
  .filter-chip-label {
    padding: 0.25rem 0.5rem;
  }
  .filter-chip .filter-chip-remove {
    padding: 0.25rem 0.45rem;
    border-left: 1px solid var(--accent-a25);
    font-size: var(--fs-sm);
    line-height: 1;
  }
  .filter-chip button:hover {
    background: var(--accent-a15);
  }

  .filter-panel {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    background: var(--bg-card);
    border: 1px solid var(--border);
    padding: var(--card-pad);
    color: var(--text);
  }
  .filter-panel--pop {
    position: fixed;
    z-index: 150;
    width: min(24rem, calc(100vw - 16px));
    border-radius: var(--radius);
    box-shadow: 0 8px 24px color-mix(in srgb, var(--shadow-color) 35%, transparent);
  }

  /* hoja desde el pie: tapa el panel inferior (100) y deja encima el calendario (200) */
  .filter-scrim {
    position: fixed;
    inset: 0;
    z-index: 150;
    background: var(--scrim);
  }
  .filter-panel--sheet {
    position: fixed;
    z-index: 151;
    left: var(--safe-left);
    right: var(--safe-right);
    bottom: 0;
    max-height: 85vh;
    overflow-y: auto;
    border-radius: var(--radius) var(--radius) 0 0;
    border-bottom: none;
    padding-bottom: calc(var(--card-pad) + var(--safe-bottom));
  }

  .filter-panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .filter-panel-title {
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    text-transform: uppercase;
    letter-spacing: var(--track-wide);
  }
  .filter-panel-actions {
    display: flex;
    gap: 0.25rem;
  }
  .filter-panel-btn {
    background: none;
    border: 1px solid transparent;
    border-radius: var(--radius);
    padding: 0.25rem 0.5rem;
    color: var(--text-muted);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    text-transform: uppercase;
    letter-spacing: var(--track-tight);
    cursor: pointer;
  }
  .filter-panel-btn:hover {
    color: var(--text);
  }
  .filter-panel-btn--done {
    border-color: var(--border);
    color: var(--text);
  }

  /* contenido del panel: llega por snippet con el scope de la vista */
  .filter-panel :global(.filter-section) {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .filter-panel :global(.filter-section-title) {
    color: var(--text-muted);
    font-family: var(--font-mono);
    font-size: var(--fs-2xs);
    text-transform: uppercase;
    letter-spacing: var(--track-wide);
  }
  .filter-panel :global(.filter-hint) {
    color: var(--text-muted);
    font-size: var(--fs-xs);
    line-height: 1.4;
  }
  /* interruptor con su explicación: casilla en una ranura de un renglón, texto al lado */
  .filter-panel :global(.filter-check) {
    display: flex;
    align-items: flex-start;
    gap: 0.6rem;
    padding: 0.4rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: none;
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .filter-panel :global(.filter-check:hover) {
    border-color: var(--text-muted);
  }
  .filter-panel :global(.filter-check[aria-pressed='true']) {
    border-color: var(--accent);
    background: var(--accent-a05);
  }
  .filter-panel :global(.filter-check-box) {
    display: flex;
    align-items: center;
    height: 1lh;
    flex-shrink: 0;
  }
  .filter-panel :global(.filter-check-box::before) {
    content: '';
    width: 0.85rem;
    height: 0.85rem;
    border: 1px solid var(--text-muted);
    border-radius: 2px;
  }
  .filter-panel :global(.filter-check[aria-pressed='true'] .filter-check-box::before) {
    border-color: var(--accent);
    background: var(--accent);
    box-shadow: inset 0 0 0 2px var(--bg-card);
  }
  .filter-panel :global(.filter-check-text) {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    font-size: var(--fs-sm);
  }

  @media (max-width: 768px) {
    /* en la barra sólo el icono y la cuenta: el rango se queda con el ancho */
    .filter-toggle-label {
      display: none;
    }
  }
</style>
