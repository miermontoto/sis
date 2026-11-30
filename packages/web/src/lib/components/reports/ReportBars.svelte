<script module lang="ts">
  // fila de la lista de barras: géneros, décadas… la barra se escala al mayor `value`
  export interface BarItem {
    key: string;
    label: string;
    value: number;
    /** texto a la derecha (ya formateado) */
    valueLabel: string;
    /** entidad junto a la etiqueta (artista líder de la década), con su foto y enlace: es
     *  lo que se pincha, la etiqueta en sí (una década, un género) no tiene página */
    sublabel?: string;
    sublabelHref?: string;
    imageUrl?: string | null;
    round?: boolean;
    /** cambio de puesto respecto al periodo anterior; undefined = no se pinta */
    rankChange?: number | null;
    isNew?: boolean;
  }
</script>

<script lang="ts">
  import RankChange from '$lib/components/RankChange.svelte';

  let { items }: { items: BarItem[] } = $props();

  const PCT = 100;
  let max = $derived(Math.max(1, ...items.map(i => i.value)));
</script>

<div class="report-bars">
  {#each items as item (item.key)}
    <div class="report-bar">
      <div class="report-bar-row">
        <span class="report-bar-main">
          <span class="report-bar-label">{item.label}</span>
          {#if item.sublabel}
            {#if item.sublabelHref}
              <a class="report-bar-sub report-bar-sub--link" href={item.sublabelHref}>
                {#if item.imageUrl}<img class="report-bar-art" class:report-bar-art--round={item.round} src={item.imageUrl} alt="" />{/if}
                <span class="report-bar-sub-text">{item.sublabel}</span>
              </a>
            {:else}
              <span class="report-bar-sub"><span class="report-bar-sub-text">{item.sublabel}</span></span>
            {/if}
          {/if}
          {#if item.rankChange !== undefined}<RankChange rankChange={item.rankChange} isNew={item.isNew ?? false} />{/if}
        </span>
        <span class="report-bar-value data-count">{item.valueLabel}</span>
      </div>
      <div class="report-bar-track"><div class="report-bar-fill" style:width="{(item.value / max) * PCT}%"></div></div>
    </div>
  {/each}
</div>

<style>
  .report-bars {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }
  /* fila (etiqueta, cifra) y barra apiladas */
  .report-bar {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }
  .report-bar-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: var(--fs-md);
    min-width: 0;
  }
  .report-bar-art {
    width: 22px;
    height: 22px;
    object-fit: cover;
    border-radius: var(--radius);
    background: var(--border);
    flex-shrink: 0;
  }
  .report-bar-art--round { border-radius: 50%; }
  .report-bar-main {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .report-bar-label {
    flex-shrink: 0;
    white-space: nowrap;
  }
  .report-bar-sub {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
    color: var(--text-muted);
    font-size: var(--fs-sm);
  }
  .report-bar-sub--link {
    color: var(--text);
    text-decoration: none;
  }
  .report-bar-sub--link:hover {
    color: var(--accent);
  }
  .report-bar-sub-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .report-bar-value {
    color: var(--text-muted);
    font-size: var(--fs-sm);
    white-space: nowrap;
  }
  .report-bar-track {
    height: 4px;
    background: var(--bg-hover);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .report-bar-fill {
    height: 100%;
    background: var(--accent);
    border-radius: var(--radius);
  }
</style>
