<script lang="ts">
  import { goto } from '$app/navigation';
  import { getWeekStart, type EntityType } from '$lib/api';
  import type { EntityRanks } from '$lib/stores/entity-ranks.svelte';
  import { medalColor } from '$lib/utils/medals';
  import { weekMonth } from '$lib/utils/entity-timeline';
  import PeakSelector from './PeakSelector.svelte';

  // la trayectoria la pide EntityRanks, a nivel de página
  let {
    entityType,
    ranks,
    highlightedMonth = $bindable(''),
  }: {
    entityType: EntityType;
    ranks: EntityRanks;
    highlightedMonth?: string;
  } = $props();

  const pluralType = $derived(entityType === 'artist' ? 'artists' : entityType === 'album' ? 'albums' : 'tracks');

  // mes de una semana del chart, con el corte de weekStart: pasar el ratón por una celda
  // y por su columna en las gráficas de ranking y actividad marcan el mismo mes
  const weekStart = getWeekStart();
  const periodToMonth = (period: string) => weekMonth(period, weekStart) ?? period.slice(0, 7);

  let hoveredWeek = $state('');
  let hoveredBadge = $state<'' | 'current' | 'peak'>('');
  let loading = $derived(ranks.chartLoading);
  let data = $derived(ranks.chart);

  let currentMonth = $derived(data?.currentPeriod ? periodToMonth(data.currentPeriod) : '');
  let peakMonths = $derived.by(() => {
    if (!data?.peakPeriods?.length) return new Set<string>();
    return new Set(data.peakPeriods.map(periodToMonth));
  });
  let currentBadgeGlow = $derived(highlightedMonth !== '' && highlightedMonth === currentMonth);
  let peakBadgeGlow = $derived(highlightedMonth !== '' && peakMonths.has(highlightedMonth));

  // racha consecutiva actual: contar hacia atrás desde el final mientras rank != null
  let consecutiveWeeks = $derived.by(() => {
    if (!data?.history.length) return 0;
    let count = 0;
    for (let i = data.history.length - 1; i >= 0; i--) {
      if (data.history[i].rank != null) count++;
      else break;
    }
    return count;
  });

  function goToPeak() {
    if (!data) return;
    goto(`/charts?type=${pluralType}&granularity=week&period=${data.peakPeriod}`);
  }

  function goToWeek(period: string) {
    goto(`/charts?type=${pluralType}&granularity=week&period=${period}`);
  }

  // construir celdas del chart-run: agrupar rachas consecutivas en la misma posición
  interface RunCell {
    rank: number | null;
    count: number;
    period: string; // primer periodo de la racha
    isPeak: boolean;
    isCurrent: boolean;
  }

  let runCells = $derived.by<RunCell[]>(() => {
    if (!data?.history.length) return [];
    const cells: RunCell[] = [];
    let gapCell: RunCell | null = null;
    const curPeriod = data.currentPeriod;

    for (const h of data.history) {
      if (h.rank == null) {
        // semana sin chart: colapsar gaps consecutivos
        if (gapCell) {
          gapCell.count++;
        } else {
          gapCell = { rank: null, count: 1, period: h.period, isPeak: false, isCurrent: false };
          cells.push(gapCell);
        }
      } else {
        // semana con chart: siempre celda individual
        gapCell = null;
        cells.push({ rank: h.rank, count: 1, period: h.period, isPeak: h.rank === data!.peakRank && h.period !== curPeriod, isCurrent: h.period === curPeriod });
      }
    }
    return cells;
  });
</script>

