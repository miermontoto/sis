<script lang="ts">
  import { isAbortError } from '$lib/utils/errors';
  import { onMount, onDestroy, untrack } from 'svelte';
  import { page } from '$app/stores';
  import { api, createFetchController, getRankingMetric, getWeekStart, type ChartPeak, type ChartResponse, type DropoutEntry, type RankingMetric, type WeekStartOption, type Granularity } from '$lib/api';

  type ChartEntityType = 'tracks' | 'albums' | 'artists';
  import { formatDuration, formatNumber, formatMonthYear, formatShortDateUTC } from '$lib/utils/format';
  import { computeCurrentPeriod, weekDateRange } from '$lib/utils/periods';
  import { attributionVersion } from '$lib/stores/attribution';
  import { closedChartsStore } from '$lib/stores/closed-charts.svelte';
  import { setQueryParams } from '$lib/utils/query-state';
  import RankChange from '$lib/components/RankChange.svelte';
  import PeakSelector from '$lib/components/PeakSelector.svelte';
  import LiveEq from '$lib/components/LiveEq.svelte';
  import CollectionBadge from '$lib/components/CollectionBadge.svelte';
  import { medalColor } from '$lib/utils/medals';
  import { nowPlayingStore } from '$lib/stores/now-playing.svelte';
  import { playUpdatesStore, targetIdsFor, type PlayUpdate } from '$lib/stores/play-updates.svelte';
  import { statFlashStore } from '$lib/stores/stat-flash.svelte';
  import { applyPlayToChart, rankMoves } from '$lib/utils/optimistic-play';
  import IconChart from '$lib/icons/IconChart.svelte';
  import IconPlus from '$lib/icons/IconPlus.svelte';
  import IconCheckSmall from '$lib/icons/IconCheckSmall.svelte';
  import EntityTypePicker, { toPlural, toSingular } from '$lib/components/EntityTypePicker.svelte';
  import GranularityPicker from '$lib/components/GranularityPicker.svelte';
  import { openEntityContextMenu } from '$lib/utils/entity-context';
  import { shortcutStore } from '$lib/stores/keyboard-shortcuts.svelte';

  let metric = $state<RankingMetric>('time');
  // default alineado con el resto de la app (backend/getWeekStart = 'friday'); onMount
  // aplica la preferencia real. antes estaba hardcodeado 'monday', lo que etiquetaba las
  // semanas en monday-weeks al cargar (p.ej. W16 en vez de W15) hasta que onMount corregía
  let weekStart = $state<WeekStartOption>('friday');
  let activeType = $state<ChartEntityType>('tracks');
  let granularity = $state<Granularity>('week');
  let selectedPeriod = $state('');
  let periods = $state<string[]>([]);
  let loading = $state(false);
  let periodsLoading = $state(false);

  // cache: `${type}:${granularity}:${period}:${metric}` → ChartResponse
  let cache = $state<Map<string, ChartResponse>>(new Map());
  const periodsFetchCtrl = createFetchController();
  const chartFetchCtrl = createFetchController();
  const peaksFetchCtrl = createFetchController();

  function cacheKey() {
    return `${activeType}:${granularity}:${selectedPeriod}:${metric}`;
  }

  let currentData = $derived(cache.get(cacheKey()) ?? null);
  // los peaks llegan en streaming (NDJSON, una línea por entidad conforme el
  // backend cierra su historial), así que se guardan como overlay aparte del
  // ChartResponse cacheado: cada fila se pinta en cuanto llega la suya
  let peaks = $state<Record<string, Record<string, ChartPeak>>>({});
  let peaksComplete = $state<Record<string, boolean>>({});
  let currentPeaks = $derived(peaks[cacheKey()] ?? {});
  let closedChart = $derived(closedChartsStore.charts.find(c => c.granularity === granularity) ?? null);

  // ancho mínimo para la columna "wks" basado en el texto más largo
  function wksText(wk: number, cons: number): string {
    return cons > 0 ? `${wk} (${cons})` : `${wk}`;
  }
  let wksMinWidth = $derived.by(() => {
    if (!currentData) return '2.5rem';
    let maxLen = 0;
    for (const e of currentData.entries) {
      const peak = currentPeaks[e.entityId];
      if (peak) maxLen = Math.max(maxLen, wksText(peak.weeksOnChart, peak.consecutiveWeeks).length);
    }
    for (const d of currentData.dropouts) {
      const peak = currentPeaks[d.entityId];
      if (peak) maxLen = Math.max(maxLen, String(peak.weeksOnChart).length);
    }
    // 0.55em por carácter (números son más estrechos que ch) + padding
    return maxLen <= 3 ? '2.5rem' : `${maxLen * 0.55 + 0.5}em`;
  });

  async function loadPeriods() {
    periodsLoading = true;
    const signal = periodsFetchCtrl.reset();
    try {
      const res = await api.chartPeriods(granularity, weekStart, signal);
      if (signal.aborted) return;
      periods = res.periods;
      if (periods.length > 0 && !periods.includes(selectedPeriod)) {
        selectedPeriod = periods[0];
      }
    } catch (e) {
      if (isAbortError(e)) return;
      throw e;
    } finally {
      if (!signal.aborted) periodsLoading = false;
    }
  }

  function periodMatchesGranularity(period: string, gran: Granularity): boolean {
    if (gran === 'year') return /^\d{4}$/.test(period);
    if (gran === 'month') return /^\d{4}-\d{2}$/.test(period);
    return /^\d{4}-W\d{2}$/.test(period);
  }



  // peaks en background (no bloquea el render): el endpoint devuelve NDJSON y
  // cada línea se aplica al overlay en cuanto llega, así que las filas van
  // rellenándose de arriba a abajo en vez de saltar todas de golpe al final
  function loadPeaks(key: string, chart: ChartResponse) {
    if (peaksComplete[key]) return;
    const ids = [...chart.entries.map(e => e.entityId), ...chart.dropouts.map(d => d.entityId)];
    if (ids.length === 0) return;

    const signal = peaksFetchCtrl.reset();
    const apply = (peak: ChartPeak) => {
      if (!peaks[key]) peaks[key] = {};
      peaks[key][peak.entityId] = peak;
    };

    api.chartPeaksStream(activeType, granularity, selectedPeriod, weekStart, metric, ids, apply, signal)
      .then(() => { peaksComplete[key] = true; })
      .catch((e) => {
        if (isAbortError(e)) return;
        // stream cortado (proxy que no deja pasar chunked, error a medias):
        // recuperar el set completo por el endpoint batch
        api.chartPeaks(activeType, granularity, selectedPeriod, weekStart, metric, ids)
          .then((all) => {
            for (const [entityId, stats] of Object.entries(all)) apply({ entityId, ...stats });
            peaksComplete[key] = true;
          })
          .catch(() => {});
      });
  }

  async function loadChart() {
    if (!selectedPeriod || !periodMatchesGranularity(selectedPeriod, granularity)) return;
    const key = cacheKey();
    const cached = cache.get(key);
    if (cached) {
      // el chart ya está, pero los peaks pueden haber quedado a medias
      loadPeaks(key, cached);
      return;
    }
    const signal = chartFetchCtrl.reset();
    loading = true;
    try {
      const result = await api.chart(activeType, granularity, selectedPeriod, weekStart, metric, 25, signal);
      if (signal.aborted) return;
      const next = new Map(cache);
      next.set(key, result);
      cache = next;
      loadPeaks(key, result);
    } catch (e) {
      if (isAbortError(e)) return;
      throw e;
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  // --- play recién terminado: parche optimista del periodo ABIERTO ---
  //
  // Un chart es un agregado por periodo, y un periodo cerrado es inmutable: el
  // play de ahora no puede cambiar el chart de la semana pasada. Por eso no se
  // invalida nada (ni '/stats/charts', 1h de TTL, ni mucho menos los peaks, que
  // son el endpoint caro): sólo se retoca la entrada del periodo en curso.
  let lastOptimisticSeq = 0;

  function applyOptimisticPlay(update: PlayUpdate) {
    let next: Map<string, ChartResponse> | null = null;
    // el badge de movimiento se pinta por id de entidad, sin saber de qué chart
    // salió, así que sólo se emite el del chart a la vista: el mismo id puede
    // moverse distinto en la variante por plays y en la de tiempo
    const visibleKey = cacheKey();

    for (const [key, chart] of cache) {
      // clave = `${type}:${granularity}:${period}:${metric}`; ninguna de las
      // cuatro partes contiene ':', así que el split es exacto. Cada entrada se
      // ordena por SU métrica y se compara contra el periodo abierto de SU
      // granularidad, no contra los de la vista actual
      const [type, gran, period, keyMetric] = key.split(':');
      if (period !== computeCurrentPeriod(gran as Granularity, weekStart)) continue;

      const ids = targetIdsFor(update, type as ChartEntityType);
      const patched = applyPlayToChart(chart, ids, update.playedMs, keyMetric as RankingMetric);
      if (patched === chart) continue;

      if (key === visibleKey) {
        statFlashStore.move(rankMoves(chart.entries.map(e => e.entityId), patched.entries.map(e => e.entityId)));
      }
      if (!next) next = new Map(cache);
      next.set(key, patched);
    }

    if (next) cache = next;
  }

  $effect(() => {
    const update = playUpdatesStore.optimistic;
    if (!update || update.seq <= lastOptimisticSeq) return;
    lastOptimisticSeq = update.seq;
    // untrack: applyOptimisticPlay lee y reescribe `cache`, y sin esto el
    // efecto se reengancharía a su propia escritura
    untrack(() => applyOptimisticPlay(update));
  });

  function entityLink(id: string): string {
    if (activeType === 'artists') return `/artist/${id}`;
    if (activeType === 'albums') return `/album/${id}`;
    return `/track/${id}`;
  }

  function isEntityLive(id: string): boolean {
    return nowPlayingStore.isLive(toSingular(activeType), id);
  }

  let currentIndex = $derived(periods.indexOf(selectedPeriod));
  let hasPrev = $derived(currentIndex < periods.length - 1); // periods sorted newest first
  let hasNext = $derived(currentIndex > 0);

  function goPrev() { if (hasPrev) selectedPeriod = periods[currentIndex + 1]; }
  function goNext() { if (hasNext) selectedPeriod = periods[currentIndex - 1]; }

  // calcular rango de fechas natural para el periodo seleccionado
  function periodDateRange(period: string, gran: Granularity, ws: WeekStartOption): string {
    if (gran === 'year') return period;
    if (gran === 'month') {
      if (!/^\d{4}-\d{2}$/.test(period)) return period;
      return formatMonthYear(period + '-01');
    }
    const range = weekDateRange(period, ws);
    if (!range) return period;
    const { start, end } = range;

    const fmt = (d: Date) => formatShortDateUTC(d);
    const y1 = start.getUTCFullYear();
    const y2 = end.getUTCFullYear();
    return y1 !== y2 ? `${fmt(start)}, ${y1} – ${fmt(end)}, ${y2}` : `${fmt(start)} – ${fmt(end)}, ${y1}`;
  }

  let dateRangeLabel = $derived(selectedPeriod ? periodDateRange(selectedPeriod, granularity, weekStart) : '');

  let initialized = false;

  function handleDismissBanner() {
    if (closedChart) {
      closedChartsStore.dismiss(closedChart.granularity);
    }
  }

  function viewClosedChart() {
    if (closedChart) {
      selectedPeriod = closedChart.period;
      handleDismissBanner();
    }
  }

  onMount(() => {
    metric = getRankingMetric();
    weekStart = getWeekStart();
    // leer query params para navegación desde chart-run o peak links
    const params = $page.url.searchParams;
    if (params.get('type')) activeType = params.get('type') as ChartEntityType;
    if (params.get('granularity')) granularity = params.get('granularity') as Granularity;
    // usar periodo de URL si existe, si no calcular el actual
    selectedPeriod = params.get('period') || computeCurrentPeriod(granularity, weekStart);
    initialized = true;
  });

  const CHART_TYPES: ChartEntityType[] = ['tracks', 'albums', 'artists'];
  shortcutStore.registerPageShortcuts(
    [
      { key: '1', description: 'Tracks', category: 'page' },
      { key: '2', description: 'Albums', category: 'page' },
      { key: '3', description: 'Artists', category: 'page' },
      { key: '[', description: 'Previous period', category: 'page' },
      { key: ']', description: 'Next period', category: 'page' },
      { key: 'W', description: 'Weekly', category: 'page' },
      { key: 'M', description: 'Monthly', category: 'page' },
      { key: 'Y', description: 'Yearly', category: 'page' },
    ],
    (e) => {
      if (e.key === '1' || e.key === '2' || e.key === '3') {
        e.preventDefault();
        activeType = CHART_TYPES[+e.key - 1];
        return true;
      }
      if (e.key === '[') { e.preventDefault(); goPrev(); return true; }
      if (e.key === ']') { e.preventDefault(); goNext(); return true; }
      const key = e.key.toLowerCase();
      if (key === 'w') { e.preventDefault(); granularity = 'week'; return true; }
      if (key === 'm') { e.preventDefault(); granularity = 'month'; return true; }
      if (key === 'y') { e.preventDefault(); granularity = 'year'; return true; }
      return false;
    },
  );
  onDestroy(() => shortcutStore.unregisterPageShortcuts());

  // cuando cambia granularidad o weekStart, recalcular periodo actual y cargar periodos
  $effect(() => {
    void granularity;
    void weekStart;
    if (!initialized) return;
    // establecer periodo actual para que el chart cargue inmediatamente
    if (!periodMatchesGranularity(selectedPeriod, granularity)) {
      selectedPeriod = computeCurrentPeriod(granularity, weekStart);
    }
    loadPeriods();
  });

  // cargar chart cuando cambia el periodo o tipo
  $effect(() => {
    void selectedPeriod;
    void activeType;
    void metric;
    // un merge, una colección o unos créditos corregidos cambian a qué entidad cuenta
    // cada play (ver attributionVersion): hay que releer cuando alguien toca uno
    void attributionVersion();
    if (initialized && selectedPeriod) loadChart();
  });

  // sincronizar tipo/granularidad/periodo con la URL
  $effect(() => {
    const t = activeType;
    const g = granularity;
    const p = selectedPeriod;
    if (!initialized) return;
    setQueryParams({ type: t, granularity: g, period: p || null });
  });

  // --- playlist creation ---
  let creatingPlaylist = $state(false);
  let createdPlaylistId = $state<number | null>(null);
  let playlistKey = $state('');

  function chartPlaylistKey() {
    return `${activeType}:${granularity}:${selectedPeriod}`;
  }

  $effect(() => {
    const key = chartPlaylistKey();
    if (key !== playlistKey) {
      createdPlaylistId = null;
      playlistKey = key;
    }
  });

  function singularType(t: ChartEntityType): 'track' | 'album' | 'artist' {
    if (t === 'tracks') return 'track';
    if (t === 'albums') return 'album';
    return 'artist';
  }

  async function createChartPlaylist() {
    if (creatingPlaylist) return;
    creatingPlaylist = true;
    try {
      const result = await api.generatePlaylist({
        strategy: 'chart',
        params: {
          entityType: singularType(activeType),
          granularity,
          period: selectedPeriod,
          weekStart,
          sort: metric,
          limit: 25,
        },
      });
      if ('id' in result) createdPlaylistId = result.libraryPlaylistId ?? result.id;
    } catch { /* silently fail */ }
    finally { creatingPlaylist = false; }
  }
</script>

{#if closedChart}
  <div class="closed-chart-banner">
    <IconChart size={14} />
    <span class="banner-label">{closedChart.label}</span>
    <button class="banner-action" onclick={viewClosedChart}>View</button>
    <button class="banner-dismiss" onclick={handleDismissBanner}>&times;</button>
  </div>
{/if}

<EntityTypePicker value={toSingular(activeType)} onchange={(t) => activeType = toPlural(t)} />

<div class="range-row">
  <div class="period-controls">
    <GranularityPicker value={granularity} onchange={(g) => granularity = g} />

    <div class="period-nav">
      <button class="range-btn period-arrow" disabled={!hasPrev || periodsLoading} onclick={goPrev} title="Previous period">&lsaquo;</button>
      <select class="period-select" bind:value={selectedPeriod} disabled={periodsLoading}>
        {#each periods as p}
          <option value={p}>{p}</option>
        {/each}
      </select>
      <button class="range-btn period-arrow" disabled={!hasNext || periodsLoading} onclick={goNext} title="Next period">&rsaquo;</button>
    </div>

    {#if dateRangeLabel}
      <span class="period-date-label">{dateRangeLabel}</span>
    {/if}
  </div>

  {#if currentData && currentData.entries.length > 0}
    {#if createdPlaylistId}
      <a href="/playlists/{createdPlaylistId}" class="range-btn range-btn--playlist range-btn--ok">
        <IconCheckSmall />
        Created
      </a>
    {:else}
      <button
        class="range-btn range-btn--playlist"
        class:range-btn--busy={creatingPlaylist}
        onclick={createChartPlaylist}
        disabled={creatingPlaylist}
        title="Create Spotify playlist from this chart"
      >
        {#if creatingPlaylist}
          <span class="btn-spinner"></span>
          Creating…
        {:else}
          <IconPlus />
          Playlist
        {/if}
      </button>
    {/if}
  {/if}
</div>

{#if (loading && !currentData) || periodsLoading}
  <div class="loading"><div class="spinner"></div></div>
{:else if currentData && currentData.entries.length > 0}
  <div class="chart-list">
    {#each currentData.entries as entry}
      {@const live = isEntityLive(entry.entityId)}
      {@const peak = currentPeaks[entry.entityId]}
      {@const move = statFlashStore.moveOf(entry.entityId)}
      <a href={entityLink(entry.entityId)} class="chart-item" class:chart-item--live={live} oncontextmenu={openEntityContextMenu({ type: singularType(activeType), id: entry.entityId, name: entry.name, imageUrl: entry.imageUrl, parentArtistId: entry.artistId ?? undefined })}>
        <div class="chart-rank-col">
          <span class="chart-rank" style:color={medalColor(entry.rank)}>{entry.rank}</span>
          <!-- mientras dura, el movimiento en vivo tapa al delta del periodo: es lo que acaba de pasar -->
          {#if move !== null}
            <RankChange rankChange={move} isNew={false} live />
          {:else}
            <RankChange rankChange={entry.rankChange} isNew={entry.isNew && !peak?.isReentry} isReentry={peak?.isReentry ?? false} />
          {/if}
        </div>
        {#if entry.imageUrl}
          <span class="chart-art-wrap">
            <img class="chart-art" class:chart-art--round={activeType === 'artists'} src={entry.imageUrl} alt="" />
            {#if live}<LiveEq round={activeType === 'artists'} />{/if}
          </span>
        {:else}
          <div class="chart-art" class:chart-art--round={activeType === 'artists'}></div>
        {/if}
        <div class="chart-info">
          <div class="chart-name"><span class="chart-name-text">{entry.name}</span><CollectionBadge id={entry.entityId} /></div>
          {#if entry.artists?.length}
            <!-- svelte-ignore node_invalid_placement_ssr -->
            <div class="chart-artists">
              {#each entry.artists as artist, i}<a href="/artist/{artist.id}" class="chart-artist" onclick={(e) => e.stopPropagation()}>{artist.name}</a>{#if i < entry.artists.length - 1}{', '}{/if}{/each}
            </div>
          {:else if entry.artistName}
            <!-- svelte-ignore node_invalid_placement_ssr -->
            <div class="chart-artists"><a href="/artist/{entry.artistId}" class="chart-artist" onclick={(e) => e.stopPropagation()}>{entry.artistName}</a></div>
          {/if}
        </div>
        <div class="chart-stats">
          {#if !peak}
            <div class="chart-stat"><span class="ghost-text"></span><span class="chart-stat-label">peak</span></div>
            {#if granularity === 'week'}
              <div class="chart-stat" style:min-width={wksMinWidth}><span class="ghost-text"></span><span class="chart-stat-label">wks</span></div>
            {/if}
          {:else}
            {#if entry.rank <= peak.peakRank && peak.peakPeriods.includes(selectedPeriod) && peak.timesAtPeak === 1}
              <div class="chart-peak-badge">PEAK</div>
            {:else if peak.timesAtPeak > 1 && peak.peakPeriods.length > 1}
              <div class="chart-stat">
                <PeakSelector peakRank={peak.peakRank} peakPeriods={peak.peakPeriods} onselect={(p) => selectedPeriod = p} />
              </div>
            {:else}
              <button class="chart-stat chart-stat--peak" title="Go to peak chart ({peak.peakPeriod})" onclick={(e) => { e.preventDefault(); e.stopPropagation(); selectedPeriod = peak.peakPeriod; }}>
                <span class="chart-stat-val" style:color={medalColor(peak.peakRank)}>#{peak.peakRank}</span>
                <span class="chart-stat-label">peak</span>
              </button>
            {/if}
            {#if granularity === 'week'}
              <div class="chart-stat" style:min-width={wksMinWidth} title="{peak.weeksOnChart} total, {peak.consecutiveWeeks} consecutive">
                <span class="chart-stat-val">{peak.weeksOnChart}{#if peak.consecutiveWeeks > 0} <span class="chart-stat-total">({peak.consecutiveWeeks})</span>{/if}</span>
                <span class="chart-stat-label">wks</span>
              </div>
            {/if}
          {/if}
        </div>
        <div class="chart-meta">
          <div class="chart-primary" class:stat-flash={statFlashStore.isFlashing(entry.entityId)}>{metric === 'plays' ? `${formatNumber(entry.plays)} plays` : formatDuration(entry.totalMs)}</div>
          <div class="chart-secondary" class:stat-flash={statFlashStore.isFlashing(entry.entityId)}>{metric === 'plays' ? formatDuration(entry.totalMs) : `${formatNumber(entry.plays)} plays`}</div>
        </div>
      </a>
    {/each}
  </div>
{:else if currentData}
  <div class="card" style="text-align: center; color: var(--text-muted); padding: 2rem;">No data for this period.</div>
{/if}

{#if currentData && currentData.dropouts.length > 0}
  <div class="dropouts-section">
    <div class="dropouts-header">Dropped off</div>
    <div class="chart-list">
      {#each currentData.dropouts as d}
        {@const peak = currentPeaks[d.entityId]}
        <a href={entityLink(d.entityId)} class="chart-item chart-item--dropout" oncontextmenu={openEntityContextMenu({ type: singularType(activeType), id: d.entityId, name: d.name, imageUrl: d.imageUrl, parentArtistId: d.artistId ?? undefined })}>
          <div class="chart-rank-col">
            <span class="chart-rank" style:color={medalColor(d.previousRank)}>{d.previousRank}</span>
            <span class="dropout-arrow">OUT</span>
          </div>
          {#if d.imageUrl}
            <img class="chart-art" class:chart-art--round={activeType === 'artists'} src={d.imageUrl} alt="" />
          {:else}
            <div class="chart-art" class:chart-art--round={activeType === 'artists'}></div>
          {/if}
          <div class="chart-info">
            <div class="chart-name"><span class="chart-name-text">{d.name}</span></div>
            {#if d.artists?.length}
              <!-- svelte-ignore node_invalid_placement_ssr -->
              <div class="chart-artists">
                {#each d.artists as artist, i}<a href="/artist/{artist.id}" class="chart-artist" onclick={(e) => e.stopPropagation()}>{artist.name}</a>{#if i < d.artists.length - 1}{', '}{/if}{/each}
              </div>
            {:else if d.artistName}
              <!-- svelte-ignore node_invalid_placement_ssr -->
              <div class="chart-artists"><a href="/artist/{d.artistId}" class="chart-artist" onclick={(e) => e.stopPropagation()}>{d.artistName}</a></div>
            {/if}
          </div>
          <div class="chart-stats">
            {#if !peak}
              <div class="chart-stat"><span class="ghost-text"></span><span class="chart-stat-label">peak</span></div>
              {#if granularity === 'week'}
                <div class="chart-stat" style:min-width={wksMinWidth}><span class="ghost-text"></span><span class="chart-stat-label">wks</span></div>
              {/if}
            {:else}
              <div class="chart-stat" title="Peak rank">
                <span class="chart-stat-val" style:color={medalColor(peak.peakRank)}>#{peak.peakRank}</span>
                <span class="chart-stat-label">peak</span>
              </div>
              {#if granularity === 'week'}
                <div class="chart-stat" style:min-width={wksMinWidth} title="Weeks on chart">
                  <span class="chart-stat-val">{peak.weeksOnChart}</span>
                  <span class="chart-stat-label">wks</span>
                </div>
              {/if}
            {/if}
          </div>
        </a>
      {/each}
    </div>
  </div>
{/if}

<style>
  .closed-chart-banner {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem 1rem;
    border-radius: var(--radius);
    border: 1px solid var(--accent-a25);
    background: var(--accent-a05);
    color: var(--text);
    font-size: var(--fs-md);
  }
  .closed-chart-banner :global(svg) {
    color: var(--accent);
    flex-shrink: 0;
  }
  .banner-label {
    flex: 1;
  }
  .banner-action {
    background: var(--accent);
    color: var(--on-accent);
    border: none;
    border-radius: var(--radius);
    padding: 0.25rem 0.7rem;
    font-size: var(--fs-sm);
    font-weight: 600;
    cursor: pointer;
    transition: background 0.05s;
  }
  .banner-action:hover {
    background: var(--accent-hover);
  }
  .banner-dismiss {
    background: none;
    border: none;
    color: var(--text-muted);
    font-size: var(--fs-lg);
    cursor: pointer;
    padding: 0 0.2rem;
    line-height: 1;
  }
  .banner-dismiss:hover {
    color: var(--text);
  }

  /* granularidad, periodo y fechas: cada grupo trae su hueco interno y la fila el de entre grupos */
  /* los controles ocupan lo que deja el botón de playlist (crecen desde cero, así el botón
     no salta de línea) y él va al final, a la altura de su último renglón */
  .range-row {
    display: flex;
    align-items: flex-end;
    gap: 0.6rem;
  }
  .period-controls {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.6rem;
  }
  .period-nav {
    display: flex;
    align-items: center;
    gap: 0.2rem;
  }
  .period-arrow {
    padding: 0.4rem 0.5rem;
    font-size: var(--fs-lg);
    line-height: 1;
  }
  .period-select {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    padding: 0.4rem 0.6rem;
    border-radius: var(--radius);
    cursor: pointer;
    outline: none;
  }
  /* esta clase gana al anti-zoom de base.css: en táctil, el suelo sin zoom de ios */
  @media (hover: none) {
    .period-select { font-size: var(--fs-input-touch); }
  }
  .period-select:focus {
    border-color: var(--accent);
  }
  .period-date-label {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
  .chart-list {
    background: var(--bg-card);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .chart-item {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.55rem 0.75rem;
    text-decoration: none;
    color: var(--text);
    transition: background 0.05s;
    border-bottom: 1px solid var(--border);
  }
  .chart-item:last-child {
    border-bottom: none;
  }
  .chart-item:hover {
    background: var(--bg-hover);
  }
  /* fila sonando ahora: mismo contenedor verde que en el resto de listas */
  .chart-item--live {
    background: var(--live-bg);
    box-shadow: var(--live-ring);
  }
  .chart-item--live:hover {
    background: var(--live-bg-hover);
  }
  /* filas live contiguas: sin borde compartido ni separador gris entre ellas.
     aqui no hace falta cerrar hueco, las filas del chart ya van pegadas */
  .chart-item--live:has(+ .chart-item--live) {
    box-shadow: var(--live-ring-x), var(--live-ring-top);
    border-bottom-color: transparent;
  }
  .chart-item--live + .chart-item--live {
    box-shadow: var(--live-ring-x), var(--live-ring-bottom);
  }
  .chart-item--live + .chart-item--live:has(+ .chart-item--live) {
    box-shadow: var(--live-ring-x);
  }
  .chart-art-wrap {
    position: relative;
    display: flex;
    flex-shrink: 0;
    line-height: 0;
  }
  .chart-rank-col {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.1rem;
    width: 2.5rem;
    flex-shrink: 0;
  }
  .chart-rank {
    font-variant-numeric: tabular-nums;
    font-size: var(--fs-md);
    font-weight: 700;
    color: var(--text);
  }
  .chart-art {
    width: 40px;
    height: 40px;
    border-radius: var(--radius);
    object-fit: cover;
    flex-shrink: 0;
    background: var(--border);
  }
  .chart-art--round {
    border-radius: 50%;
  }
  .chart-info {
    flex: 1;
    min-width: 0;
  }
  .chart-name {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: var(--fs-md);
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* el nombre va en su propio span: dentro del flex (por el badge de colección) el texto
     suelto se cortaba en seco, sin puntos suspensivos */
  .chart-name-text {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* la línea entera trunca; cada artista es un link inline dentro */
  .chart-artists {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .chart-artist {
    color: inherit;
    text-decoration: none;
  }
  .chart-artist:hover {
    color: var(--accent);
  }
  .chart-stats {
    display: flex;
    gap: 0.4rem;
    flex-shrink: 0;
  }
  .chart-stat {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.05rem;
    min-width: 2.5rem;
    height: 2.2rem;
  }
  /* la cifra y su consecutiva entre paréntesis, con el hueco de la fila */
  .chart-stat-val {
    display: flex;
    align-items: baseline;
    gap: 0.4em;
    font-variant-numeric: tabular-nums;
    font-size: var(--fs-md);
    font-weight: 700;
    color: var(--text);
    line-height: 1.1;
  }
  .chart-stat-label {
    font-size: var(--fs-2xs);
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: var(--track-tight);
  }
  .chart-stat-total {
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--text-muted);
  }
  .chart-stat--peak {
    background: none;
    border: none;
    cursor: pointer;
    padding: 0;
    border-radius: var(--radius);
    transition: background 0.05s;
  }
  .chart-stat--peak:hover {
    background: var(--accent-a10);
  }
  .chart-stat--peak .chart-stat-val {
    color: var(--accent);
  }
  .chart-peak-badge {
    font-size: var(--fs-2xs);
    font-weight: 700;
    letter-spacing: var(--track);
    color: var(--gold);
    background: color-mix(in srgb, var(--gold) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--gold) 30%, transparent);
    padding: 0;
    border-radius: var(--radius);
    min-width: 2.5rem;
    width: 2.5rem;
    height: 2.2rem;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .chart-meta {
    text-align: right;
    flex-shrink: 0;
  }
  .chart-primary {
    font-size: var(--fs-md);
    font-weight: 500;
  }
  .chart-secondary {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
  .dropouts-section {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .dropouts-header {
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: var(--track);
  }
  .chart-item--dropout {
    opacity: 0.55;
  }
  .chart-item--dropout:hover {
    opacity: 1;
  }
  .dropout-arrow {
    font-size: var(--fs-2xs);
    font-weight: 700;
    color: var(--danger);
    letter-spacing: var(--track-tight);
  }
  @media (max-width: 640px) {
    .period-date-label {
      display: none;
    }
  }
  /* móvil: con seis columnas en una línea el nombre se quedaba en ~70px. el pico y las
     semanas bajan a un segundo renglón bajo nombre y artistas, en línea ("#1 PEAK  25
     WKS"); nombre y cifras siguen emparejados arriba. no se pierde ninguna */
  @media (max-width: 768px) {
    .chart-item {
      display: grid;
      grid-template-columns: auto auto minmax(0, 1fr) auto;
      grid-template-areas:
        'rank art info  meta'
        'rank art stats stats';
      column-gap: 0.6rem;
      row-gap: 0.2rem;
      padding: 0.5rem;
    }
    .chart-rank-col {
      grid-area: rank;
      width: 2rem;
    }
    .chart-art-wrap,
    .chart-item > .chart-art {
      grid-area: art;
    }
    .chart-info {
      grid-area: info;
    }
    .chart-meta {
      grid-area: meta;
    }
    .chart-stats {
      grid-area: stats;
      gap: 0.75rem;
    }
    .chart-stat,
    .chart-stat :global(.peak-trigger) {
      flex-direction: row;
      align-items: baseline;
      gap: 0.25rem;
      height: auto;
      min-width: 0;
    }
    .chart-stat-val,
    .chart-stat :global(.peak-val) {
      font-size: var(--fs-sm);
    }
    .chart-peak-badge {
      width: auto;
      min-width: 0;
      height: auto;
      padding: 0 0.35rem;
    }
  }
</style>
