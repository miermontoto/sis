<script lang="ts">
  // generador Favourites: el usuario elige y ordena sus favoritos (temas, álbumes o
  // artistas) de un mes, un año o una década, leído por lanzamiento (`released`, ver
  // shared/music-spans) o por escucha (rango custom de días), y lo saca como póster png
  // o como playlist. Los candidatos son su top de ese periodo; el buscador cubre lo que
  // no esté. Cada lista (tipo × lectura × periodo) se guarda en la cuenta y sale en el
  // perfil (/u/:id): montar los favoritos de varios años no obliga a acabar uno antes de
  // mirar otro, y la lista es la misma en todos los dispositivos
  import { onMount, untrack } from 'svelte';
  import { api, createFetchController, getFavouritesDefaultRank, getRankingMetric, type MeResponse, type RankingMetric } from '$lib/api';
  import { parseSpan, spanKey, spanAs, shiftSpan, spanDates, isFavouriteBasis, DECADE_YEARS, FAVOURITES_MAX_ITEMS, type FavouriteBasis, type MusicSpan, type SpanGranularity } from '@sis/shared';
  import EntityTypePicker, { toPlural } from '$lib/components/EntityTypePicker.svelte';
  import LibraryPicker from '$lib/components/LibraryPicker.svelte';
  import MetricMeta from '$lib/components/MetricMeta.svelte';
  import { downloadCanvasPng } from '$lib/canvas-export';
  import { isAbortError, errorMessage } from '$lib/utils/errors';
  import { formatDuration, formatNumber, getLocalizedMonthNames } from '$lib/utils/format';
  import { fromTopItem, type LibraryItem, type TopItem } from '$lib/utils/library-items';
  import { FAVOURITE_NOUNS, basisLine as basisLineOf, defaultRankLabel, favouritesTitle, spanLabel, spanPhrase } from '$lib/utils/favourites';
  import type { EntityType } from '$lib/utils/entity-context';
  import { renderPoster } from './poster-canvas';

  type Basis = FavouriteBasis;
  type ListRef = { tab: EntityType; basis: Basis; span: MusicSpan };

  // el mayor es también el tope de la estrategia de playlist (PLAYLIST_PICKS_MAX en la api)
  const PICK_SIZES = [5, 10, 20, 25, FAVOURITES_MAX_ITEMS] as const;
  const DEFAULT_SIZE = 10;
  // el backend topa el limit de /stats/top-* en 200 (routes/stats/_shared.ts)
  const CANDIDATE_LIMIT = 200;
  const MIN_YEAR = 1900;
  // por debajo de este desplazamiento el gesto cuenta como toque, no arrastre
  const DRAG_THRESHOLD_PX = 5;
  const EXPORT_SCALE = 2;
  const MIN_RENDER_SCALE = 2;
  const STORAGE_PREFIX = 'sis:favourites';
  const CONFIG_KEY = `${STORAGE_PREFIX}:config`;
  // cada edición se guarda tras esta pausa (varios clicks seguidos son un solo PUT); cambiar
  // de lista o salir de la página guarda la pendiente sin esperar
  const SAVE_DEBOUNCE_MS = 600;
  const MISSING_SCOPES = 'missing_scopes';

  const GRANULARITIES: { value: SpanGranularity; label: string }[] = [
    { value: 'month', label: 'Month' },
    { value: 'year', label: 'Year' },
    { value: 'decade', label: 'Decade' },
  ];
  const BASES: { value: Basis; label: string; title: string }[] = [
    { value: 'released', label: 'Released', title: 'Music that came out in this period, ranked over all your listening' },
    { value: 'listened', label: 'Listened', title: 'What you played during this period, whenever it came out' },
  ];
  // un artista no tiene "sus temas de este periodo" que mandar a spotify sin inventarlos
  const PLAYLIST_TYPES = new Set<EntityType>(['track', 'album']);
  const TOP_FETCHERS = { tracks: api.topTracks, albums: api.topAlbums, artists: api.topArtists };

  const today = new Date();
  // el periodo en curso en mes: de él salen los de año y década para no ofrecer futuros
  const CURRENT: MusicSpan = { granularity: 'month', year: today.getFullYear(), month: today.getMonth() + 1 };
  const YEARS = Array.from({ length: CURRENT.year - MIN_YEAR + 1 }, (_, i) => CURRENT.year - i);
  const CURRENT_DECADE = CURRENT.year - (CURRENT.year % DECADE_YEARS);
  const DECADES = Array.from({ length: (CURRENT_DECADE - MIN_YEAR) / DECADE_YEARS + 1 }, (_, i) => CURRENT_DECADE - i * DECADE_YEARS);
  const MONTH_NAMES = getLocalizedMonthNames();

  // ssr está apagado: la configuración se lee al arrancar el componente y no en onMount,
  // que si no el primer efecto pediría los candidatos de los valores por defecto. Un
  // enlace a una lista (?type&by&span, el de los accolades del hero) manda sobre lo
  // recordado en localStorage
  function readConfig(): { tab: EntityType; basis: Basis; span: MusicSpan; size: number } {
    const fallback = { tab: 'album' as EntityType, basis: 'released' as Basis, span: spanAs(CURRENT, 'year'), size: DEFAULT_SIZE };
    try {
      const query = new URLSearchParams(location.search);
      const stored = JSON.parse(localStorage.getItem(CONFIG_KEY) ?? 'null');
      const raw = query.has('span') ? { ...stored, tab: query.get('type'), basis: query.get('by'), span: query.get('span') } : stored;
      const span = parseSpan(raw?.span);
      return {
        tab: isEntityType(raw?.tab) ? raw.tab : fallback.tab,
        basis: isFavouriteBasis(raw?.basis) ? raw.basis : fallback.basis,
        span: span && !isFuture(span) && span.year >= MIN_YEAR ? span : fallback.span,
        size: PICK_SIZES.find((n) => n === raw?.size) ?? fallback.size,
      };
    } catch {
      return fallback;
    }
  }

  const isEntityType = (v: unknown): v is EntityType => v === 'track' || v === 'album' || v === 'artist';

  // las listas vivieron unas horas sólo en localStorage (`sis:favourites:<tipo>:<lectura>:
  // <periodo>`, 2026-11-27): se suben una vez, salvo que la cuenta ya tenga esa lista (otro
  // dispositivo llegó antes, y su versión manda), y se borran de aquí
  async function migrateLocalLists() {
    const legacy = Object.keys(localStorage).flatMap((key) => {
      const [, , tab, basis, spanKeyText] = key.split(':');
      const parsed = parseSpan(spanKeyText);
      return key.startsWith(`${STORAGE_PREFIX}:`) && isEntityType(tab) && isFavouriteBasis(basis) && parsed
        ? [{ key, tab, basis, span: spanKey(parsed) }]
        : [];
    });
    await Promise.all(legacy.map(async ({ key, tab, basis, span }) => {
      try {
        const items = JSON.parse(localStorage.getItem(key) ?? '[]') as { id?: unknown }[];
        const ids = Array.isArray(items) ? items.map((i) => i?.id).filter((id): id is string => typeof id === 'string') : [];
        if (ids.length && !(await api.favouriteList(tab, basis, span))) await api.saveFavouriteList(tab, basis, span, ids);
        localStorage.removeItem(key);
      } catch { /* sin red se reintenta en la próxima visita */ }
    }));
  }

  // claves de la misma granularidad ordenan como texto ('2019-03' < '2026-11', '2010s' < '2020s')
  function isFuture(s: MusicSpan): boolean {
    return spanKey(s) > spanKey(spanAs(CURRENT, s.granularity));
  }

  const initial = readConfig();
  const metric: RankingMetric = getRankingMetric();
  // el puesto por escucha de cada elección (ajuste favouritesDefaultRank): aquí sale de los
  // candidatos, que son ese mismo top; fuera de ellos no se sabe (más abajo de 200)
  const showDefaultRank = getFavouritesDefaultRank();
  const fetchCtrl = createFetchController();

  let tab = $state<EntityType>(initial.tab);
  let basis = $state<Basis>(initial.basis);
  let span = $state.raw<MusicSpan>(initial.span);
  let size = $state<number>(initial.size);
  let picks = $state.raw<LibraryItem[]>([]);
  let candidates = $state.raw<LibraryItem[]>([]);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let me = $state<MeResponse | null>(null);
  // la subida de las listas locales va antes de leer ninguna de la cuenta
  let migrated = $state(false);
  // mientras llega la lista guardada no se edita: su respuesta pisaría lo que se tocase
  let listLoading = $state(true);
  let listError = $state<string | null>(null);
  let saveError = $state<string | null>(null);
  let listSeq = 0;
  let pendingSave: { list: ListRef; ids: string[] } | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  let rootEl = $state<HTMLElement | null>(null);
  let dragKey = $state<string | null>(null);
  let dragging = $state(false);
  let dropIndex = $state<number | null>(null);
  let dragOrigin = { x: 0, y: 0 };
  let dragMidpoints: number[] = [];

  let showPreview = $state(false);
  let rendering = $state(false);
  let previewCanvas = $state<HTMLCanvasElement | null>(null);
  let renderSeq = 0;

  let creating = $state(false);
  let createdHref = $state<string | null>(null);
  let playlistError = $state<string | null>(null);

  const pickIndex = $derived(new Map(picks.map((p, i) => [p.key, i])));
  // las cifras de una elección salen del periodo actual, no de cuando se eligió: una
  // añadida desde el buscador que no está entre los candidatos no tiene cifra aquí
  const statsByKey = $derived(new Map(candidates.map((c) => [c.key, c])));
  const candidateRank = $derived(new Map(candidates.map((c, i) => [c.key, i + 1])));
  const full = $derived(picks.length >= size);
  const locked = $derived(listLoading || listError !== null);
  // lo que no está entre los candidatos: si la lista llegó al tope puede ser del periodo
  // pero estar más abajo; si no llegó, seguro que no sonó (o no salió) en él
  const outsideLabel = $derived(candidates.length < CANDIDATE_LIMIT ? 'not in this period' : `not in your top ${CANDIDATE_LIMIT}`);

  const periodLabel = $derived(spanLabel(span));
  const periodPhrase = $derived(spanPhrase(span));
  const listTitle = $derived(favouritesTitle(tab, span));
  const basisLine = $derived(basisLineOf(basis, span));
  const profileHref = $derived(me?.spotifyId ? `/u/${encodeURIComponent(me.spotifyId)}` : null);
  const canPlaylist = $derived(PLAYLIST_TYPES.has(tab) && picks.length > 0);

  const figureOf = (item: LibraryItem): string => {
    const s = statsByKey.get(item.key);
    if (!s) return '';
    return metric === 'plays' ? `${formatNumber(s.playCount)} plays` : formatDuration(s.totalMs);
  };

  // --- periodo ---

  function setSpan(next: MusicSpan) {
    if (isFuture(next) || next.year < MIN_YEAR) return;
    span = next;
  }

  const canStep = (delta: number) => {
    const next = shiftSpan(span, delta);
    return !isFuture(next) && next.year >= MIN_YEAR;
  };

  // de año a mes cae en el mes en curso si es este año (no en un futuro) y en enero si no
  function setGranularity(g: SpanGranularity) {
    if (g === span.granularity) return;
    const month = span.year === CURRENT.year ? CURRENT.month ?? 1 : 1;
    setSpan(spanAs(span, g, month));
  }

  function setYear(value: string) {
    const year = Number(value);
    const next = { ...span, year };
    // un mes que en el año elegido aún no ha llegado se recorta al mes en curso
    setSpan(isFuture(next) ? { ...next, month: CURRENT.month } : next);
  }

  // --- carga ---

  async function loadCandidates(req: { tab: EntityType; basis: Basis; span: MusicSpan }) {
    const signal = fetchCtrl.reset();
    loading = true;
    loadError = null;
    try {
      const plural = toPlural(req.tab);
      const raw = req.basis === 'released'
        ? await api.topReleased(plural, spanKey(req.span), CANDIDATE_LIMIT, metric, signal)
        : await TOP_FETCHERS[plural]('custom', CANDIDATE_LIMIT, metric, spanDates(req.span), undefined, signal);
      if (signal.aborted) return;
      candidates = (raw as TopItem[]).map((r) => fromTopItem(r, plural)).filter((i): i is LibraryItem => i !== null);
    } catch (e) {
      if (isAbortError(e)) return;
      candidates = [];
      loadError = errorMessage(e, 'Could not load the candidates');
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  async function loadList(req: ListRef) {
    const seq = ++listSeq;
    listLoading = true;
    listError = null;
    picks = [];
    try {
      const list = await api.favouriteList(req.tab, req.basis, spanKey(req.span));
      if (seq !== listSeq) return;
      picks = (list?.items ?? []).map((r) => fromTopItem(r, toPlural(req.tab))).filter((i): i is LibraryItem => i !== null);
      if (picks.length > size) size = PICK_SIZES.find((n) => n >= picks.length) ?? PICK_SIZES[PICK_SIZES.length - 1];
    } catch (e) {
      if (seq === listSeq) listError = errorMessage(e, 'Could not load your list');
    } finally {
      if (seq === listSeq) listLoading = false;
    }
  }

  // cambiar de lista (tipo, lectura o periodo) guarda la anterior si tenía algo pendiente
  // y trae la nueva con sus candidatos. todo dentro de untrack: lo que escribe (picks,
  // size, candidates) no debe relanzar el efecto
  $effect(() => {
    if (!migrated) return;
    const req: ListRef = { tab, basis, span };
    untrack(() => {
      flushSave();
      createdHref = null;
      playlistError = null;
      loadList(req);
      loadCandidates(req);
    });
  });

  $effect(() => {
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ tab, basis, span: spanKey(span), size }));
  });

  // --- elecciones ---

  function setPicks(next: LibraryItem[]) {
    if (locked) return;
    picks = next;
    createdHref = null;
    pendingSave = { list: { tab, basis, span }, ids: next.map((p) => p.id) };
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
  }

  // un fallo se avisa en la lista y la siguiente edición lo reintenta (manda la lista entera)
  function flushSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    const pending = pendingSave;
    pendingSave = null;
    if (!pending) return;
    const { list, ids } = pending;
    api.saveFavouriteList(list.tab, list.basis, spanKey(list.span), ids)
      .then(() => { saveError = null; })
      .catch((e) => { saveError = errorMessage(e, 'Could not save your list'); });
  }

  function toggle(item: LibraryItem) {
    if (pickIndex.has(item.key)) setPicks(picks.filter((p) => p.key !== item.key));
    else if (!full) setPicks([...picks, item]);
  }

  // lo que llega del buscador entra con las cifras del periodo si está entre los candidatos
  function addFromSearch(items: LibraryItem[]) {
    const fresh = items
      .filter((i) => i.kind === tab && !pickIndex.has(i.key))
      .map((i) => statsByKey.get(i.key) ?? i)
      .slice(0, size - picks.length);
    if (fresh.length) setPicks([...picks, ...fresh]);
  }

  // completa los huecos con los primeros candidatos que no estén ya elegidos
  function fill() {
    const rest = candidates.filter((c) => !pickIndex.has(c.key)).slice(0, size - picks.length);
    if (rest.length) setPicks([...picks, ...rest]);
  }

  function moveTo(key: string, index: number) {
    const item = picks.find((p) => p.key === key);
    if (!item) return;
    const next = picks.filter((p) => p.key !== key);
    next.splice(Math.max(0, Math.min(index, next.length)), 0, item);
    setPicks(next);
  }

  function nudge(key: string, delta: number) {
    const from = pickIndex.get(key);
    if (from === undefined) return;
    const to = from + delta;
    if (to >= 0 && to < picks.length) moveTo(key, to);
  }

  // --- arrastre: el mismo gesto que el rerank (pointer events, ratón y dedo). la fila no
  // se mueve en el DOM hasta soltarla, porque reparentarla libera el pointer capture ---

  // centros verticales de las filas que NO son la arrastrada, medidos una vez al empezar
  function captureMidpoints() {
    const els = rootEl ? [...rootEl.querySelectorAll<HTMLElement>('[data-row]')].filter((el) => el.dataset.row !== dragKey) : [];
    dragMidpoints = els.map((el) => {
      const r = el.getBoundingClientRect();
      return r.top + r.height / 2 + window.scrollY;
    });
  }

  function locate(clientY: number): number {
    const y = clientY + window.scrollY;
    const i = dragMidpoints.findIndex((m) => y < m);
    return i === -1 ? dragMidpoints.length : i;
  }

  function onRowDown(e: PointerEvent, key: string) {
    if ((e.target as HTMLElement).closest('.row-tools')) return;
    e.preventDefault();
    dragKey = key;
    dragging = false;
    dragOrigin = { x: e.clientX, y: e.clientY };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function onRowMove(e: PointerEvent) {
    if (!dragKey) return;
    if (!dragging) {
      if (Math.hypot(e.clientX - dragOrigin.x, e.clientY - dragOrigin.y) < DRAG_THRESHOLD_PX) return;
      dragging = true;
      captureMidpoints();
    }
    dropIndex = locate(e.clientY);
  }

  function onRowUp() {
    if (dragKey && dragging && dropIndex !== null) moveTo(dragKey, dropIndex);
    endDrag();
  }

  function endDrag() {
    dragKey = null;
    dragging = false;
    dropIndex = null;
    dragMidpoints = [];
  }

  // dropIndex se cuenta sin la fila arrastrada; la marca se pinta sobre la lista tal cual
  const markIndex = $derived.by(() => {
    if (dropIndex === null) return -1;
    let seen = 0;
    for (let i = 0; i < picks.length; i++) {
      if (picks[i].key === dragKey) continue;
      if (seen === dropIndex) return i;
      seen++;
    }
    return picks.length;
  });

  // --- salida ---

  const posterSpec = () => ({
    label: `Favourite ${FAVOURITE_NOUNS[tab]}`,
    title: periodLabel,
    subtitle: [basisLine, me?.displayName ?? me?.spotifyId].filter(Boolean).join(' · '),
    footer: `Top ${picks.length}`,
    items: picks,
    figure: figureOf,
  });

  async function updatePreview() {
    const seq = ++renderSeq;
    rendering = true;
    try {
      const r = await renderPoster(posterSpec(), Math.max(window.devicePixelRatio || 1, MIN_RENDER_SCALE));
      // un render más nuevo ya va en camino: éste se descarta
      if (!r || !previewCanvas || seq !== renderSeq) return;
      previewCanvas.width = r.canvas.width;
      previewCanvas.height = r.canvas.height;
      previewCanvas.style.width = `${r.cssWidth}px`;
      previewCanvas.getContext('2d')?.drawImage(r.canvas, 0, 0);
    } finally {
      if (seq === renderSeq) rendering = false;
    }
  }

  async function download() {
    const r = await renderPoster(posterSpec(), EXPORT_SCALE);
    if (r) await downloadCanvasPng(r.canvas, `favourite-${FAVOURITE_NOUNS[tab]}-${spanKey(span)}.png`);
  }

  async function createPlaylist() {
    creating = true;
    playlistError = null;
    try {
      const res = await api.generatePlaylist({
        strategy: 'picks',
        params: { entityType: tab, ids: picks.map((p) => p.id) },
        name: `[SIS] ${listTitle}`,
      });
      if ('id' in res) createdHref = `/playlists/${res.libraryPlaylistId ?? res.id}`;
    } catch (e) {
      playlistError = errorMessage(e) === MISSING_SCOPES
        ? 'Spotify needs playlist permissions — log in again to grant them.'
        : errorMessage(e, 'Could not create the playlist');
    } finally {
      creating = false;
    }
  }

  // la vista previa se repinta con cada cambio de la lista o de su cabecera
  $effect(() => {
    void picks; void periodLabel; void basisLine; void me; void statsByKey;
    if (showPreview) untrack(updatePreview);
  });

  onMount(() => {
    api.me().then((r) => { me = r; }).catch(() => { me = null; });
    migrateLocalLists().finally(() => { migrated = true; });
    // salir de la página (navegación de la app) no espera a la pausa del guardado
    return flushSave;
  });
</script>

<div class="card sources">
  <div class="control-row">
    <div class="control-group">
      <span class="control-label">Type</span>
      <EntityTypePicker value={tab} onchange={(t) => (tab = t)} variant="pills" />
    </div>

    <div class="control-group">
      <span class="control-label">By</span>
      <div class="pill-row">
        {#each BASES as b (b.value)}
          <button class="range-btn" class:active={basis === b.value} aria-pressed={basis === b.value} title={b.title} onclick={() => (basis = b.value)}>{b.label}</button>
        {/each}
      </div>
    </div>

    <div class="control-group">
      <span class="control-label">Period</span>
      <div class="pill-row">
        {#each GRANULARITIES as g (g.value)}
          <button class="range-btn" class:active={span.granularity === g.value} aria-pressed={span.granularity === g.value} onclick={() => setGranularity(g.value)}>{g.label}</button>
        {/each}
      </div>
    </div>

    <div class="control-group">
      <span class="control-label">{GRANULARITIES.find((g) => g.value === span.granularity)?.label}</span>
      <div class="period-nav">
        <button class="range-btn period-arrow" disabled={!canStep(-1)} onclick={() => setSpan(shiftSpan(span, -1))} aria-label="Previous period">&lsaquo;</button>
        {#if span.granularity === 'month'}
          <select class="period-select" value={span.month} aria-label="Month" onchange={(e) => setSpan({ ...span, month: Number(e.currentTarget.value) })}>
            {#each MONTH_NAMES as name, i (i)}
              <option value={i + 1} disabled={isFuture({ ...span, month: i + 1 })}>{name}</option>
            {/each}
          </select>
        {/if}
        {#if span.granularity === 'decade'}
          <select class="period-select" value={span.year} aria-label="Decade" onchange={(e) => setYear(e.currentTarget.value)}>
            {#each DECADES as y (y)}<option value={y}>{y}s</option>{/each}
          </select>
        {:else}
          <select class="period-select" value={span.year} aria-label="Year" onchange={(e) => setYear(e.currentTarget.value)}>
            {#each YEARS as y (y)}<option value={y}>{y}</option>{/each}
          </select>
        {/if}
        <button class="range-btn period-arrow" disabled={!canStep(1)} onclick={() => setSpan(shiftSpan(span, 1))} aria-label="Next period">&rsaquo;</button>
      </div>
    </div>

    <div class="control-group">
      <span class="control-label">Top</span>
      <div class="pill-row">
        {#each PICK_SIZES as n (n)}
          <button
            class="range-btn"
            class:active={size === n}
            aria-pressed={size === n}
            disabled={n < picks.length}
            title={n < picks.length ? `You have ${picks.length} picks: remove some first` : ''}
            onclick={() => (size = n)}
          >{n}</button>
        {/each}
      </div>
    </div>
  </div>
</div>

<div class="workspace">
  <section class="card picks-card">
    <div class="section-header">
      <h2 class="section-title">{listTitle}</h2>
      <span class="counter">{picks.length}/{size}</span>
    </div>
    <p class="basis-line">
      {basisLine}{basis === 'released' ? ', ranked over all your listening' : ''}
      {#if profileHref && picks.length > 0}· <a href={profileHref}>shown on your profile</a>{/if}
    </p>

    <div class="board-actions">
      <button class="ghost-btn" onclick={fill} disabled={locked || full || candidates.length === 0}>Fill from top</button>
      <button class="ghost-btn" onclick={() => setPicks([])} disabled={locked || picks.length === 0}>Clear</button>
      <button class="ghost-btn" onclick={() => (showPreview = !showPreview)} disabled={picks.length === 0}>{showPreview ? 'Hide preview' : 'Preview'}</button>
      <button class="ghost-btn" onclick={download} disabled={picks.length === 0}>Download PNG</button>
      {#if PLAYLIST_TYPES.has(tab)}
        {#if createdHref}
          <a class="primary-btn" href={createdHref}>Open playlist</a>
        {:else}
          <button class="primary-btn" onclick={createPlaylist} disabled={!canPlaylist || creating}>{creating ? 'Creating…' : 'Create playlist'}</button>
        {/if}
      {/if}
    </div>
    {#if playlistError}<div class="notice notice--error">{playlistError}</div>{/if}
    {#if saveError}<div class="notice notice--error">{saveError}</div>{/if}

    {#if listLoading}
      <div class="loading"><div class="spinner"></div></div>
    {:else if listError}
      <div class="empty-state">{listError}</div>
    {:else}
      <div class="picks" class:is-dragging={dragging} bind:this={rootEl}>
        {#each picks as item, i (item.key)}
          {@const stats = statsByKey.get(item.key)}
          {#if markIndex === i}<span class="drop-mark"></span>{/if}
          <!-- el arrastre es una mejora para ratón y dedo: el camino de teclado son las flechas de la fila -->
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="row"
            class:dragging={dragKey === item.key}
            data-row={item.key}
            onpointerdown={(e) => onRowDown(e, item.key)}
            onpointermove={onRowMove}
            onpointerup={onRowUp}
            onpointercancel={endDrag}
          >
            <span class="rank">{i + 1}</span>
            <span class="thumb" class:thumb--round={item.kind === 'artist'}>
              {#if item.imageUrl}
                <img src={item.imageUrl} alt="" draggable="false" loading="lazy" />
              {:else}
                <span class="thumb-ph">{item.name.charAt(0).toUpperCase()}</span>
              {/if}
            </span>
            <span class="names">
              <span class="name">{item.name}</span>
              {#if item.subtitle}<span class="subtitle">{item.subtitle}</span>{/if}
            </span>
            {#if showDefaultRank && candidateRank.has(item.key)}
              <span class="default-rank">{defaultRankLabel(candidateRank.get(item.key))}</span>
            {/if}
            {#if stats}
              <span class="track-meta"><MetricMeta playCount={stats.playCount} totalMs={stats.totalMs} {metric} /></span>
            {:else if !loading}
              <span class="outside" title="Added from search: not among the candidates of this period">{outsideLabel}</span>
            {/if}
            <span class="row-tools">
              <button class="mini-btn" onclick={() => nudge(item.key, -1)} disabled={i === 0} aria-label="Move up">↑</button>
              <button class="mini-btn" onclick={() => nudge(item.key, 1)} disabled={i === picks.length - 1} aria-label="Move down">↓</button>
              <button class="mini-btn" onclick={() => toggle(item)} aria-label="Remove">×</button>
            </span>
          </div>
        {/each}
        {#if markIndex === picks.length}<span class="drop-mark"></span>{/if}
        {#if !full}
          <div class="slot-empty">
            <span class="rank">{picks.length + 1}</span>
            <span>{picks.length === 0 ? `Pick your favourite ${FAVOURITE_NOUNS[tab]} from the candidates` : 'Next pick'}</span>
          </div>
        {/if}
      </div>
    {/if}
  </section>

  <section class="card candidates-card">
    <div class="section-header">
      <h2 class="section-title">Candidates</h2>
      {#if !loading && candidates.length}<span class="counter">your top {candidates.length}</span>{/if}
    </div>
    <LibraryPicker kinds={[tab]} discography={false} onadd={addFromSearch} />

    {#if loading}
      <div class="loading"><div class="spinner"></div></div>
    {:else if loadError}
      <div class="empty-state">{loadError}</div>
    {:else if candidates.length === 0}
      <div class="empty-state">No {FAVOURITE_NOUNS[tab]} {basis === 'released' ? 'released' : 'played'} in {periodPhrase} in your history. Search above to add any.</div>
    {:else}
      <div class="cand-grid">
        {#each candidates as item, i (item.key)}
          {@const at = pickIndex.get(item.key)}
          <button
            class="cand"
            class:picked={at !== undefined}
            aria-pressed={at !== undefined}
            disabled={locked || (full && at === undefined)}
            title={full && at === undefined ? `Your top ${size} is full` : item.subtitle ? `${item.name} — ${item.subtitle}` : item.name}
            onclick={() => toggle(item)}
          >
            <span class="cand-art" class:cand-art--round={item.kind === 'artist'}>
              {#if item.imageUrl}
                <img src={item.imageUrl} alt="" loading="lazy" />
              {:else}
                <span class="thumb-ph">{item.name.charAt(0).toUpperCase()}</span>
              {/if}
              {#if at !== undefined}<span class="cand-badge">#{at + 1}</span>{/if}
            </span>
            <span class="cand-name">{item.name}</span>
            <span class="cand-meta">#{i + 1} · {figureOf(item)}</span>
          </button>
        {/each}
      </div>
    {/if}
  </section>
</div>

{#if showPreview && picks.length > 0}
  <div class="preview-wrap" class:preview-wrap--busy={rendering}>
    <canvas class="preview" bind:this={previewCanvas}></canvas>
  </div>
{/if}

<style>
  .sources { margin-bottom: 1rem; }

  /* arriba y no abajo: los grupos no miden lo mismo (el selector de periodo es más alto)
     y alineados por la base las etiquetas quedaban a alturas distintas */
  .control-row {
    display: flex;
    flex-wrap: wrap;
    gap: 1.25rem;
    align-items: flex-start;
  }

  .control-group {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .control-label {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: var(--track);
  }

  .pill-row { display: flex; gap: 0.25rem; }
  .range-btn:disabled { opacity: 0.35; cursor: not-allowed; }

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
  .period-select:focus-visible { border-color: var(--accent); }
  /* esta clase gana al anti-zoom de base.css: en táctil, el suelo sin zoom de ios */
  @media (hover: none) {
    .period-select { font-size: var(--fs-input-touch); }
  }

  .workspace {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);
    gap: 1rem;
    align-items: start;
  }

  .section-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .counter {
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }

  .basis-line {
    margin: -0.4rem 0 0.75rem;
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
  .basis-line a { color: var(--accent); text-decoration: none; }
  .basis-line a:hover { text-decoration: underline; }

  .board-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    align-items: center;
    margin-bottom: 0.75rem;
  }

  .ghost-btn {
    padding: 0.35rem 0.8rem;
    border-radius: var(--radius);
    border: 1px solid var(--border);
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
    font-size: var(--fs-sm);
    transition: all 0.05s;
  }
  .ghost-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
  .ghost-btn:disabled { opacity: 0.4; cursor: not-allowed; }

  .primary-btn {
    padding: 0.35rem 0.9rem;
    border-radius: var(--radius);
    border: 1px solid var(--accent);
    background: var(--accent);
    color: var(--on-accent);
    cursor: pointer;
    font-weight: 600;
    font-size: var(--fs-sm);
    text-decoration: none;
    transition: all 0.05s;
  }
  .primary-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .primary-btn:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }

  .notice {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 0.5rem 0.8rem;
    color: var(--text-muted);
    font-size: var(--fs-sm);
    margin-bottom: 0.75rem;
  }
  .notice--error { border-color: var(--danger-a30); color: var(--danger); }

  .picks { display: flex; flex-direction: column; gap: 3px; }

  .row, .slot-empty {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.4rem 0.6rem;
    border-radius: var(--radius);
  }

  .row {
    background: var(--bg);
    border: 1px solid var(--border);
    cursor: grab;
    /* sin esto el navegador interpreta el arrastre táctil como scroll */
    touch-action: none;
    user-select: none;
  }
  .row.dragging { opacity: 0.4; cursor: grabbing; }
  .picks.is-dragging { cursor: grabbing; }
  .picks.is-dragging .row { pointer-events: none; }
  .picks.is-dragging .row.dragging { pointer-events: auto; }

  .slot-empty {
    border: 1px dashed var(--border);
    color: var(--text-muted);
    font-size: var(--fs-sm);
  }

  .drop-mark {
    height: 3px;
    border-radius: 2px;
    background: var(--accent);
  }

  .rank {
    width: 1.8rem;
    flex-shrink: 0;
    font-family: var(--font-mono);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    color: var(--text-muted);
    text-align: right;
  }
  .row:first-child .rank { color: var(--accent); }

  .thumb {
    width: 38px;
    height: 38px;
    flex-shrink: 0;
    border-radius: 4px;
    overflow: hidden;
    background: var(--bg-hover);
  }
  .thumb--round { border-radius: 50%; }

  .thumb img, .cand-art img, .thumb-ph {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    pointer-events: none;
  }

  .thumb-ph {
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text-muted);
    font-weight: 600;
  }

  .names {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .name, .subtitle {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .name { color: var(--text); font-weight: 600; font-size: var(--fs-md); }
  .subtitle { font-size: var(--fs-xs); color: var(--text-muted); }

  .default-rank {
    flex-shrink: 0;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
  }

  .outside {
    flex-shrink: 0;
    font-size: var(--fs-xs);
    color: var(--text-muted);
    font-style: italic;
  }

  .row-tools {
    display: flex;
    align-items: center;
    gap: 0.15rem;
    flex-shrink: 0;
  }

  .mini-btn {
    width: 22px;
    height: 22px;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--text-muted);
    border-radius: 3px;
    cursor: pointer;
    font-size: var(--fs-xs);
    line-height: 1;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .mini-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
  .mini-btn:disabled { opacity: 0.3; cursor: default; }

  .candidates-card :global(.picker) { margin-bottom: 0.75rem; }

  .cand-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
    gap: 0.75rem 0.6rem;
  }

  .cand {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    text-align: left;
    cursor: pointer;
    font: inherit;
  }
  .cand:disabled { cursor: not-allowed; opacity: 0.4; }

  .cand-art {
    position: relative;
    aspect-ratio: 1;
    border-radius: 4px;
    overflow: hidden;
    background: var(--bg-hover);
    outline: 2px solid transparent;
    outline-offset: -2px;
    transition: outline-color 0.05s;
  }
  .cand-art--round { border-radius: 50%; }
  .cand:hover:not(:disabled) .cand-art { outline-color: var(--text-muted); }
  .cand.picked .cand-art { outline-color: var(--accent); }

  .cand-badge {
    position: absolute;
    top: 4px;
    left: 4px;
    padding: 1px 5px;
    border-radius: 3px;
    background: var(--accent);
    color: var(--on-accent);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    font-weight: 700;
  }
  .cand-art--round .cand-badge { top: auto; bottom: 6%; left: 50%; transform: translateX(-50%); }

  .cand-name, .cand-meta {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cand-name { font-size: var(--fs-sm); font-weight: 600; color: var(--text); }
  .cand.picked .cand-name { color: var(--accent); }
  .cand-meta { font-family: var(--font-mono); font-size: var(--fs-2xs); color: var(--text-muted); }

  .preview-wrap {
    margin-top: 1rem;
    display: flex;
    justify-content: center;
  }
  .preview-wrap--busy { opacity: 0.6; }

  /* el ancho lógico lo fija updatePreview; en pantallas estrechas encoge entero */
  .preview {
    display: block;
    max-width: 100%;
    height: auto;
    border-radius: var(--radius);
    border: 1px solid var(--border);
  }

  @media (max-width: 900px) {
    .workspace { grid-template-columns: minmax(0, 1fr); }
  }

  @media (max-width: 640px) {
    .control-row { gap: 0.85rem; }
    .cand-grid { grid-template-columns: repeat(auto-fill, minmax(88px, 1fr)); }
    .track-meta, .outside, .default-rank { display: none; }
  }
</style>
