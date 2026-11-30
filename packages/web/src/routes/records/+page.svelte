<script lang="ts">
  import { isAbortError } from '$lib/utils/errors';
  import { onMount, onDestroy } from 'svelte';
  import { page } from '$app/stores';
  import { get } from 'svelte/store';
  import { nextFrame, waitForElement } from '$lib/utils/dom';
  import { api, createFetchController, getRankingMetric, getWeekStart, getRecordsUnique, type TrackRecords, type AlbumRecords, type ArtistRecordsData, type RankingMetric, type WeekStartOption, type RecordEntry, type MonthCountEntry } from '$lib/api';
  import { collectionsStore } from '$lib/stores/collections.svelte';
  import { creditsModal } from '$lib/stores/credits-modal.svelte';
  import { formatDuration, formatNumber, formatShortDate } from '$lib/utils/format';
  import { urlEnumParam } from '$lib/utils/query-state.svelte';
  import TrackItem from '$lib/components/TrackItem.svelte';
  import IconCheckSmall from '$lib/icons/IconCheckSmall.svelte';
  import IconPlus from '$lib/icons/IconPlus.svelte';
  import EntityTypePicker, { toPlural, toSingular } from '$lib/components/EntityTypePicker.svelte';
  import type { EntityContext } from '$lib/utils/entity-context';
  import { shortcutStore } from '$lib/stores/keyboard-shortcuts.svelte';

  type TabType = 'tracks' | 'albums' | 'artists';
  type TabData = TrackRecords | AlbumRecords | ArtistRecordsData;

  let metric = $state<RankingMetric>('time');
  let weekStart = $state<WeekStartOption>('monday');
  let unique = $state(true);
  const tab = urlEnumParam<TabType>('tab', ['tracks', 'albums', 'artists'], 'tracks');
  let loadingTab = $state<string | null>(null);

  let cache = $state<Map<string, TabData>>(new Map());

  // el param se llama tabId, no tab: `tab` es el urlEnumParam del scope de arriba
  function cacheKey(tabId: string) {
    return `${weekStart}:${metric}:${unique}:${tabId}`;
  }

  let currentData = $derived(cache.get(cacheKey(tab.value)) ?? null);
  let loading = $derived(loadingTab === tab.value);

  const fetchCtrl = createFetchController();

  // #<clave de lista> en la URL: los accolades de los detalles enlazan a su
  // sección. Se consume una sola vez, tras la primera carga que la pinta (si
  // el hash apunta a una sección de otra pestaña, espera a que se cargue esa)
  const SECTION_HIGHLIGHT_MS = 2000;
  let pendingSection: string | null = get(page).url.hash.slice(1) || null;
  let focusedSection = $state<string | null>(null);

  async function revealSection() {
    const key = pendingSection;
    if (!key) return;
    const el = await waitForElement(`#${CSS.escape(key)}`);
    if (!el) return;
    pendingSection = null;
    focusedSection = key;
    // dejar que el navegador termine el scroll de la navegación antes de posicionar
    await nextFrame();
    await nextFrame();
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setTimeout(() => { if (focusedSection === key) focusedSection = null; }, SECTION_HIGHLIGHT_MS);
  }

  async function loadTab(tabId: TabType) {
    const key = cacheKey(tabId);
    if (cache.has(key)) return;
    const signal = fetchCtrl.reset();
    loadingTab = tabId;
    try {
      const result = await api.records(weekStart, metric, tabId, unique, signal);
      if (signal.aborted) return;
      const data = result[tabId];
      if (data) {
        const next = new Map(cache);
        next.set(key, data as TabData);
        cache = next;
      }
    } catch (e) {
      if (isAbortError(e)) return;
      throw e;
    } finally {
      if (!signal.aborted) loadingTab = null;
    }
  }

  onMount(() => {
    metric = getRankingMetric();
    weekStart = getWeekStart();
    unique = getRecordsUnique();
  });

  const REC_TABS: TabType[] = ['tracks', 'albums', 'artists'];
  shortcutStore.registerPageShortcuts(
    [
      { key: '1', description: 'Tracks', category: 'page' },
      { key: '2', description: 'Albums', category: 'page' },
      { key: '3', description: 'Artists', category: 'page' },
    ],
    (e) => {
      if (e.key === '1' || e.key === '2' || e.key === '3') {
        e.preventDefault();
        tab.value = REC_TABS[+e.key - 1];
        return true;
      }
      return false;
    },
  );
  onDestroy(() => shortcutStore.unregisterPageShortcuts());

  $effect(() => {
    void metric;
    void weekStart;
    void unique;
    // una colección cambia a qué entidad se atribuyen los plays de sus miembros, o
    // sea todo ranking de álbum: hay que releer cuando alguien toca una
    void collectionsStore.changeVersion;
    // unos créditos corregidos cambian a qué artista cuenta cada play
    void creditsModal.changeVersion;
    void loadTab(tab.value).then(revealSection);
  });

  function entityLink(type: string, id: string): string {
    if (type === 'artists') return `/artist/${id}`;
    if (type === 'albums') return `/album/${id}`;
    return `/track/${id}`;
  }

  function formatValue(val: number, label: string): string {
    if (label === 'weeks') return `${val} wk${val !== 1 ? 's' : ''}`;
    if (label === 'playlists') return `${val} playlist${val !== 1 ? 's' : ''}`;
    if (label === 'months') return `${val} mo${val !== 1 ? 's' : ''}`;
    if (label === 'tracks') return `${val} track${val !== 1 ? 's' : ''}`;
    if (label === 'shows') return `${val} show${val !== 1 ? 's' : ''}`;
    if (label === 'days') return `${formatNumber(val)} day${val !== 1 ? 's' : ''}`;
    if (label === 'count') return `${val} record${val !== 1 ? 's' : ''}`;
    if (label === 'percent') return `${val.toFixed(1)}%`;
    if (label === 'avgRank') return `avg #${val.toFixed(1)}`;
    if (label === 'plays' || metric === 'plays') return `${formatNumber(val)} plays`;
    return formatDuration(val);
  }

  // "2024-01" → "Jan 2024"
  function formatMonth(yyyymm: string): string {
    const [y, m] = yyyymm.split('-');
    const d = new Date(Date.UTC(Number(y), Number(m) - 1, 1));
    return d.toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' });
  }

  // "YYYY-MM-DDTHH:MM:SSZ" → "Jan 5, 2024"
  function fmtDate(iso?: string | null): string {
    if (!iso) return '';
    return formatShortDate(iso);
  }

  // --- playlist creation from records ---
  let creatingPlaylist = $state<string | null>(null);
  let createdPlaylists = $state<Map<string, number>>(new Map());

  function singularTab(t: TabType): 'track' | 'album' | 'artist' {
    if (t === 'tracks') return 'track';
    if (t === 'albums') return 'album';
    return 'artist';
  }

  function recordPlaylistStateKey(recordKey: string): string {
    return `${tab.value}:${weekStart}:${metric}:${recordKey}`;
  }

  async function createRecordPlaylist(recordKey: string) {
    if (creatingPlaylist) return;
    const stateKey = recordPlaylistStateKey(recordKey);
    creatingPlaylist = stateKey;
    try {
      const result = await api.generatePlaylist({
        strategy: 'record',
        params: {
          recordKey,
          entityType: singularTab(tab.value),
          weekStart,
          sort: metric,
          limit: 50,
        },
      });
      if ('id' in result) {
        createdPlaylists = new Map(createdPlaylists).set(stateKey, result.libraryPlaylistId ?? result.id);
      }
    } catch {
      // silently fail
    } finally {
      creatingPlaylist = null;
    }
  }