{#if loading}
  <div class="chart-stats-row">
    <div class="cs-badge cs-badge--loading"><div class="cs-shimmer"></div></div>
    <div class="cs-badge cs-badge--loading"><div class="cs-shimmer"></div></div>
    <div class="cs-badge cs-badge--loading"><div class="cs-shimmer"></div></div>
  </div>
{:else if data && (data.weeksOnChart > 0 || data.currentRank != null)}
  <div class="chart-stats-section">
    <div class="chart-stats-row">
      {#if data.currentRank != null}
        <button class="cs-badge cs-badge--clickable" class:cs-badge--glow={currentBadgeGlow}
          style:--glow-color={medalColor(data.currentRank) ?? 'var(--accent)'}
          onclick={() => goToWeek(data!.currentPeriod)} title="View current chart ({data.currentPeriod})"
          onmouseenter={() => { hoveredBadge = 'current'; highlightedMonth = currentMonth; }}
          onmouseleave={() => { hoveredBadge = ''; highlightedMonth = ''; }}>
          <span class="cs-val" style:color={medalColor(data.currentRank) ?? undefined}>#{data.currentRank}</span>
          <span class="cs-label">Current</span>
        </button>
      {:else}
        <div class="cs-badge">
          <span class="cs-val cs-val--muted">—</span>
          <span class="cs-label">Current</span>
        </div>
      {/if}
      {#if data.peakRank > 0}
        {#if data.timesAtPeak > 1 && data.peakPeriods?.length > 1}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div class="cs-badge cs-badge--interactive" class:cs-badge--glow={peakBadgeGlow}
            style:--glow-color={medalColor(data.peakRank) ?? 'var(--accent)'}
            onmouseenter={() => { hoveredBadge = 'peak'; highlightedMonth = periodToMonth(data!.peakPeriod); }}
            onmouseleave={() => { hoveredBadge = ''; highlightedMonth = ''; }}>
            <PeakSelector peakRank={data.peakRank} peakPeriods={data.peakPeriods} onselect={(p) => goToWeek(p)} size="lg" />
          </div>
        {:else}
          <button class="cs-badge cs-badge--clickable" class:cs-badge--glow={peakBadgeGlow}
            style:--glow-color={medalColor(data.peakRank) ?? 'var(--accent)'}
            onclick={goToPeak} title="View peak chart ({data.peakPeriod})"
            onmouseenter={() => { hoveredBadge = 'peak'; highlightedMonth = periodToMonth(data!.peakPeriod); }}
            onmouseleave={() => { hoveredBadge = ''; highlightedMonth = ''; }}>
            <span class="cs-val" style:color={medalColor(data.peakRank) ?? 'var(--accent)'}>#{data.peakRank}</span>
            <span class="cs-label">Peak</span>
          </button>
        {/if}
      {:else}
        <div class="cs-badge">
          <span class="cs-val cs-val--muted">—</span>
          <span class="cs-label">Peak</span>
        </div>
      {/if}
      <div class="cs-badge" title="{data.weeksOnChart} total, {consecutiveWeeks} consecutive">
        <span class="cs-val">{data.weeksOnChart}{#if consecutiveWeeks > 0} <span class="cs-total">({consecutiveWeeks})</span>{/if}</span>
        <span class="cs-label">Weeks</span>
      </div>
    </div>

    {#if runCells.length > 0}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="chart-run" onmouseleave={() => { hoveredWeek = ''; hoveredBadge = ''; highlightedMonth = ''; }}>
        {#each runCells as cell}
          {#if cell.rank != null}
            <button
              class="run-cell"
              class:run-cell--peak={cell.isPeak}
              class:run-cell--current={cell.isCurrent}
              class:run-cell--highlighted={hoveredWeek ? cell.period === hoveredWeek : false}
              class:run-cell--badge-pulse={!hoveredWeek && ((hoveredBadge === 'current' && cell.isCurrent) || (hoveredBadge === 'peak' && cell.isPeak) || (!hoveredBadge && highlightedMonth && periodToMonth(cell.period) === highlightedMonth))}
              style:color={medalColor(cell.rank) ?? 'var(--accent)'}
              style:border-color={(cell.isPeak || cell.isCurrent) ? (medalColor(cell.rank) ?? 'var(--accent)') : undefined}
              title="{cell.period}: #{cell.rank}{cell.isCurrent ? ' (current)' : ''}"
              onclick={() => goToWeek(cell.period)}
              onmouseenter={() => { hoveredWeek = cell.period; highlightedMonth = periodToMonth(cell.period); }}
            >{cell.rank}{#if cell.count > 1}<span class="run-times">×{cell.count}</span>{/if}</button>
          {:else}
            <div class="run-cell run-cell--gap" title="{cell.period}: off chart">{#if cell.count > 1}<span class="run-gap-count">{cell.count}</span>{/if}</div>
          {/if}
        {/each}
      </div>
    {/if}
  </div>
{/if}

<style>
  /* fila de cifras y racha semanal apiladas */
  .chart-stats-section {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .chart-stats-row {
    display: flex;
    gap: 0.5rem;
  }
  .cs-badge {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.1rem;
    padding: 0.5rem 0.75rem;
    border-radius: var(--radius);
    background: var(--bg-card);
    border: 1px solid var(--border);
    transition: border-color 0.08s, background 0.08s;
  }
  button.cs-badge--clickable {
    cursor: pointer;
    font-size: inherit;
    line-height: inherit;
    color: inherit;
    -webkit-appearance: none;
    appearance: none;
    text-align: center;
    margin: 0;
    transition: border-color 0.08s, background 0.08s;
  }
  button.cs-badge--clickable:hover,
  .cs-badge--interactive:hover {
    border-color: var(--glow-color, var(--accent));
    background: color-mix(in srgb, var(--glow-color, var(--accent)) 10%, var(--bg-card));
  }
  .cs-badge--glow {
    border-color: var(--glow-color, var(--accent));
    background: color-mix(in srgb, var(--glow-color, var(--accent)) 10%, var(--bg-card));
  }
  .cs-badge--loading {
    height: 3rem;
    overflow: hidden;
    position: relative;
  }
  .cs-shimmer {
    width: 100%;
    height: 100%;
    background: var(--shimmer);
    background-size: 200% 100%;
    animation: shimmer 1.5s infinite;
  }
  /* la cifra y su consecutiva entre paréntesis, con el hueco de la fila */
  .cs-val {
    display: flex;
    align-items: baseline;
    gap: 0.4em;
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    font-size: var(--fs-lg);
    font-weight: 700;
    color: var(--accent);
  }
  .cs-val--muted {
    color: var(--text-muted);
  }
  .cs-total {
    font-size: var(--fs-sm);
    font-weight: 500;
    color: var(--text-muted);
  }
  .cs-label {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: var(--track);
  }

  /* chart-run grid */
  .chart-run {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(2rem, 1fr));
    gap: 3px;
  }
  .run-cell {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 1px;
    height: 2rem;
    padding: 0 0.3rem;
    border-radius: var(--radius);
    background: var(--bg-card);
    border: 1px solid var(--border);
    font-size: var(--fs-sm);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: background 0.05s, border-color 0.05s, opacity 0.05s;
    -webkit-appearance: none;
    appearance: none;
  }
  .run-cell:hover:not(.run-cell--gap),
  .run-cell--highlighted {
    background: var(--bg-hover);
    border-color: currentColor;
  }
  .run-cell--peak {
    border-width: 2px;
  }
  .run-cell--current {
    border: 2px dashed currentColor;
    opacity: 0.7;
    position: relative;
  }
  .run-cell.run-cell--current:hover,
  .run-cell--current.run-cell--badge-pulse,
  .run-cell--current.run-cell--highlighted {
    border-color: transparent !important;
    opacity: 1;
  }
  .run-cell.run-cell--current:hover::before,
  .run-cell--current.run-cell--badge-pulse::before,
  .run-cell--current.run-cell--highlighted::before {
    content: '';
    position: absolute;
    inset: -2px;
    border-radius: var(--radius);
    padding: 2px;
    background: repeating-conic-gradient(from var(--border-angle, 0deg), currentColor 0deg 17deg, transparent 17deg 28deg);
    -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
    mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
    -webkit-mask-composite: xor;
    mask-composite: exclude;
    animation: rotate-border 10s linear infinite;
    pointer-events: none;
  }
  @property --border-angle {
    syntax: '<angle>';
    initial-value: 0deg;
    inherits: false;
  }
  @keyframes rotate-border {
    to { --border-angle: 360deg; }
  }
  .run-cell--badge-pulse {
    animation: badge-pulse 0.8s ease-in-out infinite alternate;
    opacity: 1;
  }
  @keyframes badge-pulse {
    from { background: var(--bg-card); }
    to { background: var(--bg-hover); border-color: currentColor; }
  }
  .run-cell--gap {
    color: var(--text-faint);
    cursor: default;
    border-color: transparent;
    background: var(--fg-a03);
  }
  .run-times {
    font-size: var(--fs-2xs);
    font-weight: 500;
    opacity: 0.6;
  }
  .run-gap-count {
    font-size: var(--fs-2xs);
    color: var(--text-faint);
  }
</style>
