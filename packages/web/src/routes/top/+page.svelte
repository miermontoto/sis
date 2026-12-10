<script module lang="ts">
  // último lote de plays confirmados que ya ha purgado las listas de '/stats/top-'.
  // Vive fuera del componente porque lo que se escapaba era lo que aterriza con la
  // página DESMONTADA: el enlace de un cambio de puesto de la sesión ("#9→#7") abría
  // /top con la lista cacheada de antes del play y enfocaba la fila en su puesto viejo
  let topSyncedSeq = 0;
  // esa purga, compartida: una carga que la relanza (cambio de pestaña o de rango a
  // mitad) tiene que esperarla igual o leería de IndexedDB la entrada de antes
  let topPurge: Promise<void> = Promise.resolve();
</script>

<script lang="ts">
  import { nextFrame, waitForElement } from '$lib/utils/dom';
  import { isAbortError } from '$lib/utils/errors';
  import { onMount, onDestroy, tick, untrack } from 'svelte';
  import { TOP_PAGE_LIMIT, DEFAULT_ARTIST_AXIS, ARTIST_AXIS_QUERY, artistAxisQuery, parseArtistAxis, hasArtistAxis, type ArtistAxis, type TopArtistGroupMember } from '@sis/shared';
  import { afterNavigate } from '$app/navigation';
  import { api, invalidateCache, createFetchController, getRankingMetric, setRankingMetric, getRankChangeLookback, setRankChangeLookback, type TopTrackItem, type TopArtistItem, type TopAlbumItem, type RankingMetric, type RankChangeLookback, type DateRangeParams, type AsOfParams } from '$lib/api';
  import { formatCalendarDate, formatDuration } from '$lib/utils/format';
  import { baselineRanks, filterRankChange } from '$lib/utils/filter-rank';
  import { getQueryParam, setQueryParams } from '$lib/utils/query-state';
  import { todayKey } from '$lib/utils/calendar';
  import TrackList from '$lib/components/TrackList.svelte';
  import CollectionBadge from '$lib/components/CollectionBadge.svelte';
  import { attributionVersion } from '$lib/stores/attribution';
  import { relateModal } from '$lib/stores/relate-modal.svelte';
  import TimeRangeSelector from '$lib/components/TimeRangeSelector.svelte';
  import PeriodFields from '$lib/components/PeriodFields.svelte';
  import FilterBar, { type FilterChip } from '$lib/components/FilterBar.svelte';
  import RankingChart, { type RankingChartItem, type RankingChartMode } from '$lib/components/charts/RankingChart.svelte';
  import { nowPlayingStore } from '$lib/stores/now-playing.svelte';
  import { playUpdatesStore, targetIdsFor, type PlayUpdate } from '$lib/stores/play-updates.svelte';
  import { statFlashStore } from '$lib/stores/stat-flash.svelte';
  import { applyPlayToTopRows, rankMoves } from '$lib/utils/optimistic-play';
  import { openEntityContextMenu } from '$lib/utils/entity-context';
  import RankCell from '$lib/components/RankCell.svelte';
  import LiveEq from '$lib/components/LiveEq.svelte';
  import IconPlus from '$lib/icons/IconPlus.svelte';
  import IconCheckSmall from '$lib/icons/IconCheckSmall.svelte';
  import EntityTypePicker, { toPlural, toSingular } from '$lib/components/EntityTypePicker.svelte';
  import { shortcutStore } from '$lib/stores/keyboard-shortcuts.svelte';

  const DEFAULT_RANGE = 'month';
  let activeTab = $state<'tracks' | 'artists' | 'albums'>('tracks');
  let range = $state(DEFAULT_RANGE);
  let startDate = $state('');
  let endDate = $state('');
  // día en que acaba el rango con nombre ('' = hoy): el ranking a esa fecha (?asOf=)
  let asOf = $state('');
  let metric = $state<RankingMetric>('time');
  let lookback = $state<RankChangeLookback>('disabled');
  // cómo cuenta la pestaña de artistas (sólo el principal, grupos de relaciones soft). Va
  // en la url como el rango y no se recuerda (decisión de Juan): una visita nueva la abre
  // apagada. raw: se sustituye entero, y la carga lo lee como dependencia
  let axis = $state.raw<ArtistAxis>(DEFAULT_ARTIST_AXIS);

  const LOOKBACK_QUALIFYING_RANGES = new Set(['3months', '6months', 'year', 'thisYear', 'all']);
  const LOOKBACK_OPTIONS: { value: RankChangeLookback; label: string }[] = [
    { value: 'disabled', label: 'Off' },
    { value: '7d', label: '7 days' },
    { value: '30d', label: '30 days' },
  ];
  let showRankChanges = $derived(lookback !== 'disabled' && LOOKBACK_QUALIFYING_RANGES.has(range));

  // con un filtro de artistas encendido, el ▲▼ de cada fila compara con el mismo top sin
  // él (decisión de Juan): ese top, pedido aparte, es la línea base de los puestos
  let axisActive = $derived(activeTab === 'artists' && hasArtistAxis(axis));
  let plainArtists = $state.raw<TopArtistItem[] | null>(null);
  let baseline = $derived(axisActive && plainArtists ? baselineRanks(plainArtists) : null);
  let filtersOpen = $state(false);

  let topTracks = $state<TopTrackItem[]>([]);
  let topArtists = $state<TopArtistItem[]>([]);
  let topAlbums = $state<TopAlbumItem[]>([]);
  let loading = $state(true);
  let chartMode = $state<RankingChartMode>('bar');
  const CHART_COUNT_OPTIONS = [5, 10, 20, 30, 50] as const;
  const DEFAULT_CHART_COUNT = 10;
  const CHART_COUNT_KEY = 'sis:topChartCount';
  // suelo de alto de la gráfica: con pocas filas no se queda en una tira
  const CHART_MIN_HEIGHT = 360;
  // caras de los demás miembros en el subtítulo de un grupo; el resto, sólo por nombre
  const GROUP_AVATARS = 3;
  let chartCount = $state(DEFAULT_CHART_COUNT);
  const fetchCtrl = createFetchController();

  function loadChartCount(): number {
    if (typeof localStorage === 'undefined') return DEFAULT_CHART_COUNT;
    const v = Number(localStorage.getItem(CHART_COUNT_KEY));
    return (CHART_COUNT_OPTIONS as readonly number[]).includes(v) ? v : DEFAULT_CHART_COUNT;
  }

  function setChartCount(n: number) {
    chartCount = n;
    if (typeof localStorage !== 'undefined') localStorage.setItem(CHART_COUNT_KEY, String(n));
  }

  // los demás miembros de un grupo que sonaron en el rango, por la métrica (el primero de
  // `members` es quien encabeza la fila: su nombre y su foto ya son los de la fila)
  function groupOthers(item: TopArtistItem): TopArtistGroupMember[] {
    return item.group?.members.slice(1).filter(m => m.playCount > 0) ?? [];
  }

  function memberBreakdown(members: TopArtistGroupMember[]): string {
    return members.map(m => `${m.name}: ${metric === 'plays' ? `${m.playCount} plays` : formatDuration(m.totalMs)}`).join('\n');
  }

  // --- gráfica (RankingChart: barras o velocity) ---
  // filas en orden de ranking. Un grupo se pinta como quien lo encabeza, con "+N" por los
  // demás que suman, y se pide por su clave, que es la que tiene serie
  let chartItems = $derived.by<RankingChartItem[]>(() => {
    if (activeTab === 'tracks') {
      return topTracks.slice(0, chartCount).flatMap(t => t.track ? [{
        id: t.trackId, name: t.track.name, imageUrl: t.track.album?.imageUrl ?? null, color: t.track.album?.color,
        playCount: t.playCount, totalMs: t.totalMs, href: `/track/${t.trackId}`,
      }] : []);
    }
    if (activeTab === 'artists') {
      return topArtists.slice(0, chartCount).flatMap(a => {
        if (!a.artist) return [];
        const others = groupOthers(a).length;
        return [{
          id: a.group?.id ?? a.artistId, name: others > 0 ? `${a.artist.name} +${others}` : a.artist.name, imageUrl: a.artist.imageUrl,
          playCount: a.playCount, totalMs: a.totalMs, href: `/artist/${a.artistId}`,
        }];
      });
    }
    return topAlbums.slice(0, chartCount).flatMap(a => a.album ? [{
      id: a.albumId, name: a.album.name, imageUrl: a.album.imageUrl, color: a.album.color,
      playCount: a.playCount, totalMs: a.totalMs, href: `/album/${a.albumId}`,
    }] : []);
  });

  // ventana explícita: las fechas de custom o, en un rango con nombre, el día en que acaba
  function rangeWindow(): DateRangeParams | AsOfParams | undefined {
    if (range === 'custom') return startDate && endDate ? { startDate, endDate } : undefined;
    return asOf ? { asOf } : undefined;
  }

  let chartDates = $derived(rangeWindow());

  const PAGE_SIZE = 50;
  let visibleCount = $state(PAGE_SIZE);
  let sentinel = $state<HTMLElement | null>(null);
  let observer: IntersectionObserver | null = null;

  // ID que llega vía ?focus=... para hacer scroll al item al cargar la página
  let pendingFocusId = $state<string | null>(null);
  let focusedId = $state<string | null>(null);

  // silent: relectura de reconciliación tras un play ya volcado. Sin spinner y
  // sin rebobinar el scroll infinito, porque la lista ya está en pantalla y sólo
  // se está sustituyendo por la versión del servidor
  async function loadData(silent = false) {
    const signal = fetchCtrl.reset();
    if (!silent) {
      loading = true;
      visibleCount = PAGE_SIZE;
    }
    try {
      const dates = rangeWindow();
      const lb = lookback !== 'disabled' && LOOKBACK_QUALIFYING_RANGES.has(range) ? lookback : undefined;
      // un play confirmado desde la última purga deja viejas todas las listas
      // cacheadas, de cualquier rango que llegue hasta hoy: se purgan antes de leer.
      // untrack: loadData corre dentro del efecto de carga y, sin él, cada play
      // confirmado relanzaría la carga con spinner
      const confirmedSeq = untrack(() => playUpdatesStore.confirmed?.seq ?? 0);
      if (confirmedSeq > topSyncedSeq) {
        topSyncedSeq = confirmedSeq;
        topPurge = invalidateCache('/stats/top-');
      }
      await topPurge;
      // otra carga la ha relevado durante la purga: ya pide ella, con sus parámetros
      if (signal.aborted) return;
      if (activeTab === 'tracks') {
        topTracks = await api.topTracks(range, TOP_PAGE_LIMIT, metric, dates, lb, signal);
      } else if (activeTab === 'artists') {
        // con eje, también el top sin él, con los mismos parámetros que la vista sin filtros
        // (así suele salir de su cache). Si falla, las filas se quedan sin diferencia
        const plain = hasArtistAxis(axis)
          ? api.topArtists(range, TOP_PAGE_LIMIT, metric, dates, lb, signal).catch(() => null)
          : null;
        if (!silent) plainArtists = null;
        topArtists = await api.topArtists(range, TOP_PAGE_LIMIT, metric, dates, lb, signal, axis);
        if (plain) {
          const rows = await plain;
          if (!signal.aborted) plainArtists = rows;
        }
      } else {
        topAlbums = await api.topAlbums(range, TOP_PAGE_LIMIT, metric, dates, lb, signal);
      }
    } catch (e) {
      if (isAbortError(e)) return;
      throw e;
    } finally {
      if (!signal.aborted && !silent) loading = false;
      if (!signal.aborted && pendingFocusId) {
        const id = pendingFocusId;
        pendingFocusId = null;
        void focusEntity(id);
      }
    }
  }

  // un artista que va dentro de un grupo se encuentra en la fila del grupo
  function findIndex(id: string): number {
    if (activeTab === 'tracks') return topTracks.findIndex(t => t.trackId === id);
    if (activeTab === 'artists') return topArtists.findIndex(a => a.artistId === id || !!a.group?.members.some(m => m.id === id));
    return topAlbums.findIndex(a => a.albumId === id);
  }

  async function focusEntity(id: string) {
    const idx = findIndex(id);
    if (idx < 0) return;
    // el id de la fila, que en un grupo no es el que se pidió
    const rowId = orderedIds()[idx];
    if (idx >= visibleCount) visibleCount = Math.min(idx + 1, totalItems());
    focusedId = rowId;
    await tick();
    const el = await waitForElement(`[data-focus-id="${CSS.escape(rowId)}"]`);
    if (!el) return;
    // dejar que el navegador termine cualquier scroll pendiente (p.ej. el reset
    // de SvelteKit tras la navegación) antes de posicionar el item
    await nextFrame();
    await nextFrame();
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    // limpiar el parámetro de URL después de que el scroll haya tenido tiempo de ejecutarse
    setTimeout(() => setQueryParams({ focus: null }), 1000);
    setTimeout(() => { if (focusedId === rowId) focusedId = null; }, 2000);
  }

  function totalItems(): number {
    if (activeTab === 'tracks') return topTracks.length;
    if (activeTab === 'artists') return topArtists.length;
    return topAlbums.length;
  }

  function setRange(r: string) {
    range = r;
    if (r !== 'custom') {
      startDate = '';
      endDate = '';
      setQueryParams({ range: r, tab: activeTab, startDate: null, endDate: null });
    } else {
      // default a últimos 30 días si no hay fechas, o a los 30 que acaban en el día
      // anclado: custom ya trae su propio fin, así que el ancla se disuelve en él
      if (!startDate || !endDate) {
        const now = asOf ? new Date(asOf) : new Date();
        endDate = now.toISOString().split('T')[0];
        const start = new Date(now);
        start.setDate(start.getDate() - 30);
        startDate = start.toISOString().split('T')[0];
      }
      asOf = '';
      setQueryParams({ range: r, tab: activeTab, startDate, endDate, asOf: null });
    }
  }

  function setAsOf(day: string) {
    // hoy (o después) es "ahora": sin ancla, la ventana vuelve a llegar al último play
    asOf = day && day < todayKey() ? day : '';
    setQueryParams({ asOf: asOf || null });
  }

  function setCustomDates(s: string, e: string) {
    startDate = s;
    endDate = e;
    setQueryParams({ startDate: s, endDate: e });
  }

  function setMetric(m: RankingMetric) {
    metric = m;
    setRankingMetric(m);
  }

  function setLookback(l: RankChangeLookback) {
    lookback = l;
    setRankChangeLookback(l);
  }

  // una sola escritura en la url: dos setQueryParams seguidos leerían la misma url de partida
  function resetFilters() {
    const toRange = range === 'custom' ? DEFAULT_RANGE : range;
    range = toRange;
    startDate = '';
    endDate = '';
    asOf = '';
    axis = DEFAULT_ARTIST_AXIS;
    setQueryParams({ range: toRange, startDate: null, endDate: null, asOf: null, ...AXIS_PARAMS_OFF });
  }

  // una ficha por filtro activo, en el orden del panel; las del eje sólo donde cuentan
  let filterChips = $derived.by<FilterChip[]>(() => {
    const chips: FilterChip[] = [];
    if (range === 'custom' && startDate && endDate) {
      chips.push({ key: 'dates', label: `${formatCalendarDate(startDate)} – ${formatCalendarDate(endDate)}`, onremove: () => setRange(DEFAULT_RANGE) });
    } else if (asOf) {
      chips.push({ key: 'asOf', label: `As of ${formatCalendarDate(asOf)}`, onremove: () => setAsOf('') });
    }
    if (activeTab === 'artists') {
      if (axis.primaryOnly) chips.push({ key: 'primary', label: 'Main artist only', onremove: () => setAxis({ ...axis, primaryOnly: false }) });
      if (axis.groups) chips.push({ key: 'groups', label: 'Grouped', onremove: () => setAxis({ ...axis, groups: false }) });
    }
    return chips;
  });

  // Custom necesita sus fechas, que viven en el panel
  function pickRange(r: string) {
    setRange(r);
    if (r === 'custom') filtersOpen = true;
  }

  function setTab(t: 'tracks' | 'artists' | 'albums') {
    activeTab = t;
    setQueryParams({ tab: t, range });
  }

  // las opciones apagadas salen de la url y las encendidas entran
  const AXIS_PARAMS_OFF: Record<string, null> = Object.fromEntries(Object.values(ARTIST_AXIS_QUERY).map(q => [q, null]));

  function setAxis(next: ArtistAxis) {
    axis = next;
    setQueryParams({ ...AXIS_PARAMS_OFF, ...artistAxisQuery(next) });
  }

  const sameAxis = (a: ArtistAxis, b: ArtistAxis) => a.primaryOnly === b.primaryOnly && a.groups === b.groups;

  let initialized = false;

  // sincroniza el estado local con los query params; se llama al montar y en cada
  // navegación posterior (los links a /top?focus=... no remontan el componente)
  function syncFromUrl() {
    const newRange = getQueryParam('range', DEFAULT_RANGE);
    const newStartDate = getQueryParam('startDate', '');
    const newEndDate = getQueryParam('endDate', '');
    const newAsOf = getQueryParam('asOf', '');
    const newTab = getQueryParam('tab', 'tracks') as 'tracks' | 'artists' | 'albums';
    const newAxis = parseArtistAxis(name => getQueryParam(name, ''));
    const changed = newRange !== range || newStartDate !== startDate
      || newEndDate !== endDate || newAsOf !== asOf || newTab !== activeTab || !sameAxis(newAxis, axis);
    range = newRange;
    startDate = newStartDate;
    endDate = newEndDate;
    asOf = newAsOf;
    activeTab = newTab;
    // un objeto nuevo relanzaría la carga aunque diga lo mismo
    if (!sameAxis(newAxis, axis)) axis = newAxis;
    const focus = getQueryParam('focus', '') || null;
    if (!focus) return;
    // si va a haber recarga de datos (o ya hay una en curso), loadData consume
    // el focus al terminar; si no, los datos ya están y se puede enfocar directo
    if (changed || loading) pendingFocusId = focus;
    else void focusEntity(focus);
  }

  afterNavigate(() => {
    if (initialized) syncFromUrl();
  });

  onMount(() => {
    metric = getRankingMetric();
    lookback = getRankChangeLookback();
    chartCount = loadChartCount();
    syncFromUrl();
    initialized = true;

    observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && visibleCount < totalItems()) {
          visibleCount = Math.min(visibleCount + PAGE_SIZE, totalItems());
        }
      },
      { threshold: 0.1 },
    );

    return () => observer?.disconnect();
  });

  const RANGES = ['week', 'month', '3months', '6months', 'year', 'thisYear', 'all'];
  const TABS: ('tracks' | 'artists' | 'albums')[] = ['tracks', 'albums', 'artists'];

  shortcutStore.registerPageShortcuts(
    [
      { key: '1', description: 'Tracks', category: 'page' },
      { key: '2', description: 'Albums', category: 'page' },
      { key: '3', description: 'Artists', category: 'page' },
      { key: '[', description: 'Previous range', category: 'page' },
      { key: ']', description: 'Next range', category: 'page' },
    ],
    (e) => {
      if (e.key === '1' || e.key === '2' || e.key === '3') {
        e.preventDefault();
        setTab(TABS[+e.key - 1]);
        return true;
      }
      if (e.key === '[' || e.key === ']') {
        const idx = RANGES.indexOf(range);
        if (idx < 0) return false;
        const next = e.key === '[' ? idx - 1 : idx + 1;
        if (next >= 0 && next < RANGES.length) { e.preventDefault(); setRange(RANGES[next]); }
        return true;
      }
      return false;
    },
  );
  onDestroy(() => shortcutStore.unregisterPageShortcuts());

  $effect(() => {
    if (sentinel && observer) observer.observe(sentinel);
  });

  // --- play recién terminado: parche optimista ---
  //
  // Se queda en local a propósito. Releer sería purgar '/stats/top-' entero
  // (todas las variantes de rango cacheadas) una vez por track para ganar una
  // fila; el TTL normal de 10 min ya reconcilia. Ver optimistic-play.ts.
  let lastOptimisticSeq = 0;

  // el parche sólo vale si la ventana visible llega hasta ahora: un rango
  // custom que termina en el pasado, o uno anclado, no puede recibir el play de hoy
  function rangeIncludesNow(): boolean {
    if (range !== 'custom') return !asOf;
    return !!endDate && endDate >= new Date().toISOString().slice(0, 10);
  }

  // ids de la pestaña activa en su orden actual, para diffear el reordenamiento
  function orderedIds(): string[] {
    if (activeTab === 'tracks') return topTracks.map(t => t.trackId);
    if (activeTab === 'artists') return topArtists.map(a => a.artistId);
    return topAlbums.map(a => a.albumId);
  }

  // miembro → fila de su grupo (la de quien lo encabeza)
  let groupRowOf = $derived(new Map(topArtists.flatMap(a => (a.group?.members ?? []).map(m => [m.id, a.artistId] as const))));

  // filas a las que suma un play. En artistas, con `primaryOnly` sólo su principal (el
  // primero de los créditos que pinta la tarjeta) y, con grupos, la fila del grupo de cada
  // miembro, una sola vez aunque el tema sea de dos
  function rowTargets(update: PlayUpdate): string[] {
    const ids = targetIdsFor(update, activeTab);
    if (activeTab !== 'artists') return ids;
    const counted = axis.primaryOnly ? ids.slice(0, 1) : ids;
    return [...new Set(counted.map(id => groupRowOf.get(id) ?? id))];
  }

  function applyOptimisticPlay(update: PlayUpdate) {
    // una carga en vuelo va a sustituir las filas con la verdad del servidor:
    // parchear ahora sería trabajo tirado (o un doble conteo si la respuesta ya
    // trae el play)
    if (loading || !rangeIncludesNow()) return;

    const ids = rowTargets(update);
    const orderBefore = orderedIds();
    if (activeTab === 'tracks') {
      topTracks = applyPlayToTopRows(topTracks, t => t.trackId, ids, update.playedMs, metric);
    } else if (activeTab === 'artists') {
      topArtists = applyPlayToTopRows(topArtists, a => a.artistId, ids, update.playedMs, metric);
    } else {
      topAlbums = applyPlayToTopRows(topAlbums, a => a.albumId, ids, update.playedMs, metric);
    }
    // flecha en cada fila que ha cambiado de puesto, no sólo en la que sumó
    statFlashStore.move(rankMoves(orderBefore, orderedIds()));
  }

  $effect(() => {
    const update = playUpdatesStore.optimistic;
    if (!update || update.seq <= lastOptimisticSeq) return;
    lastOptimisticSeq = update.seq;
    // untrack: applyOptimisticPlay lee y escribe las mismas listas, y sin esto
    // el efecto se reengancharía a su propia escritura
    untrack(() => applyOptimisticPlay(update));
  });

  // Cuando el play ya está en el historial se relee de verdad, en silencio. No
  // es por las cifras (el parche optimista suma exactamente lo mismo que el
  // servidor), sino por la cache: la entrada SWR sigue teniendo la lista de
  // antes del play, así que sin esto salir de la página y volver dentro del TTL
  // haría RETROCEDER lo que se acaba de ver moverse.
  //
  // El purgado de '/stats/top-' es ancho, así que lo paga esta página y no el
  // layout: un purgado global por cada track dejaría sin cache al dashboard, que
  // lee los mismos tops. Lo hace loadData (ver topSyncedSeq): aquí, con la página
  // montada, y si no la primera lectura al volver a ella, que es lo que hace que
  // el enlace de un cambio de puesto llegue con el puesto bueno.
  let lastConfirmedSeq = 0;

  $effect(() => {
    const batch = playUpdatesStore.confirmed;
    if (!batch || batch.seq <= lastConfirmedSeq) return;
    lastConfirmedSeq = batch.seq;
    untrack(() => {
      if (loading || !rangeIncludesNow()) return;
      if (!batch.updates.some(u => targetIdsFor(u, activeTab).length > 0)) return;
      loadData(true).catch(() => {});
    });
  });

  $effect(() => {
    void activeTab;
    void range;
    void metric;
    void lookback;
    void startDate;
    void endDate;
    void asOf;
    void axis;
    // un merge, una colección o unos créditos corregidos cambian a qué entidad cuenta
    // cada play (ver attributionVersion): hay que releer cuando alguien toca uno
    void attributionVersion();
    // con grupos, una relación soft que se crea o se borra cambia las filas
    if (axis.groups) void relateModal.changeVersion;
    if (initialized) loadData();
  });

  // --- playlist creation ---
  let creatingPlaylist = $state(false);
  let createdPlaylistId = $state<number | null>(null);

  // reset cuando cambia tab/range
  $effect(() => {
    void activeTab;
    void range;
    void startDate;
    void endDate;
    void asOf;
    void axis;
    createdPlaylistId = null;
  });

  function singularTab(t: 'tracks' | 'artists' | 'albums'): 'track' | 'album' | 'artist' {
    if (t === 'tracks') return 'track';
    if (t === 'albums') return 'album';
    return 'artist';
  }

  async function createTopPlaylist() {
    if (creatingPlaylist) return;
    creatingPlaylist = true;
    try {
      const params: Record<string, unknown> = {
        entityType: singularTab(activeTab),
        range,
        sort: metric,
        limit: 50,
      };
      if (range === 'custom' && startDate && endDate) {
        params.startDate = startDate;
        params.endDate = endDate;
      } else if (asOf) {
        params.asOf = asOf;
      }
      // la playlist sale del mismo top que se ve: un grupo pone los temas de quien lo encabeza
      if (activeTab === 'artists') {
        params.primaryOnly = axis.primaryOnly;
        params.groups = axis.groups;
      }
      const result = await api.generatePlaylist({ strategy: 'top', params });
      if ('id' in result) createdPlaylistId = result.libraryPlaylistId ?? result.id;
    } catch { /* silently fail */ }
    finally { creatingPlaylist = false; }
  }