</script>

<div class="records-tabs">
  <EntityTypePicker value={toSingular(tab.value)} onchange={(t) => tab.value = toPlural(t)} variant="pills" />
</div>

{#if loading && !currentData}
  <div class="loading"><div class="spinner"></div></div>
{:else if currentData}
  <!-- ============ snippets ============ -->

  {#snippet sectionHeader(title: string, recordKey: string)}
    {@const stateKey = recordPlaylistStateKey(recordKey)}
    <div class="record-header">
      <h3 class="record-title">{title}</h3>
      {#if createdPlaylists.has(stateKey)}
        <a href="/playlists/{createdPlaylists.get(stateKey)}" class="playlist-btn playlist-btn--ok">
          <IconCheckSmall />
          Created
        </a>
      {:else}
        <button
          class="playlist-btn"
          class:playlist-btn--busy={creatingPlaylist === stateKey}
          onclick={() => createRecordPlaylist(recordKey)}
          disabled={!!creatingPlaylist}
          title="Create Spotify playlist"
        >
          {#if creatingPlaylist === stateKey}
            <span class="btn-spinner"></span>
            Creating…
          {:else}
            <IconPlus />
            Playlist
          {/if}
        </button>
      {/if}
    </div>
  {/snippet}

  {#snippet recordList(title: string, items: RecordEntry[], valueType: string, recordKey: string)}
    {#if items.length > 0}
      <div class="record-section" id={recordKey} class:record-section--focused={focusedSection === recordKey}>
        {@render sectionHeader(title, recordKey)}
        <div class="record-list">
          {#each items as item, i}
            <TrackItem
              rank={i + 1}
              imageUrl={item.imageUrl}
              imageHref={entityLink(tab.value, item.entityId)}
              imageRound={tab.value === 'artists'}
              name={item.name}
              nameHref={entityLink(tab.value, item.entityId)}
              entity={{ type: singularTab(tab.value), id: item.entityId, name: item.name, imageUrl: item.imageUrl, parentArtistId: item.artistId } as EntityContext}
              compact
            >
              {#snippet subtitle()}
                {#if item.artistName}
                  {#if item.artistId}
                    <a href="/artist/{item.artistId}" class="artist-link">{item.artistName}</a>
                  {:else}
                    {item.artistName}
                  {/if}
                {/if}
              {/snippet}
              {#snippet meta()}
                <div class="record-value">
                  <span class="record-val">{formatValue(item.value, valueType)}</span>
                  {#if item.week === 'active'}
                    <span class="record-active">active</span>
                  {:else if item.week}
                    <a href="/charts?type={tab.value}&granularity=week&period={item.week}" class="record-week">{item.week}</a>
                  {:else if item.finishes?.length}
                    <span class="record-week" title={item.finishes.map(f => `${f.year} #${f.rank}`).join(' · ')}>{item.finishes.length} years</span>
                  {:else if item.albumRanks?.length}
                    <span class="record-week" title={item.albumRanks.map(a => `${a.name} #${a.rank}`).join(' · ')}>{item.albumRanks.length} albums</span>
                  {/if}
                </div>
              {/snippet}
            </TrackItem>
          {/each}
        </div>
      </div>
    {/if}
  {/snippet}

  {#snippet datedList(title: string, items: RecordEntry[], dateLabel: string, valueType: string, recordKey: string)}
    {#if items.length > 0}
      <div class="record-section" id={recordKey} class:record-section--focused={focusedSection === recordKey}>
        {@render sectionHeader(title, recordKey)}
        <div class="record-list">
          {#each items as item, i}
            <TrackItem
              rank={i + 1}
              imageUrl={item.imageUrl}
              imageHref={entityLink(tab.value, item.entityId)}
              imageRound={tab.value === 'artists'}
              name={item.name}
              nameHref={entityLink(tab.value, item.entityId)}
              entity={{ type: singularTab(tab.value), id: item.entityId, name: item.name, imageUrl: item.imageUrl, parentArtistId: item.artistId } as EntityContext}
              compact
            >
              {#snippet subtitle()}
                {#if item.artistName}
                  {#if item.artistId}
                    <a href="/artist/{item.artistId}" class="artist-link">{item.artistName}</a>
                  {:else}
                    {item.artistName}
                  {/if}
                {/if}
              {/snippet}
              {#snippet meta()}
                <div class="record-value">
                  <span class="record-val">{formatValue(item.value, valueType)}</span>
                  {#if item.date}
                    <span class="record-week">{dateLabel} {fmtDate(item.date)}</span>
                  {/if}
                </div>
              {/snippet}
            </TrackItem>
          {/each}
        </div>
      </div>
    {/if}
  {/snippet}

  {#snippet gapList(title: string, items: RecordEntry[], recordKey: string)}
    {#if items.length > 0}
      <div class="record-section" id={recordKey} class:record-section--focused={focusedSection === recordKey}>
        {@render sectionHeader(title, recordKey)}
        <div class="record-list">
          {#each items as item, i}
            <TrackItem
              rank={i + 1}
              imageUrl={item.imageUrl}
              imageHref={entityLink(tab.value, item.entityId)}
              imageRound={tab.value === 'artists'}
              name={item.name}
              nameHref={entityLink(tab.value, item.entityId)}
              entity={{ type: singularTab(tab.value), id: item.entityId, name: item.name, imageUrl: item.imageUrl, parentArtistId: item.artistId } as EntityContext}
              compact
            >
              {#snippet subtitle()}
                {#if item.artistName}
                  {#if item.artistId}
                    <a href="/artist/{item.artistId}" class="artist-link">{item.artistName}</a>
                  {:else}
                    {item.artistName}
                  {/if}
                {/if}
              {/snippet}
              {#snippet meta()}
                <div class="record-value">
                  <span class="record-val">{formatValue(item.value, 'days')}</span>
                  {#if item.ongoing}
                    <span class="record-active">ongoing · since {fmtDate(item.date)}</span>
                  {:else if item.date && item.endDate}
                    <span class="record-week">{fmtDate(item.date)} → {fmtDate(item.endDate)}</span>
                  {:else if item.date}
                    <span class="record-week">{fmtDate(item.date)}</span>
                  {/if}
                </div>
              {/snippet}
            </TrackItem>
          {/each}
        </div>
      </div>
    {/if}
  {/snippet}

  {#snippet chartRunList(title: string, items: RecordEntry[], recordKey: string)}
    {#if items.length > 0}
      <div class="record-section" id={recordKey} class:record-section--focused={focusedSection === recordKey}>
        {@render sectionHeader(title, recordKey)}
        <div class="record-list">
          {#each items as item, i}
            <TrackItem
              rank={i + 1}
              imageUrl={item.imageUrl}
              imageHref={entityLink(tab.value, item.entityId)}
              imageRound={tab.value === 'artists'}
              name={item.name}
              nameHref={entityLink(tab.value, item.entityId)}
              entity={{ type: singularTab(tab.value), id: item.entityId, name: item.name, imageUrl: item.imageUrl, parentArtistId: item.artistId } as EntityContext}
              compact
            >
              {#snippet subtitle()}
                {#if item.artistName}
                  {#if item.artistId}
                    <a href="/artist/{item.artistId}" class="artist-link">{item.artistName}</a>
                  {:else}
                    {item.artistName}
                  {/if}
                {/if}
              {/snippet}
              {#snippet meta()}
                <div class="record-value">
                  <span class="record-val">{formatValue(item.value, 'weeks')}</span>
                  {#if item.ongoing}
                    <span class="record-active">active · since <a href="/charts?type={tab.value}&granularity=week&period={item.date}" class="record-week">{item.date}</a></span>
                  {:else if item.date && item.endDate}
                    <span class="record-week"><a href="/charts?type={tab.value}&granularity=week&period={item.date}">{item.date}</a>→<a href="/charts?type={tab.value}&granularity=week&period={item.endDate}">{item.endDate}</a></span>
                  {/if}
                </div>
              {/snippet}
            </TrackItem>
          {/each}
        </div>
      </div>
    {/if}
  {/snippet}

  {#snippet bubblingList(title: string, items: RecordEntry[], recordKey: string)}
    {#if items.length > 0}
      <div class="record-section" id={recordKey} class:record-section--focused={focusedSection === recordKey}>
        {@render sectionHeader(title, recordKey)}
        <div class="record-list">
          {#each items as item, i}
            <TrackItem
              rank={i + 1}
              imageUrl={item.imageUrl}
              imageHref={entityLink(tab.value, item.entityId)}
              imageRound={tab.value === 'artists'}
              name={item.name}
              nameHref={entityLink(tab.value, item.entityId)}
              entity={{ type: singularTab(tab.value), id: item.entityId, name: item.name, imageUrl: item.imageUrl, parentArtistId: item.artistId } as EntityContext}
              compact
            >
              {#snippet subtitle()}
                {#if item.artistName}
                  {#if item.artistId}
                    <a href="/artist/{item.artistId}" class="artist-link">{item.artistName}</a>
                  {:else}
                    {item.artistName}
                  {/if}
                {/if}
              {/snippet}
              {#snippet meta()}
                <div class="record-value">
                  <span class="record-val">{formatValue(item.value, 'total')}</span>
                  {#if item.peakRank && item.week}
                    <span class="record-week">peaked #{item.peakRank} · <a href="/charts?type={tab.value}&granularity=week&period={item.week}">{item.week}</a></span>
                  {/if}
                </div>
              {/snippet}
            </TrackItem>
          {/each}
        </div>
      </div>
    {/if}
  {/snippet}

  {#snippet oneHitList(title: string, items: RecordEntry[], recordKey: string)}
    {#if items.length > 0}
      <div class="record-section" id={recordKey} class:record-section--focused={focusedSection === recordKey}>
        {@render sectionHeader(title, recordKey)}
        <div class="record-list">
          {#each items as item, i}
            <TrackItem
              rank={i + 1}
              imageUrl={item.imageUrl}
              imageHref={entityLink(tab.value, item.entityId)}
              imageRound={tab.value === 'artists'}
              name={item.name}
              nameHref={entityLink(tab.value, item.entityId)}
              entity={{ type: singularTab(tab.value), id: item.entityId, name: item.name, imageUrl: item.imageUrl, parentArtistId: item.artistId } as EntityContext}
              compact
            >
              {#snippet subtitle()}
                {#if item.secondaryLabel}
                  <span class="hit-track">“{item.secondaryLabel}”</span>
                {/if}
                {#if item.artistName}
                  {#if item.artistId}
                    · <a href="/artist/{item.artistId}" class="artist-link">{item.artistName}</a>
                  {:else}
                    · {item.artistName}
                  {/if}
                {/if}
              {/snippet}
              {#snippet meta()}
                <div class="record-value">
                  <span class="record-val">{formatValue(item.value, 'plays')}</span>
                </div>
              {/snippet}
            </TrackItem>
          {/each}
        </div>
      </div>
    {/if}
  {/snippet}


  {#snippet monthList(title: string, items: MonthCountEntry[], entityLabel: string)}
    {#if items.length > 0}
      <div class="record-section">
        <h3 class="record-title">{title}</h3>
        <div class="record-list">
          {#each items as item, i}
            <TrackItem
              rank={i + 1}
              imageUrl={null}
              name={formatMonth(item.month)}
              compact
            >
              {#snippet cover()}
                {#if item.covers && item.covers.length > 0}
                  <div class="month-collage month-collage--{Math.min(item.covers.length, 4)}">
                    {#each item.covers.slice(0, 4) as url}
                      <img src={url} alt="" loading="lazy" />
                    {/each}
                  </div>
                {:else}
                  <div class="track-art"></div>
                {/if}
              {/snippet}
              {#snippet meta()}
                <div class="record-value">
                  <span class="record-val">{formatNumber(item.count)} {entityLabel}</span>
                  <a href="/charts?type={tab.value}&granularity=month&period={item.month}" class="record-week">{item.month}</a>
                </div>
              {/snippet}
            </TrackItem>
          {/each}
        </div>
      </div>
    {/if}
  {/snippet}

  {#snippet artistRecordList(title: string, items: { artistId: string; name: string; imageUrl: string | null; count: number }[], recordKey: string)}
    {#if items.length > 0}
      <div class="record-section" id={recordKey} class:record-section--focused={focusedSection === recordKey}>
        {@render sectionHeader(title, recordKey)}
        <div class="record-list">
          {#each items as item, i}
            <TrackItem
              href="/artist/{item.artistId}"
              rank={i + 1}
              imageUrl={item.imageUrl}
              imageRound
              name={item.name}
              entity={{ type: 'artist', id: item.artistId, name: item.name, imageUrl: item.imageUrl } as EntityContext}
              compact
            >
              {#snippet meta()}
                <div class="record-value">
                  <span class="record-val">{item.count}</span>
                </div>
              {/snippet}
            </TrackItem>
          {/each}
        </div>
      </div>
    {/if}
  {/snippet}

  <!-- ============ sections ============ -->
  {@const artistData = ('mostNo1Tracks' in currentData) ? currentData as ArtistRecordsData : null}
  {@const trackData = ('mostHeardLive' in currentData) ? currentData as TrackRecords : null}

  {@const hasAllTime =
    currentData.peakWeekPlays.length > 0 ||
    currentData.dominance.length > 0 ||
    currentData.mostWeeksAtNo1.length > 0 ||
    (currentData.inMostPlaylists?.length ?? 0) > 0 ||
    currentData.mostAccolades.length > 0 ||
    (artistData ? (artistData.mostNo1Tracks.length + artistData.mostNo1Albums.length) > 0 : false) ||
    (artistData?.averageAlbumRank?.length ?? 0) > 0}
  {@const hasLongevity =
    currentData.mostWeeksInTop5.length > 0 ||
    currentData.longestChartRun.length > 0 ||
    (currentData.averageYearFinish?.length ?? 0) > 0}
  {@const hasDiscovery =
    currentData.biggestDebuts.length > 0 ||
    currentData.latestDiscoveries.length > 0}
  <!-- `?.` en las listas de directo, no sólo en el payload: una respuesta cacheada
       en el cliente por una versión anterior no trae las claves nuevas -->
  {@const hasOther =
    currentData.bubblingUnder.length > 0 ||
    currentData.longestGap.length > 0 ||
    currentData.goldenOldies.length > 0 ||
    currentData.mostUniquePerMonth.length > 0 ||
    (artistData ? (artistData.mostDistinctTracks.length + artistData.oneHitWonders.length) > 0 : false) ||
    (artistData?.mostConcerts?.length ?? 0) > 0 ||
    (trackData?.mostHeardLive?.length ?? 0) > 0}

  {#if hasAllTime}
    <section class="record-group">
      <h2 class="record-group-title">All-time bests</h2>
      <div class="record-group-items">
        {@render recordList('Peak week', currentData.peakWeekPlays, 'peak', 'peakWeekPlays')}
        {@render recordList('Dominance', currentData.dominance, 'percent', 'dominance')}
        {@render recordList('Most weeks at #1', currentData.mostWeeksAtNo1, 'weeks', 'mostWeeksAtNo1')}
        {@render recordList('In most playlists', currentData.inMostPlaylists, 'playlists', 'inMostPlaylists')}
        {@render recordList('Most records', currentData.mostAccolades, 'count', 'mostAccolades')}
        {#if artistData}
          {@render artistRecordList('Most #1 tracks', artistData.mostNo1Tracks, 'mostNo1Tracks')}
          {@render artistRecordList('Most #1 albums', artistData.mostNo1Albums, 'mostNo1Albums')}
          <!-- `??`: una respuesta cacheada por la versión anterior no trae la clave -->
          {@render recordList('Highest average album rank', artistData.averageAlbumRank ?? [], 'avgRank', 'averageAlbumRank')}
        {/if}
      </div>
    </section>
  {/if}

  {#if hasLongevity}
    <section class="record-group">
      <h2 class="record-group-title">Longevity</h2>
      <div class="record-group-items">
        {@render recordList('Most weeks in the charts', currentData.mostWeeksInTop5, 'weeks', 'mostWeeksInTop5')}
        {@render chartRunList('Longest chart run', currentData.longestChartRun, 'longestChartRun')}
        <!-- `??`: una respuesta cacheada por la versión anterior no trae la clave -->
        {@render recordList('Highest average year-end finish', currentData.averageYearFinish ?? [], 'avgRank', 'averageYearFinish')}
      </div>
    </section>
  {/if}

  {#if hasDiscovery}
    <section class="record-group">
      <h2 class="record-group-title">Discovery</h2>
      <div class="record-group-items">
        {@render recordList('Biggest debuts', currentData.biggestDebuts, 'debut', 'biggestDebuts')}
        {@render datedList('Latest discoveries', currentData.latestDiscoveries, 'first heard', 'plays', 'latestDiscoveries')}
      </div>
    </section>
  {/if}

  {#if hasOther}
    <section class="record-group">
      <h2 class="record-group-title">Other records</h2>
      <div class="record-group-items">
        {@render bubblingList('Bubbling under', currentData.bubblingUnder, 'bubblingUnder')}
        {@render gapList('Longest gap between plays', currentData.longestGap, 'longestGap')}
        {@render datedList('Golden oldies', currentData.goldenOldies, 'last heard', 'plays', 'goldenOldies')}
        {@render monthList(`Months with most ${tab.value}`, currentData.mostUniquePerMonth, tab.value)}
        {#if artistData}
          {@render recordList('Most distinct tracks played', artistData.mostDistinctTracks, 'tracks', 'mostDistinctTracks')}
          {@render oneHitList('One-hit wonders', artistData.oneHitWonders, 'oneHitWonders')}
        {/if}
        <!-- los de directo no salen del historial sino del log de conciertos: sólo
             tienen datos cuando hay bolos registrados, y el de temas necesita además
             setlist. Van aquí y no en un grupo propio: dos listas que casi siempre
             están vacías no sostienen una cabecera -->
        {#if artistData?.mostConcerts}
          {@render recordList('Most times seen live', artistData.mostConcerts, 'shows', 'mostConcerts')}
        {/if}
        {#if trackData?.mostHeardLive}
          {@render recordList('Heard live most times', trackData.mostHeardLive, 'shows', 'mostHeardLive')}
        {/if}
      </div>
    </section>
  {/if}
{/if}

<style>
  /* un grupo es su etiqueta y sus records; el hueco entre grupos lo pone la página */
  .record-group {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .record-group-items {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }

  /* jerarquía de la app: el grupo es una etiqueta (mono diminuta, muted) y cada
     record un título de sección (mono mayúsculas, como .section-title) */
  .record-group-title {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    text-transform: uppercase;
    letter-spacing: var(--track-wide);
    color: var(--text-muted);
    font-weight: 600;
    border-bottom: 1px solid var(--border);
    padding-bottom: 0.3rem;
  }

  .record-section {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    scroll-margin-top: 1rem;
  }
  /* llegada por ancla desde un accolade: un flash sobre la lista, como el del
     item enfocado en /top */
  .record-section--focused .record-list {
    animation: record-section-flash 1.8s ease-out;
  }
  @keyframes record-section-flash {
    0%   { box-shadow: 0 0 0 1px var(--accent-a40), 0 0 0 4px var(--accent-a15); }
    100% { box-shadow: 0 0 0 1px transparent, 0 0 0 4px transparent; }
  }
  .record-header {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  /* el título crece y deja el botón de playlist al final de la cabecera */
  .record-title {
    flex: 1 1 auto;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: var(--fs-md);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: var(--track);
    color: var(--text);
  }
  .record-list {
    background: var(--bg-card);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .record-list :global(.track-item) {
    border-bottom: 1px solid var(--border);
    border-radius: 0;
  }
  .record-list :global(.track-item:last-child) { border-bottom: none; }

  .record-value {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    flex-shrink: 0;
    gap: 0.1rem;
  }
  .record-val {
    font-variant-numeric: tabular-nums;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--accent);
  }
  .record-week {
    font-size: var(--fs-xs);
    color: var(--text-muted);
    text-decoration: none;
  }
  .record-week:hover, .record-week a:hover { color: var(--accent); }
  .record-week a { color: inherit; text-decoration: none; }
  .record-active {
    font-size: var(--fs-2xs);
    font-weight: 600;
    color: var(--accent);
    text-transform: uppercase;
    letter-spacing: var(--track-tight);
  }

  .hit-track {
    font-style: italic;
  }

  /* collage de covers para los records mensuales (tracks, álbumes, artistas del mes) */
  .month-collage {
    width: 36px;
    height: 36px;
    border-radius: var(--radius);
    overflow: hidden;
    flex-shrink: 0;
    background: var(--border);
    display: grid;
    gap: 1px;
  }
  .month-collage img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .month-collage--1 { grid-template-columns: 1fr; grid-template-rows: 1fr; }
  .month-collage--2 { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr; }
  .month-collage--3 { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
  .month-collage--3 img:first-child { grid-column: 1 / span 2; }
  .month-collage--4 { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
</style>
