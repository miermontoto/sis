<script lang="ts">
  import IconRankUp from '$lib/icons/IconRankUp.svelte';
  import IconRankDown from '$lib/icons/IconRankDown.svelte';

  interface Props {
    rankChange: number | null;
    isNew: boolean;
    isReentry?: boolean;
    // el puesto acaba de cambiar EN VIVO (reordenamiento optimista), no contra
    // el lookback: misma flecha, parpadeando, y sin NEW/RE — que hablan del
    // periodo, no de lo que acaba de pasar
    live?: boolean;
    // filter: la diferencia con el ranking sin los filtros de artistas de /top, no
    // con el periodo anterior. Va en azul en las dos direcciones (no es ni buena ni
    // mala: es otra forma de contar) e isNew significa que sin filtros no llegaba
    tone?: 'period' | 'filter';
  }

  let { rankChange, isNew, isReentry = false, live = false, tone = 'period' }: Props = $props();

  const places = (n: number) => `${n} ${n === 1 ? 'place' : 'places'}`;
</script>

{#if tone === 'filter' && !live}
  {#if isNew}
    <span class="rank-change filter" title="Outside the ranking without filters"><IconRankUp /></span>
  {:else if rankChange !== null && rankChange > 0}
    <span class="rank-change filter" title="{places(rankChange)} higher than without filters"><IconRankUp />{rankChange}</span>
  {:else if rankChange !== null && rankChange < 0}
    <span class="rank-change filter" title="{places(-rankChange)} lower than without filters"><IconRankDown />{-rankChange}</span>
  {:else if rankChange === 0}
    <span class="rank-change same filter" title="Same place as without filters">=</span>
  {/if}
{:else if isNew && !live}
  <span class="rank-change new">NEW</span>
{:else if isReentry && !live}
  <span class="rank-change re">RE</span>
{:else if rankChange !== null && rankChange > 0}
  <span class="rank-change up" class:rank-change--live={live} title="Subió {rankChange} {rankChange === 1 ? 'posición' : 'posiciones'}">
    <IconRankUp />
    {rankChange}
  </span>
{:else if rankChange !== null && rankChange < 0}
  <span class="rank-change down" class:rank-change--live={live} title="Bajó {Math.abs(rankChange)} {Math.abs(rankChange) === 1 ? 'posición' : 'posiciones'}">
    <IconRankDown />
    {Math.abs(rankChange)}
  </span>
{:else if rankChange === 0 && !live}
  <span class="rank-change same">=</span>
{/if}

<style>
  .rank-change {
    font-size: var(--fs-xs);
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    line-height: 1;
  }
  .rank-change.up {
    color: var(--accent);
  }
  .rank-change.down {
    color: var(--negative);
  }
  .rank-change.same {
    color: var(--text-muted);
    font-size: var(--fs-sm);
  }
  .rank-change.new {
    color: var(--gold);
    font-size: var(--fs-2xs);
    letter-spacing: var(--track-tight);
  }
  .rank-change.filter {
    color: var(--info);
  }
  .rank-change.re {
    color: var(--info);
    font-size: var(--fs-2xs);
    letter-spacing: var(--track-tight);
  }
  .rank-change :global(svg) {
    flex-shrink: 0;
  }
  /* el movimiento en vivo parpadea al ritmo de .stat-flash, pero sobre la
     opacidad y no sobre el color: aquél tira a verde a media animación y
     teñiría de verde una flecha de bajada */
  .rank-change--live {
    animation: rank-move-blink 0.35s ease-in-out 3;
  }
  @keyframes rank-move-blink {
    50% { opacity: 0.15; }
  }
  /* un parpadeo repetido es de lo más agresivo con sensibilidad al movimiento:
     la flecha se queda, sin la animación */
  @media (prefers-reduced-motion: reduce) {
    .rank-change--live {
      animation: none;
    }
  }
</style>