</script>

<EntityTypePicker value={toSingular(activeTab)} onchange={(t) => setTab(toPlural(t))} />

<FilterBar chips={filterChips} bind:open={filtersOpen} onreset={resetFilters}>
  {#snippet controls()}
    <TimeRangeSelector variant="bar" value={range} onchange={pickRange} />
  {/snippet}
  {#snippet panel()}
    <section class="filter-section">
      <span class="filter-section-title">Period</span>
      <PeriodFields {range} {startDate} {endDate} ondatechange={setCustomDates} {asOf} onasofchange={setAsOf} />
      <p class="filter-hint">
        {range === 'custom' ? 'Exact days, both included.' : 'The ranking as it stood at the end of that day. Pick Custom for exact dates.'}
      </p>
    </section>
    {#if activeTab === 'artists'}
      <section class="filter-section">
        <span class="filter-section-title">Artists</span>
        <button class="filter-check" aria-pressed={axis.primaryOnly} onclick={() => setAxis({ ...axis, primaryOnly: !axis.primaryOnly })}>
          <span class="filter-check-box"></span>
          <span class="filter-check-text">
            Main artist only
            <span class="filter-hint">Only tracks where the artist is the main credit, without features or collaborations.</span>
          </span>
        </button>
        <button class="filter-check" aria-pressed={axis.groups} onclick={() => setAxis({ ...axis, groups: !axis.groups })}>
          <span class="filter-check-box"></span>
          <span class="filter-check-text">
            Group related
            <span class="filter-hint">Related artists, and the artists related to those, rank as one row.</span>
          </span>
        </button>
      </section>
    {/if}
    <section class="filter-section">
      <span class="filter-section-title">Sort by</span>
      <div class="range-options">
        <button class="range-btn" class:active={metric === 'time'} aria-pressed={metric === 'time'} onclick={() => setMetric('time')}>Time</button>
        <button class="range-btn" class:active={metric === 'plays'} aria-pressed={metric === 'plays'} onclick={() => setMetric('plays')}>Plays</button>
      </div>
    </section>
    <section class="filter-section">
      <span class="filter-section-title">Rank change</span>
      <div class="range-options">
        {#each LOOKBACK_OPTIONS as opt (opt.value)}
          <button class="range-btn" class:active={lookback === opt.value} aria-pressed={lookback === opt.value} onclick={() => setLookback(opt.value)}>{opt.label}</button>
        {/each}
      </div>
      <p class="filter-hint">
        {axisActive
          ? 'While an artist filter is on, the arrows compare with the ranking without filters.'
          : 'Compared with the ranking that many days earlier, on 3M ranges and longer.'}
      </p>
    </section>
  {/snippet}
  {#snippet actions()}
    {#if !loading}
      {#if createdPlaylistId}
        <a href="/playlists/{createdPlaylistId}" class="range-btn range-btn--playlist range-btn--ok" title="Open the created playlist">
          <IconCheckSmall />
          <span class="bar-action-label">Created</span>
        </a>
      {:else}
        <button
          class="range-btn range-btn--playlist"
          class:range-btn--busy={creatingPlaylist}
          onclick={createTopPlaylist}
          disabled={creatingPlaylist}
          title="Create Spotify playlist from current top"
          aria-label="Create Spotify playlist from current top"
        >
          {#if creatingPlaylist}
            <span class="btn-spinner"></span>
            <span class="bar-action-label">Creating…</span>
          {:else}
            <IconPlus />
            <span class="bar-action-label">Playlist</span>
          {/if}
        </button>
      {/if}
    {/if}
  {/snippet}
</FilterBar>

{#if loading}
  <div class="loading">
    <div class="spinner"></div>
  </div>
{:else}
  <div class="card chart-card">
    <div class="chart-header">
      <select
        class="chart-count-select"
        value={chartCount}
        onchange={(e) => setChartCount(+(e.currentTarget as HTMLSelectElement).value)}
        title="Number of entities shown"
        aria-label="Number of entities shown"
      >
        {#each CHART_COUNT_OPTIONS as n}
          <option value={n}>Top {n}</option>
        {/each}
      </select>
      <div class="view-toggle" role="group" aria-label="View as">
        <button class="show-all-btn" class:active={chartMode === 'bar'} aria-pressed={chartMode === 'bar'} onclick={() => chartMode = 'bar'}>Bar</button>
        <button class="show-all-btn" class:active={chartMode === 'velocity'} aria-pressed={chartMode === 'velocity'} onclick={() => chartMode = 'velocity'}>Velocity</button>
      </div>
    </div>
    <RankingChart
      items={chartItems}
      entityType={toSingular(activeTab)}
      {metric}
      mode={chartMode}
      {range}
      dates={chartDates}
      axis={activeTab === 'artists' ? axis : undefined}
      minHeight={CHART_MIN_HEIGHT}
    />
  </div>

  {#if activeTab === 'tracks'}
    <TrackList items={topTracks.slice(0, visibleCount)} showRank {showRankChanges} {metric} focusId={focusedId} />
  {:else if activeTab === 'artists'}
    <div class="track-list">
      {#each topArtists.slice(0, visibleCount) as item, i}
        {#if item.artist}
          <!-- un grupo suena, y parpadea, con cualquiera de sus miembros -->
          {@const memberIds = item.group?.members.map(m => m.id) ?? [item.artistId]}
          {@const live = memberIds.some(id => nowPlayingStore.isLive('artist', id))}
          {@const flashing = memberIds.some(id => statFlashStore.isFlashing(id))}
          {@const others = groupOthers(item)}
          <!-- con un filtro de artistas, el puesto contra el top sin él (nada hasta que llega) -->
          {@const fr = baseline ? filterRankChange(item, i + 1, baseline) : null}
          <a
            href="/artist/{item.artistId}"
            class="track-item"
            class:track-item--live={live}
            class:track-item--focused={focusedId === item.artistId}
            data-focus-id={item.artistId}
            oncontextmenu={openEntityContextMenu({ type: 'artist', id: item.artistId, name: item.artist.name, imageUrl: item.artist.imageUrl })}
          >
            <RankCell
              rank={i + 1}
              id={item.artistId}
              rankChange={axisActive ? fr?.change : showRankChanges ? item.rankChange : undefined}
              isNew={axisActive ? !!fr?.outside : showRankChanges && item.isNew}
              tone={axisActive ? 'filter' : 'period'}
            />
            {#if item.artist.imageUrl}
              <span class="track-art-link">
                <img class="track-art" src={item.artist.imageUrl} alt={item.artist.name} style="border-radius: 50%;" />
                {#if live}<LiveEq round />{/if}
              </span>
            {:else}
              <div class="track-art" style="border-radius: 50%;"></div>
            {/if}
            <div class="track-info">
              <div class="track-name">{item.artist.name}</div>
              {#if others.length > 0}
                <div class="track-artist group-members" title={memberBreakdown(others)}>
                  <span class="member-stack" aria-hidden="true">
                    {#each others.slice(0, GROUP_AVATARS) as m (m.id)}
                      {#if m.imageUrl}
                        <img class="member-avatar" src={m.imageUrl} alt="" />
                      {:else}
                        <span class="member-avatar"></span>
                      {/if}
                    {/each}
                  </span>
                  <span class="member-names">+ {others.map(m => m.name).join(', ')}</span>
                </div>
              {/if}
            </div>
            <div class="track-meta">
              <div class="track-plays" class:stat-flash={flashing}>{metric === 'plays' ? `${item.playCount} plays` : formatDuration(item.totalMs)}</div>
              <div class="track-time" class:stat-flash={flashing}>{metric === 'time' ? `${item.playCount} plays` : formatDuration(item.totalMs)}</div>
            </div>
          </a>
        {/if}
      {/each}
    </div>
  {:else}
    <div class="track-list">
      {#each topAlbums.slice(0, visibleCount) as item, i}
        {#if item.album}
          {@const live = nowPlayingStore.isLive('album', item.albumId)}
          <a
            href="/album/{item.albumId}"
            class="track-item"
            class:track-item--live={live}
            class:track-item--focused={focusedId === item.albumId}
            data-focus-id={item.albumId}
            oncontextmenu={openEntityContextMenu({ type: 'album', id: item.albumId, name: item.album.name, imageUrl: item.album.imageUrl, parentArtistId: item.artists?.[0]?.id })}
          >
            <RankCell
              rank={i + 1}
              id={item.albumId}
              rankChange={showRankChanges ? item.rankChange : undefined}
              isNew={showRankChanges && item.isNew}
            />
            {#if item.album.imageUrl}
              <span class="track-art-link">
                <img class="track-art" src={item.album.imageUrl} alt={item.album.name} />
                {#if live}<LiveEq />{/if}
              </span>
            {:else}
              <div class="track-art"></div>
            {/if}
            <div class="track-info">
              <div class="track-name">{item.album.name}<CollectionBadge id={item.albumId} /></div>
              <div class="track-artist">{item.album.releaseDate ?? ''}</div>
            </div>
            <div class="track-meta">
              <div class="track-plays" class:stat-flash={statFlashStore.isFlashing(item.albumId)}>{metric === 'plays' ? `${item.playCount} plays` : formatDuration(item.totalMs)}</div>
              <div class="track-time" class:stat-flash={statFlashStore.isFlashing(item.albumId)}>{metric === 'time' ? `${item.playCount} plays` : formatDuration(item.totalMs)}</div>
            </div>
          </a>
        {/if}
      {/each}
    </div>
  {/if}

  {#if visibleCount < totalItems()}
    <div class="scroll-sentinel" bind:this={sentinel}>
      <div class="spinner"></div>
    </div>
  {/if}
{/if}

<style>
  /* los controles de la gráfica van en su propia cabecera: superpuestos, en móvil tapaban
     la primera barra */
  .chart-card {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .chart-header {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 0.5rem;
  }

  /* el spinner de la página siguiente, centrado */
  .scroll-sentinel {
    display: flex;
    justify-content: center;
  }

  /* mismo aspecto que los botones de vista de al lado (.show-all-btn) */
  .chart-count-select {
    background: none;
    color: var(--text-secondary);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 0.25rem 0.5rem;
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    text-transform: uppercase;
    letter-spacing: var(--track-tight);
    cursor: pointer;
  }
  /* esta clase gana al anti-zoom de base.css: en táctil, el suelo sin zoom de ios */
  @media (hover: none) {
    .chart-count-select { font-size: var(--fs-input-touch); }
  }

  .chart-count-select:hover {
    color: var(--text-primary);
    border-color: var(--text-secondary);
  }

  /* en móvil las acciones de la barra se quedan en su icono: el rango se lleva el ancho */
  @media (max-width: 768px) {
    .bar-action-label {
      display: none;
    }
  }

  /* subtítulo de un grupo: las caras de los demás miembros, montadas unas sobre otras
     (columnas más estrechas que la foto, sin márgenes negativos) y después sus nombres */
  .group-members {
    --member-avatar: 1.1em;
    --member-overlap: 0.7em;
    display: flex;
    align-items: center;
    gap: 0.4em;
  }

  .member-stack {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: var(--member-overlap);
    /* la última cara sobresale de su columna: su sitio lo pone el propio montón */
    padding-right: calc(var(--member-avatar) - var(--member-overlap));
    flex-shrink: 0;
  }

  .member-avatar {
    width: var(--member-avatar);
    height: var(--member-avatar);
    border-radius: 50%;
    object-fit: cover;
    background: var(--bg-placeholder);
    box-shadow: 0 0 0 1px var(--bg-card);
  }

  .member-names {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
