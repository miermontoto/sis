<script lang="ts">
  import { untrack } from 'svelte';
  import { errorMessage } from '$lib/utils/errors';
  import { api, getRankingMetric, type MergeSuggestion, type AlbumMergePreview, type AlbumMergeMatch, type RemergePreviewPair, type RemergeConfidence } from '$lib/api';
  import MergeImpactBar from '$lib/components/MergeImpactBar.svelte';
  import ModalTabs from '$lib/components/ModalTabs.svelte';
  import { RELATION_TABS } from '$lib/utils/relation-tabs';
  import { CANDIDATE_LIMIT, indexCandidates, searchCandidates, suggestCandidates } from '$lib/utils/candidate-search';
  import { mergeModal } from '$lib/stores/merge-modal.svelte';

  type EntityType = 'album' | 'artist' | 'track';

  let {
    show = $bindable(false),
    entityType,
    target,
    parentId,
    existingMerges = [],
    initialStep,
    onMerged = () => {},
    onRelate,
  }: {
    show: boolean;
    entityType: EntityType;
    target: { id: string; name: string; imageUrl: string | null };
    parentId?: string;
    existingMerges?: { id: string; ruleId: number; name: string; imageUrl: string | null }[];
    initialStep?: 'select' | 'remerge';
    onMerged?: () => void;
    /** salta al modal de relaciones soft con el mismo target. Dado, la cabecera crece
     *  una tira de pestañas y los dos modales se leen como uno (sólo artistas: un
     *  álbum o un tema no se "relaciona"). */
    onRelate?: () => void;
  } = $props();

  const LABELS: Record<EntityType, { title: string; canonical: string; placeholder: string; verb: string; empty: string; noSuggested: string; round: boolean }> = {
    album:  { title: 'Manage album merges',  canonical: 'Canonical album',  placeholder: 'Filter albums...',  verb: 'album',  empty: 'No other albums found for its artists',  noSuggested: 'No close matches — type to search',           round: false },
    artist: { title: 'Manage artist merges', canonical: 'Canonical artist', placeholder: 'Search all artists...', verb: 'artist', empty: 'No other artists with plays available', noSuggested: 'No close matches — type to search all artists', round: true  },
    track:  { title: 'Manage track merges',  canonical: 'Canonical track',  placeholder: 'Filter tracks...',  verb: 'track',  empty: 'No other tracks found for its artists',  noSuggested: 'No close matches — type to search',           round: false },
  };

  let labels = $derived(LABELS[entityType]);

  // raw: el pool son miles de filas que sólo se reemplazan enteras, y con $state a secas
  // cada lectura de name/plays dentro del índice, el filtro y el sort pasaba por un proxy
  let suggestions = $state.raw<MergeSuggestion[]>([]);
  let selected = $state<Set<string>>(new Set());
  let loading = $state(false);
  let merging = $state(false);
  let error = $state('');
  let searchQuery = $state('');

  // track matching step (albums only)
  let step = $state<'select' | 'tracks' | 'remerge'>('select');
  // raw: el preview de un álbum grande son cientos de temas que sólo se reemplazan enteros
  let trackPreview = $state.raw<AlbumMergePreview | null>(null);
  let trackMatches = $state<Map<string, string>>(new Map());
  let loadingPreview = $state(false);

  // remerge step (auto-merge tracks from already-merged albums)
  // raw + `remergeOff` aparte: marcar una casilla no reescribe el array (con miles de pares
  // un clic rehacía el mapa de nombres, los filtros y todo el each)
  let remergePairs = $state.raw<RemergePreviewPair[]>([]);
  let remergeOff = $state<Set<number>>(new Set());
  let remergeLoading = $state(false);
  let remergeApplying = $state(false);

  let existingIds = $derived(new Set(existingMerges.map(m => m.id)));

  let showOnlySimilar = $derived(entityType === 'artist');

  // el índice (nombre normalizado + parecido con el target) se rehace sólo con un pool
  // nuevo o con otro nombre: el padre pinta un objeto `target` nuevo en cada recarga del
  // detalle, y depender del objeto lo recalculaba entero sobre ~10k artistas
  let canonicalId = $derived(target.id);
  let canonicalName = $derived(target.name);
  let index = $derived(indexCandidates(suggestions, canonicalName));
  // el pool sale del servidor sin excluir nada (así es una sola entrada de cache para
  // todas las fichas): el target y lo ya mergeado se quitan aquí
  let pool = $derived(index.filter(c => c.item.id !== canonicalId && !existingIds.has(c.item.id)));
  let matches = $derived(searchQuery.length > 0 ? searchCandidates(pool, searchQuery) : suggestCandidates(pool, showOnlySimilar));
  let visible = $derived(matches.slice(0, CANDIDATE_LIMIT));

  // para el step de tracks: número de matches activos
  let activeTrackPairs = $derived(trackMatches.size);
  let activeRemergePairs = $derived(remergePairs.length - remergeOff.size);

  // pares a crear en cada step, para el preview de impacto en el ranking
  let selectionPairs = $derived([...selected].map(sourceId => ({ sourceId, targetId: target.id })));
  let trackStepPairs = $derived([...trackMatches.entries()].map(([sourceId, targetId]) => ({ sourceId, targetId })));
  let remergeChecked = $derived(remergePairs.filter((_, i) => !remergeOff.has(i)));
  let remergeSelectedPairs = $derived(remergeChecked.map(p => ({ sourceId: p.sourceTrack.id, targetId: p.targetTrack.id })));

  // nombres conocidos por el modal, para el resumen de impacto. Cada fuente se indexa por
  // separado y sólo cuando cambia ella: el pool son miles de filas y no debe rehacerse al
  // marcar una casilla de otro paso
  const toNames = (rows: readonly { id: string; name: string }[]) => new Map(rows.map(r => [r.id, r.name] as const));
  let poolNames = $derived(toNames(suggestions));
  let previewNames = $derived(toNames([...(trackPreview?.source.tracks ?? []), ...(trackPreview?.target.tracks ?? [])]));
  let remergeNames = $derived(toNames(remergePairs.flatMap(p => [p.sourceTrack, p.targetTrack])));
  const impactNameOf = (id: string) =>
    (id === target.id ? target.name : null) ?? poolNames.get(id) ?? previewNames.get(id) ?? remergeNames.get(id) ?? null;

  // helpers para el step de tracks: por id en vez de buscar en el array por cada fila
  // (un álbum de cientos de temas hacía O(n²) en cada casilla marcada)
  let targetTrackById = $derived(new Map((trackPreview?.target.tracks ?? []).map(t => [t.id, t] as const)));
  // el primer match de cada fuente es el que inicializa trackMatches y el que restaura el toggle
  let autoMatchBySource = $derived(trackPreview
    ? trackPreview.matches.reduce((m, x) => m.has(x.sourceTrackId) ? m : m.set(x.sourceTrackId, x), new Map<string, AlbumMergeMatch>())
    : new Map<string, AlbumMergeMatch>());

  function getTargetTrackForSource(sourceId: string) {
    const targetId = trackMatches.get(sourceId);
    return targetId ? targetTrackById.get(targetId) : undefined;
  }

  function getMatchConfidence(sourceId: string): AlbumMergeMatch['confidence'] | null {
    if (!trackMatches.has(sourceId)) return null;
    return autoMatchBySource.get(sourceId)?.confidence ?? 'name';
  }

  // '#' posición dentro del álbum, '~' nombres parecidos, '=' mismo tema con distintos créditos
  const CONFIDENCE_BADGES: Record<RemergeConfidence, { symbol: string; title: string }> = {
    position: { symbol: '#', title: 'Matched by track position' },
    name:     { symbol: '~', title: 'Matched by name similarity' },
    duplicate:{ symbol: '=', title: 'Same track, different credits' },
  };

  function formatDuration(ms: number) {
    const m = Math.floor(ms / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  function close() {
    show = false;
    error = '';
    selected = new Set();
    searchQuery = '';
    step = 'select';
    trackPreview = null;
    trackMatches = new Map();
    remergePairs = [];
    remergeOff = new Set();
    remergeLoading = false;
    remergeApplying = false;
  }

  async function loadSuggestions() {
    loading = true;
    try {
      // el target pone en el pool a todos sus artistas (créditos corregidos incluidos); el
      // pool de artistas no depende de él y sigue siendo una sola entrada de cache
      const opts = entityType === 'artist' ? {} : { parent: parentId, target: target.id };
      // sin pares no calcula nada: avisa para que el primer candidato que se marque tenga
      // su impacto al momento. Si falla, ese clic lo vuelve a pedir
      api.mergeImpact(entityType, [], getRankingMetric()).catch(() => {});
      const all = await api.mergeSuggestions(entityType, opts);
      console.log('[merge] got', all.length, 'suggestions for', entityType, opts);
      suggestions = all;
    } catch (e) {
      console.error('[merge] error loading suggestions:', e);
      suggestions = [];
    } finally {
      loading = false;
    }
  }

  function toggleSelection(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selected = next;
  }

  function toggleRemerge(i: number) {
    const next = new Set(remergeOff);
    if (!next.delete(i)) next.add(i);
    remergeOff = next;
  }

  function toggleTrackMatch(sourceId: string) {
    const next = new Map(trackMatches);
    if (next.has(sourceId)) next.delete(sourceId);
    else {
      const original = autoMatchBySource.get(sourceId);
      if (original) next.set(sourceId, original.targetTrackId);
    }
    trackMatches = next;
  }

  async function goToTrackStep() {
    if (entityType !== 'album' || selected.size !== 1) return;
    const sourceId = [...selected][0];
    loadingPreview = true;
    error = '';
    try {
      trackPreview = await api.albumMergePreview(sourceId, target.id);
      // inicializar matches activos desde auto-matches
      const initial = new Map<string, string>();
      for (const m of trackPreview.matches) {
        initial.set(m.sourceTrackId, m.targetTrackId);
      }
      trackMatches = initial;
      step = 'tracks';
    } catch (e) {
      error = errorMessage(e, 'Error loading track preview');
    } finally {
      loadingPreview = false;
    }
  }

  function goBackToSelect() {
    step = 'select';
    trackPreview = null;
    trackMatches = new Map();
    error = '';
  }

  async function loadRemergePreview() {
    remergeLoading = true;
    error = '';
    try {
      // botón explícito de scan: pedimos datos frescos, no el cache
      const preview = await api.albumRemergePreview(target.id, new AbortController().signal);
      remergePairs = preview.pairs;
      remergeOff = new Set();
      step = 'remerge';
    } catch (e) {
      error = errorMessage(e, 'Error loading remerge preview');
    } finally {
      remergeLoading = false;
    }
  }

  async function applyRemerge() {
    const checkedPairs = remergeChecked;
    if (checkedPairs.length === 0) return;
    remergeApplying = true;
    error = '';
    try {
      await api.batchMergeTracks(checkedPairs.map(p => ({
        sourceTrackId: p.sourceTrack.id,
        targetTrackId: p.targetTrack.id,
      })));
      mergeModal.notifyChange();
      onMerged();
      close();
    } catch (e) {
      error = errorMessage(e, 'Error merging tracks');
    } finally {
      remergeApplying = false;
    }
  }

  function goBackFromRemerge() {
    step = 'select';
    remergePairs = [];
    remergeOff = new Set();
    error = '';
  }

  async function doMerge() {
    if (selected.size === 0) return;
    merging = true;
    error = '';
    try {
      if (entityType === 'album' && step === 'tracks' && selected.size === 1) {
        const sourceId = [...selected][0];
        const pairs = [...trackMatches.entries()].map(([src, tgt]) => ({ sourceTrackId: src, targetTrackId: tgt }));
        await api.mergeAlbum(sourceId, target.id, pairs);
      } else {
        for (const sourceId of selected) {
          await api.createMerge(entityType, sourceId, target.id);
        }
      }
      mergeModal.notifyChange();
      onMerged();
      close();
    } catch (e) {
      error = errorMessage(e, 'Error creating merge');
    } finally {
      merging = false;
    }
  }

  async function doUnmerge(ruleId: number) {
    try {
      await api.deleteMerge(ruleId);
      mergeModal.notifyChange();
      onMerged();
    } catch (e) {
      error = errorMessage(e, 'Error removing merge');
    }
  }

  // promueve un merged a canónico: invierte la dirección repuntando el grupo entero
  let swappingId = $state<string | null>(null);
  async function doSwap(sourceId: string) {
    swappingId = sourceId;
    error = '';
    try {
      await api.makeCanonical(entityType, sourceId);
      mergeModal.notifyChange();
      onMerged();
      close();
    } catch (e) {
      error = errorMessage(e, 'Error swapping merge direction');
    } finally {
      swappingId = null;
    }
  }

  // para album con 1 selección: el botón dice "Next: Match tracks"
  let showTrackStep = $derived(entityType === 'album' && selected.size === 1 && step === 'select');

  // el pool se recarga al abrir y cuando cambia lo que lo define: el target y lo ya
  // mergeado (un unmerge con el modal abierto devuelve esa entidad al pool del servidor).
  // Las cargas van en untrack: leen estado que ellas mismas escriben, y sin él el efecto
  // se volvía a disparar con cada objeto `target` nuevo del padre
  let loadKey = $derived(show ? `${entityType}:${canonicalId}:${parentId ?? ''}:${[...existingIds].join(',')}` : '');
  $effect(() => {
    if (loadKey) untrack(() => loadSuggestions());
  });
  $effect(() => {
    if (show && initialStep === 'remerge' && entityType === 'album') untrack(() => loadRemergePreview());
  });
</script>

{#if show}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="merge-overlay" onmousedown={(e) => { if (e.target === e.currentTarget) close(); }}>
    <div class="merge-modal" class:merge-modal--wide={step === 'tracks' || step === 'remerge'}>
      <div class="merge-header">
        <h3>{step === 'tracks' ? 'Match tracks' : step === 'remerge' ? 'Auto-merge tracks' : onRelate ? 'Relations' : labels.title}</h3>
        <button class="merge-close" onclick={close}>&times;</button>
      </div>
      {#if onRelate && step === 'select'}
        <ModalTabs tabs={RELATION_TABS} active="merge" onselect={() => onRelate()} />
      {/if}

      {#if step === 'select'}
        <!-- STEP 1: seleccionar source(s) -->
        <div class="merge-target">
          {#if target.imageUrl}
            <img class="merge-thumb" class:merge-thumb--round={labels.round} src={target.imageUrl} alt="" />
          {:else}
            <div class="merge-thumb" class:merge-thumb--round={labels.round} class:merge-thumb--empty={true}></div>
          {/if}
          <div class="merge-target-info">
            <div class="merge-target-name">{target.name}</div>
            <div class="merge-target-label">{labels.canonical}</div>
          </div>
        </div>

        {#if error}
          <div class="merge-error">{error}</div>
        {/if}

        {#if existingMerges.length > 0}
          <div class="merge-section-title">Currently merged</div>
          <div class="merge-list merge-list--existing">
            {#each existingMerges as merge}
              <div class="merge-item merge-item--existing">
                {#if merge.imageUrl}
                  <img class="merge-thumb-sm" class:merge-thumb-sm--round={labels.round} src={merge.imageUrl} alt="" />
                {:else}
                  <div class="merge-thumb-sm" class:merge-thumb-sm--round={labels.round} class:merge-thumb--empty={true}></div>
                {/if}
                <div class="merge-item-info">
                  <div class="merge-item-name">{merge.name}</div>
                </div>
                <button
                  class="merge-swap"
                  title="Make this the canonical {labels.verb} instead"
                  disabled={swappingId === merge.id}
                  onclick={() => doSwap(merge.id)}
                >⇅</button>
                <button class="merge-unmerge" title="Unmerge" onclick={() => doUnmerge(merge.ruleId)}>&times;</button>
              </div>
            {/each}
          </div>
        {/if}

        <!-- el scan no depende de haber mergeado álbumes: un álbum suelto puede tener
             duplicados del mismo tema entre sus propias pistas -->
        {#if entityType === 'album'}
          <div class="merge-inset">
            <button class="merge-remerge-btn" onclick={loadRemergePreview} disabled={remergeLoading}>
              {remergeLoading ? 'Scanning...' : 'Scan for duplicate tracks'}
            </button>
          </div>
        {/if}

        {#if loading}
          <div class="merge-loading"><div class="spinner"></div></div>
        {:else if pool.length > 0}
          <div class="merge-section-title">{searchQuery.length > 0 ? 'Search results' : (showOnlySimilar ? 'Suggested matches' : 'Available to merge')}</div>
          <div class="merge-inset">
            <input
              class="merge-search"
              type="text"
              placeholder={labels.placeholder}
              bind:value={searchQuery}
              autocomplete="off"
              spellcheck="false"
            />
          </div>
          {#if matches.length === 0}
            <div class="merge-empty">
              {searchQuery.length > 0 ? 'No matches found' : labels.noSuggested}
            </div>
          {/if}
          <div class="merge-list">
            {#each visible as item (item.id)}
              <button
                class="merge-item"
                class:merge-item--selected={selected.has(item.id)}
                disabled={merging}
                onclick={() => toggleSelection(item.id)}
              >
                <div class="merge-check" class:merge-check--active={selected.has(item.id)}>
                  {#if selected.has(item.id)}&#10003;{/if}
                </div>
                {#if item.image_url}
                  <img class="merge-thumb-sm" class:merge-thumb-sm--round={labels.round} src={item.image_url} alt="" loading="lazy" />
                {:else}
                  <div class="merge-thumb-sm" class:merge-thumb-sm--round={labels.round} class:merge-thumb--empty={true}></div>
                {/if}
                <div class="merge-item-info">
                  <div class="merge-item-name">{item.name}</div>
                  <div class="merge-item-plays">{item.plays} plays</div>
                </div>
              </button>
            {/each}
            {#if matches.length > visible.length}
              <div class="merge-more">{matches.length - visible.length} more — type to narrow down</div>
            {/if}
          </div>

          {#if selected.size > 0}
            <div class="merge-footer">
              <MergeImpactBar {entityType} pairs={selectionPairs} nameOf={impactNameOf} />
              {#if showTrackStep}
                <button class="merge-confirm" disabled={loadingPreview} onclick={goToTrackStep}>
                  {loadingPreview ? 'Loading...' : 'Next: Match tracks'}
                </button>
              {:else}
                <button class="merge-confirm" disabled={merging} onclick={doMerge}>
                  {merging ? 'Merging...' : `Merge ${selected.size} ${labels.verb}${selected.size > 1 ? 's' : ''}`}
                </button>
              {/if}
            </div>
          {/if}
        {:else if !loading && existingMerges.length === 0}
          <div class="merge-empty">{labels.empty}</div>
        {/if}

      {:else if step === 'tracks' && trackPreview}
        <!-- STEP 2: match tracks -->
        <div class="merge-albums-header">
          <div class="merge-album-badge merge-album-badge--source">
            {#if trackPreview.source.imageUrl}
              <img class="merge-thumb-xs" src={trackPreview.source.imageUrl} alt="" />
            {/if}
            <span class="merge-album-name">{trackPreview.source.name}</span>
            <span class="merge-badge-arrow">&rarr;</span>
          </div>
          <div class="merge-album-badge merge-album-badge--target">
            {#if trackPreview.target.imageUrl}
              <img class="merge-thumb-xs" src={trackPreview.target.imageUrl} alt="" />
            {/if}
            <span class="merge-album-name">{trackPreview.target.name}</span>
          </div>
        </div>

        {#if error}
          <div class="merge-error">{error}</div>
        {/if}

        <div class="merge-section-title">Track matches ({activeTrackPairs} of {trackPreview.source.tracks.length})</div>

        <div class="merge-list">
          {#each trackPreview.source.tracks as sourceTrack (sourceTrack.id)}
            {@const targetTrack = getTargetTrackForSource(sourceTrack.id)}
            {@const confidence = getMatchConfidence(sourceTrack.id)}
            {@const isMatched = trackMatches.has(sourceTrack.id)}
            {@const hasAutoMatch = autoMatchBySource.has(sourceTrack.id)}
            <button
              class="track-pair"
              class:track-pair--matched={isMatched}
              class:track-pair--unmatched={!isMatched && hasAutoMatch}
              disabled={!hasAutoMatch}
              onclick={() => toggleTrackMatch(sourceTrack.id)}
            >
              <div class="merge-check" class:merge-check--active={isMatched}>
                {#if isMatched}&#10003;{/if}
              </div>
              <div class="track-pair-content">
                <div class="track-pair-source">
                  <span class="track-num">{sourceTrack.trackNumber ?? '?'}</span>
                  <span class="track-name">{sourceTrack.name}</span>
                  <span class="track-duration">{formatDuration(sourceTrack.durationMs)}</span>
                </div>
                {#if targetTrack && isMatched}
                  <div class="track-pair-arrow">&darr;</div>
                  <div class="track-pair-target">
                    <span class="track-num">{targetTrack.trackNumber ?? '?'}</span>
                    <span class="track-name">{targetTrack.name}</span>
                    <span class="track-duration">{formatDuration(targetTrack.durationMs)}</span>
                    {#if confidence}
                      <span class="track-confidence" class:track-confidence--position={confidence === 'position'}>
                        {confidence === 'position' ? '#' : '~'}
                      </span>
                    {/if}
                  </div>
                {:else if !hasAutoMatch}
                  <div class="track-pair-no-match">No match found</div>
                {/if}
              </div>
            </button>
          {/each}
        </div>

        <div class="merge-footer">
          <MergeImpactBar entityType="track" pairs={trackStepPairs} nameOf={impactNameOf} />
          <div class="merge-footer-row">
            <button class="merge-back" onclick={goBackToSelect}>&larr; Back</button>
            <button class="merge-confirm" disabled={merging} onclick={doMerge}>
              {merging ? 'Merging...' : `Merge album${activeTrackPairs > 0 ? ` + ${activeTrackPairs} tracks` : ''}`}
            </button>
          </div>
        </div>

      {:else if step === 'remerge'}
        {#if error}
          <div class="merge-error">{error}</div>
        {/if}

        {#if remergeLoading}
          <div class="merge-loading"><div class="spinner"></div></div>
        {:else if remergePairs.length === 0}
          <div class="merge-empty">No duplicate or unmerged tracks found.</div>
        {:else}
          <div class="merge-section-title">Track matches ({activeRemergePairs} of {remergePairs.length})</div>
          <div class="merge-list">
            {#each remergePairs as pair, i}
              {@const checked = !remergeOff.has(i)}
              <button
                class="track-pair"
                class:track-pair--matched={checked}
                onclick={() => toggleRemerge(i)}
              >
                <div class="merge-check-slot">
                  <div class="merge-check" class:merge-check--active={checked}>
                    {#if checked}&#10003;{/if}
                  </div>
                </div>
                <div class="track-pair-content">
                  <div class="track-pair-source">
                    <span class="track-name">{pair.sourceTrack.name}</span>
                    <span class="track-album-hint">{pair.sourceAlbumName}</span>
                  </div>
                  <div class="track-pair-arrow">&darr;</div>
                  <div class="track-pair-target">
                    <span class="track-name">{pair.targetTrack.name}</span>
                    <span
                      class="track-confidence"
                      class:track-confidence--position={pair.confidence === 'position'}
                      class:track-confidence--duplicate={pair.confidence === 'duplicate'}
                      title={CONFIDENCE_BADGES[pair.confidence].title}
                    >
                      {CONFIDENCE_BADGES[pair.confidence].symbol}
                    </span>
                  </div>
                </div>
              </button>
            {/each}
          </div>

          <div class="merge-footer">
            <MergeImpactBar entityType="track" pairs={remergeSelectedPairs} nameOf={impactNameOf} />
            <div class="merge-footer-row">
              <button class="merge-back" onclick={goBackFromRemerge}>&larr; Back</button>
              <button class="merge-confirm" disabled={remergeApplying || activeRemergePairs === 0} onclick={applyRemerge}>
                {remergeApplying ? 'Merging...' : `Merge ${activeRemergePairs} tracks`}
              </button>
            </div>
          </div>
        {/if}
      {/if}
    </div>
  </div>
{/if}

<style>
  .merge-overlay {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    z-index: 200;
    display: flex;
    justify-content: center;
    padding-top: 12vh;
    backdrop-filter: blur(4px);
  }

  .merge-modal {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    width: 440px;
    max-width: calc(100% - 2rem);
    max-height: 75vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    align-self: flex-start;
    transition: width 0.15s ease;
  }

  .merge-modal--wide {
    width: 520px;
  }

  .merge-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1rem 1.25rem;
    border-bottom: 1px solid var(--border);
  }

  .merge-header h3 {
    font-size: var(--fs-base);
    font-weight: 600;
  }

  .merge-close {
    background: none;
    border: none;
    color: var(--text-muted);
    font-size: var(--fs-xl);
    cursor: pointer;
    padding: 0;
    line-height: 1;
  }

  .merge-target {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 1rem 1.25rem;
    border-bottom: 1px solid var(--border);
    background: var(--fg-a03);
  }

  .merge-thumb {
    width: 48px;
    height: 48px;
    border-radius: var(--radius);
    object-fit: cover;
    flex-shrink: 0;
  }
  .merge-thumb--round { border-radius: 50%; }

  .merge-thumb-sm {
    width: 36px;
    height: 36px;
    border-radius: var(--radius);
    object-fit: cover;
    flex-shrink: 0;
  }
  .merge-thumb-sm--round { border-radius: 50%; }

  .merge-thumb--empty {
    background: var(--border);
  }

  .merge-thumb-xs {
    width: 24px;
    height: 24px;
    border-radius: 3px;
    object-fit: cover;
    flex-shrink: 0;
  }

  .merge-target-name {
    font-weight: 500;
    font-size: var(--fs-md);
  }

  .merge-target-label {
    font-size: var(--fs-sm);
    color: var(--accent);
  }

  .merge-target-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
  }

  .merge-error {
    padding: 0.75rem 1.25rem;
    color: var(--danger);
    font-size: var(--fs-md);
    background: var(--danger-a10);
  }

  .merge-section-title {
    padding: 0.5rem 1.25rem 0.25rem;
    font-size: var(--fs-xs);
    text-transform: uppercase;
    letter-spacing: var(--track-wide);
    color: var(--text-muted);
  }

  /* un control suelto entre secciones, con el sangrado lateral del modal */
  .merge-inset {
    padding: 0.4rem 1.25rem;
  }
  .merge-search {
    width: 100%;
    padding: 0.45rem 0.7rem;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    font-size: var(--fs-md);
    font-family: var(--font-sans);
    outline: none;
  }
  .merge-search::placeholder { color: var(--text-muted); }
  .merge-search:focus { border-color: var(--accent); }

  .merge-loading, .merge-empty {
    padding: 2rem;
    text-align: center;
    color: var(--text-muted);
    font-size: var(--fs-md);
  }

  .merge-list {
    overflow-y: auto;
    flex: 1;
  }

  .merge-more {
    padding: 0.5rem 1.25rem 0.75rem;
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }

  .merge-list--existing {
    flex: none;
    max-height: 30%;
  }

  .merge-item {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    width: 100%;
    padding: 0.5rem 1.25rem;
    border: none;
    background: transparent;
    color: var(--text);
    cursor: pointer;
    text-align: left;
    font-family: var(--font-sans);
    transition: background 0.05s;
  }

  .merge-item:hover:not(:disabled) { background: var(--bg-hover); }
  .merge-item--selected { background: var(--accent-a10); }
  .merge-item--existing { cursor: default; opacity: 0.9; }

  .merge-check {
    width: 18px;
    height: 18px;
    border: 2px solid var(--border);
    border-radius: var(--radius);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: var(--fs-xs);
    flex-shrink: 0;
    transition: border-color 0.05s, background 0.05s;
  }

  .merge-check--active {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--on-accent);
    font-weight: 700;
  }

  .merge-item-info {
    flex: 1;
    min-width: 0;
  }

  .merge-item-name {
    font-size: var(--fs-md);
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .merge-item-plays {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }

  .merge-unmerge {
    background: none;
    border: none;
    color: var(--text-muted);
    font-size: var(--fs-lg);
    cursor: pointer;
    padding: 0.2rem 0.4rem;
    border-radius: var(--radius);
    line-height: 1;
    flex-shrink: 0;
  }

  .merge-unmerge:hover { color: var(--danger); }

  .merge-swap {
    background: none;
    border: none;
    color: var(--text-muted);
    font-size: var(--fs-md);
    cursor: pointer;
    padding: 0.2rem 0.3rem;
    border-radius: var(--radius);
    line-height: 1;
    flex-shrink: 0;
  }
  .merge-swap:hover:not(:disabled) { color: var(--accent); }
  .merge-swap:disabled { opacity: 0.4; cursor: wait; }

  /* impacto y botones apilados */
  .merge-footer {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    padding: 0.75rem 1.25rem;
    border-top: 1px solid var(--border);
  }

  .merge-footer-row {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }

  .merge-back {
    padding: 0.6rem 1rem;
    background: transparent;
    color: var(--text-muted);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    font-size: var(--fs-md);
    cursor: pointer;
    font-family: var(--font-sans);
    white-space: nowrap;
  }
  .merge-back:hover { color: var(--text); border-color: var(--text-muted); }

  .merge-confirm {
    flex: 1;
    padding: 0.6rem;
    background: var(--accent);
    color: var(--on-accent);
    border: none;
    border-radius: var(--radius);
    font-weight: 600;
    font-size: var(--fs-md);
    cursor: pointer;
    transition: opacity 0.05s;
  }

  /* suelto en el pie (sin fila de botones) conserva su ancho de contenido */
  .merge-footer > .merge-confirm { align-self: flex-start; }
  .merge-confirm:hover:not(:disabled) { opacity: 0.9; }
  .merge-confirm:disabled { opacity: 0.5; cursor: wait; }

  /* --- track matching step --- */

  .merge-albums-header {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding: 0.75rem 1.25rem;
    border-bottom: 1px solid var(--border);
    background: var(--fg-a03);
  }

  .merge-album-badge {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: var(--fs-sm);
    min-width: 0;
  }

  .merge-album-badge--source { color: var(--text-muted); }
  .merge-album-badge--target { color: var(--accent); }

  .merge-album-name {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-weight: 500;
  }

  .merge-badge-arrow {
    flex-shrink: 0;
    color: var(--text-muted);
    font-size: var(--fs-sm);
  }

  .track-pair {
    /* listas largas (álbumes de artistas muy escuchados): lo que está fuera de la vista
       no se maqueta ni se pinta */
    content-visibility: auto;
    contain-intrinsic-size: auto 3.2rem;
    display: flex;
    align-items: flex-start;
    gap: 0.6rem;
    width: 100%;
    padding: 0.5rem 1.25rem;
    border: none;
    background: transparent;
    color: var(--text);
    cursor: pointer;
    text-align: left;
    font-family: var(--font-sans);
    transition: background 0.05s;
  }

  .track-pair:hover:not(:disabled) { background: var(--bg-hover); }
  .track-pair:disabled { cursor: default; opacity: 0.5; }
  .track-pair--matched { background: var(--accent-a05); }
  .track-pair--unmatched { opacity: 0.7; }

  /* la casilla centrada en el primer renglón del par: su ranura mide una línea del texto */
  .merge-check-slot {
    display: flex;
    align-items: center;
    height: 1lh;
    font-size: var(--fs-sm);
    flex-shrink: 0;
  }

  .track-pair-content {
    flex: 1;
    min-width: 0;
  }

  .track-pair-source, .track-pair-target {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: var(--fs-sm);
  }

  .track-pair-target {
    color: var(--accent);
    font-size: var(--fs-sm);
  }

  .track-pair-arrow {
    font-size: var(--fs-xs);
    color: var(--text-muted);
    padding-left: 1.4rem;
    line-height: 1;
  }

  .track-pair-no-match {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    padding-left: 1.4rem;
    font-style: italic;
  }

  .track-num {
    color: var(--text-muted);
    font-size: var(--fs-sm);
    min-width: 1.2rem;
    text-align: right;
    flex-shrink: 0;
  }

  .track-name {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .track-duration {
    color: var(--text-muted);
    font-size: var(--fs-sm);
    flex-shrink: 0;
  }

  .track-confidence {
    font-size: var(--fs-xs);
    padding: 0.05rem 0.3rem;
    border-radius: 3px;
    background: var(--fg-a08);
    color: var(--text-muted);
    flex-shrink: 0;
  }

  .track-confidence--position {
    background: var(--accent-a15);
    color: var(--accent);
  }

  .track-confidence--duplicate {
    background: color-mix(in srgb, var(--warning) 15%, transparent);
    color: var(--warning);
  }

  .merge-remerge-btn {
    display: block;
    width: 100%;
    padding: 0.4rem 0.7rem;
    background: transparent;
    border: 1px dashed var(--border);
    border-radius: var(--radius);
    color: var(--text-muted);
    font-size: var(--fs-sm);
    font-family: inherit;
    cursor: pointer;
    transition: border-color 0.05s, color 0.05s;
  }
  .merge-remerge-btn:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent);
  }
  .merge-remerge-btn:disabled {
    opacity: 0.5;
    cursor: wait;
  }

  .track-album-hint {
    font-size: var(--fs-xs);
    color: var(--text-muted);
    max-width: 10rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
