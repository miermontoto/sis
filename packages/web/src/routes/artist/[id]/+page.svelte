<script lang="ts">
  import { isAbortError } from '$lib/utils/errors';
  import { attributionVersion } from '$lib/stores/attribution';
  import { relateModal } from '$lib/stores/relate-modal.svelte';
  import { playUpdatesStore, batchTouches } from '$lib/stores/play-updates.svelte';
  import { invalidateEntityDetail } from '$lib/utils/optimistic-play';
  import { statFlashStore } from '$lib/stores/stat-flash.svelte';
  import { page } from '$app/stores';
  import type { Snapshot } from '@sveltejs/kit';
  import { onMount, onDestroy, untrack } from 'svelte';
  import { api, createFetchController, type ArtistDetail, type Concert, type RankingMetric, getRankingMetric, getShowAccolades, getShowPlaylistBadges, getShowGlobalRanks, getAlbumShowDuration, getArtistBackdrop } from '$lib/api';
  import type { ArtistBackdrop } from '@sis/shared';
  import { getDetailLayout } from '$lib/api/settings';
  import { ARTIST_TOP_ALBUMS_LIMIT as TOP_ALBUMS_LIMIT, ARTIST_TOP_TRACKS_LIMIT as TOP_TRACKS_LIMIT, defaultLayout, type DetailLayout } from '$lib/detail-layout';
  import type { ChartEvent } from '$lib/utils/chart';
  import { extractColor } from '$lib/utils/color';
  import TrackList from '$lib/components/TrackList.svelte';
  import TrackItem from '$lib/components/TrackItem.svelte';
  import MetricMeta from '$lib/components/MetricMeta.svelte';
  import RecentPlaysRail from '$lib/components/RecentPlaysRail.svelte';
  import ActivityChart from '$lib/components/charts/ActivityChart.svelte';
  import { EntityRanks } from '$lib/stores/entity-ranks.svelte';
  import RankingChart, { type RankingChartItem, type RankingChartMode } from '$lib/components/charts/RankingChart.svelte';
  import EntityRelations from '$lib/components/EntityRelations.svelte';
  import AliasBadge from '$lib/components/AliasBadge.svelte';
  import HiddenBadge from '$lib/components/HiddenBadge.svelte';
  import ConcertList from '$lib/components/ConcertList.svelte';
  import CollectionModal from '$lib/components/CollectionModal.svelte';
  import ConcertModal from '$lib/components/ConcertModal.svelte';
  import RelateArtistModal from '$lib/components/RelateArtistModal.svelte';
  import StatsGrid from '$lib/components/StatsGrid.svelte';
  import MergeEntityModal from '$lib/components/MergeEntityModal.svelte';
  import ImagePicker from '$lib/components/ImagePicker.svelte';
  import DetailBackdrop from '$lib/components/DetailBackdrop.svelte';
  import EntityActionsMenu from '$lib/components/EntityActionsMenu.svelte';
  import ChartStats from '$lib/components/ChartStats.svelte';
  import RankingBadges from '$lib/components/RankingBadges.svelte';
  import Accolades from '$lib/components/Accolades.svelte';
  import { nowPlayingStore } from '$lib/stores/now-playing.svelte';
  import { isSpotifyId, hiddenAction } from '$lib/utils/entity-context';
  import IconPlay from '$lib/icons/IconPlay.svelte';
  import IconExternalLink from '$lib/icons/IconExternalLink.svelte';
  import IconShare from '$lib/icons/IconShare.svelte';
  import IconMerge from '$lib/icons/IconMerge.svelte';
  import IconLink from '$lib/icons/IconLink.svelte';
  import IconImage from '$lib/icons/IconImage.svelte';
  import IconTicket from '$lib/icons/IconTicket.svelte';
  import IconAlbum from '$lib/icons/IconAlbum.svelte';
  import IconSwap from '$lib/icons/IconSwap.svelte';
  import { artistCompare } from '$lib/stores/artist-compare.svelte';
  import { canShare, publicHref, shareEntity } from '$lib/utils/share';

  // tamaño de las listas top expandidas con "show all" (colapsadas: detail-layout.ts)
  const SHOW_ALL_LIMIT = 200;

  // vista de cada lista top: la lista de siempre, o las mismas filas como gráfica
  // de barras / velocity (las del /top). Se recuerda por lista, no por artista
  type TopListKind = 'tracks' | 'albums';
  const TOP_LISTS: TopListKind[] = ['tracks', 'albums'];
  type TopView = 'list' | RankingChartMode;
  const TOP_VIEW_OPTIONS: { value: TopView; label: string }[] = [
    { value: 'list', label: 'List' },
    { value: 'bar', label: 'Bar' },
    { value: 'velocity', label: 'Velocity' },
  ];
  const TOP_VIEW_KEY_PREFIX = 'sis:artistTopView:';
  // "show all" trae hasta 200 filas: la lista las aguanta, la gráfica no (200
  // barras son 9k px y 200 líneas una maraña), así que pinta como mucho el Top 50
  const CHART_ROW_CAP = 50;

  // id de la ruta [id]: $page tipa params como opcional aunque el router garantice que existe
  const artistId = $derived($page.params.id ?? '');

  let data = $state<ArtistDetail | null>(null);

  // merges y relaciones soft viajan en una sola lista (ver shared/relations.ts); los
  // consumidores que siguen hablando de merges se derivan de ahí por `kind`
  let mergedInto = $derived(data?.relations.find(r => r.kind === 'alias') ?? null);
  let mergedFrom = $derived((data?.relations ?? [])
    .filter(r => r.kind === 'absorbed')
    .map(r => ({ id: r.id, ruleId: r.ruleIds[0], name: r.name, imageUrl: r.imageUrl })));
  let relatedArtists = $derived((data?.relations ?? []).filter(r => r.kind === 'related'));

  let loading = $state(true);
  let heroColor = $state('');
  let highlightedMonth = $state('');
  let metric = $state<RankingMetric>('time');
  let showAllTracks = $state(false);
  let showAllAlbums = $state(false);
  let showArtistMergeModal = $state(false);
  let showRelateModal = $state(false);
  let showCollectionModal = $state(false);
  let showConcertModal = $state(false);
  let editingConcert = $state<Concert | null>(null);
  let showImagePicker = $state(false);
  let pickerMode = $state<'image' | 'background'>('image');
  let backdropMode = $state<ArtistBackdrop>('blur');
  let playActing = $state(false);
  let showAccolades = $state(true);
  let showPlaylistBadges = $state(true);
  let showGlobalRanks = $state(true);
  // la duración sale del ajuste de detalle de álbum: es la misma preferencia sobre la misma fila
  let showTrackDuration = $state(true);
  let trackGlobalRanks = $state<Record<string, number> | null>(null);
  let albumGlobalRanks = $state<Record<string, number> | null>(null);
  let layout = $state<DetailLayout>(defaultLayout('artist'));

  // posiciones, historial de ranking y trayectoria en charts: los leen los badges (y su
  // gráfica) y chart stats, y se piden a nivel de página según qué esté visible (ver EntityRanks).
  // `rankable` es $derived a propósito: el detalle se relee con cada play confirmado, y
  // leer `data` a pelo dentro del efecto relanzaría el escaneo de ranking cada vez
  let rankable = $derived(!!data && !mergedInto);
  const sectionShown = (key: string) => !layout.hidden.includes(key);
  const entityRanks = new EntityRanks(() => ({
    type: 'artist',
    id: artistId,
    metric,
    ranks: rankable && sectionShown('rankingBadges'),
    chart: rankable && sectionShown('chartStats'),
  }));
  let topView = $state<Record<TopListKind, TopView>>({ tracks: 'list', albums: 'list' });
  const fetchCtrl = createFetchController();
  // un controller por lista: expandir álbumes no debe abortar el fetch de tracks
  const listCtrl = { tracks: createFetchController(), albums: createFetchController() };
  // salir de la página cancela su carga: un fetch que ya nadie va a pintar seguía
  // ocupando la red, y en el servidor el trabajo que aún no había empezado
  onDestroy(() => {
    fetchCtrl.abort();
    listCtrl.tracks.abort();
    listCtrl.albums.abort();
  });

  // lanzamientos del artista como eventos de las gráficas (singles más tenues que álbumes)
  let releaseEvents = $derived<ChartEvent[]>((data?.releases ?? []).map(r => ({
    id: r.id,
    date: r.date,
    label: r.name,
    kind: r.albumType === 'single' ? 'single' as const : 'album' as const,
    imageUrl: r.imageUrl,
  })));

  // los conciertos comparten carril con los releases: ambos son "algo que pasó
  // ese día", y verlos juntos es justo lo que explica un pico de escuchas
  let concertEvents = $derived<ChartEvent[]>((data?.concerts ?? []).map(c => ({
    id: `concert-${c.id}`,
    date: c.date,
    label: [c.venue, c.city].filter(Boolean).join(' · ') || 'Concert',
    sublabel: c.tour ?? undefined,
    kind: 'concert' as const,
    href: `/concert/${c.id}`,
  })));

  let chartEvents = $derived<ChartEvent[]>([...releaseEvents, ...concertEvents]);

  // filas de las gráficas: las listas top ya cargadas, sin refetch. Un item sin
  // entidad (track/álbum borrado) no se pinta, igual que en la lista
  let trackChartItems = $derived<RankingChartItem[]>((data?.topTracks ?? []).slice(0, CHART_ROW_CAP).flatMap(t => t.track
    ? [{ id: t.trackId, name: t.track.name, imageUrl: t.track.album?.imageUrl ?? null, color: t.track.album?.color, playCount: t.playCount, totalMs: t.totalMs, href: `/track/${t.trackId}` }]
    : []));

  let albumChartItems = $derived<RankingChartItem[]>((data?.topAlbums ?? []).slice(0, CHART_ROW_CAP).flatMap(a => a.album
    ? [{ id: a.albumId, name: a.album.name, imageUrl: a.album.imageUrl, color: a.album.color, playCount: a.playCount, totalMs: a.totalMs, href: `/album/${a.albumId}` }]
    : []));

  function loadTopView(kind: TopListKind): TopView {
    const stored = localStorage.getItem(TOP_VIEW_KEY_PREFIX + kind);
    return TOP_VIEW_OPTIONS.some(o => o.value === stored) ? stored as TopView : 'list';
  }

  function setTopView(kind: TopListKind, view: TopView) {
    topView[kind] = view;
    localStorage.setItem(TOP_VIEW_KEY_PREFIX + kind, view);
  }

  function openConcertModal(concert: Concert | null) {
    editingConcert = concert;
    showConcertModal = true;
  }

  // tras mutar, se recarga sólo la lista de conciertos: rehacer el detalle
  // entero por dar de alta un bolo tiraría abajo las gráficas y los tops
  async function refreshConcerts() {
    if (!data) return;
    data = { ...data, concerts: await api.artistConcerts(artistId) };
  }


  async function loadData(id: string) {
    const signal = fetchCtrl.reset();
    loading = true;
    try {
      const sort = metric === 'plays' ? 'plays' : 'time';
      const result = await api.artistDetail(id, 'all', {
        sort,
        trackLimit: showAllTracks ? SHOW_ALL_LIMIT : TOP_TRACKS_LIMIT,
        albumLimit: showAllAlbums ? SHOW_ALL_LIMIT : TOP_ALBUMS_LIMIT,
        signal,
      });
      if (signal.aborted) return;
      data = result;
      loadGlobalRanks('track', result.topTracks.map(t => t.trackId), signal);
      loadGlobalRanks('album', result.topAlbums.map(a => a.albumId), signal);
      refreshHeroColor(signal);
    } catch (e) {
      if (isAbortError(e)) return;
      throw e;
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  // historial de fotos: elegir una la fija (image_pinned) para que el barrido periódico
  // de spotify no la revierta; el hero recalcula su color con la nueva
  let hasMultipleImages = $derived((data?.images?.length ?? 0) > 1 || data?.artist.imageUrl === null);

  // el fondo cae en la foto activa mientras no haya pick propio, así que el artista
  // luce banda sin necesidad de configurar nada
  let backdropUrl = $derived(data?.artist.backgroundUrl ?? data?.artist.imageUrl ?? null);

  // el tinte del hero sale de la imagen que se ve al fondo, no siempre de la foto:
  // con un fondo propio el color dominante de la foto redonda desentonaría
  function refreshHeroColor(signal?: AbortSignal) {
    const url = data?.artist.backgroundUrl ?? data?.artist.imageUrl ?? null;
    if (!url) {
      heroColor = '';
      return;
    }
    extractColor(url).then(([r, g, b]) => {
      if (!signal?.aborted) heroColor = `${r},${g},${b}`;
    });
  }

  async function selectImage(imageUrl: string) {
    if (!data) return;
    await api.setArtistImage(artistId, imageUrl);
    data = { ...data, artist: { ...data.artist, imageUrl } };
    refreshHeroColor();
  }

  async function handleImageUpload(file: File) {
    if (!data) return;
    const { imageUrl } = await api.uploadArtistImage(artistId, file);
    data = {
      ...data,
      artist: { ...data.artist, imageUrl },
      images: [{ id: 0, imageUrl, source: 'upload' as const, observedAt: new Date().toISOString() }, ...(data.images ?? [])],
    };
    refreshHeroColor();
  }

  // fondo: pick independiente sobre el mismo pool. null lo devuelve a la foto activa
  async function selectBackground(backgroundUrl: string | null) {
    if (!data) return;
    await api.setArtistBackground(artistId, backgroundUrl);
    data = { ...data, artist: { ...data.artist, backgroundUrl } };
    refreshHeroColor();
  }

  async function handleBackgroundUpload(file: File) {
    if (!data) return;
    const { imageUrl } = await api.uploadArtistBackground(artistId, file);
    data = {
      ...data,
      artist: { ...data.artist, backgroundUrl: imageUrl },
      images: [{ id: 0, imageUrl, source: 'upload' as const, observedAt: new Date().toISOString() }, ...(data.images ?? [])],
    };
    refreshHeroColor();
  }

  // posición all-time de cada item listado: fetch aparte no bloqueante (un scan por tipo)
  function loadGlobalRanks(type: 'track' | 'album', ids: string[], signal: AbortSignal) {
    if (!showGlobalRanks || ids.length === 0) return;
    api.rankingsBatch(type, ids, metric, signal)
      .then(r => {
        if (signal.aborted) return;
        if (type === 'track') trackGlobalRanks = r; else albumGlobalRanks = r;
      })
      .catch(() => {});
  }

  // el toggle "show all" refresca solo su lista y la parchea sobre `data`: reasignar el
  // detalle entero devolvía una `series` nueva y las gráficas se repintaban desde cero
  function toggleList(kind: TopListKind) {
    if (kind === 'tracks') showAllTracks = !showAllTracks;
    else showAllAlbums = !showAllAlbums;
    return loadList(kind);
  }

  // relee una lista top con el tamaño que dice su "show all"
  async function loadList(kind: TopListKind) {
    const isTracks = kind === 'tracks';
    const showAll = isTracks ? showAllTracks : showAllAlbums;
    const collapsed = isTracks ? TOP_TRACKS_LIMIT : TOP_ALBUMS_LIMIT;
    const opts = { sort: metric, limit: showAll ? SHOW_ALL_LIMIT : collapsed, signal: listCtrl[kind].reset() };
    try {
      if (isTracks) {
        const rows = await api.artistTopTracks(artistId, opts);
        if (opts.signal.aborted || !data) return;
        data.topTracks = rows;
        loadGlobalRanks('track', rows.map(t => t.trackId), opts.signal);
      } else {
        const rows = await api.artistTopAlbums(artistId, opts);
        if (opts.signal.aborted || !data) return;
        data.topAlbums = rows;
        loadGlobalRanks('album', rows.map(a => a.albumId), opts.signal);
      }
    } catch (e) {
      if (isAbortError(e)) return;
      throw e;
    }
  }


  // --- play confirmado: relectura de la ficha ---
  //
  // El cliente ve el corte al instante, pero el play tarda unos segundos en
  // aterrizar en listening_history (volcado en escalera de 8/25/75s). Releer
  // antes recachearía las cifras VIEJAS durante el TTL entero de la ficha (1h),
  // así que se espera a que avance la marca de agua del historial.
  let lastConfirmedSeq = 0;

  $effect(() => {
    const batch = playUpdatesStore.confirmed;
    if (!batch || batch.seq <= lastConfirmedSeq) return;
    lastConfirmedSeq = batch.seq;
    // untrack: loadData lee flags de settings que no deben volverse deps
    untrack(() => {
      const id = artistId;
      if (!id || !batchTouches(batch.updates, 'artists', id)) return;
      invalidateEntityDetail('artist', id)
        .then(() => loadData(id))
        // el parpadeo va después de la recarga: las cifras cambian ahí, no al
        // detectarse el corte (que fue hace unos segundos)
        .then(() => statFlashStore.flash([id]))
        .catch(() => {});
    });
  });

  let initialized = false;
  let prevId = '';

  onMount(() => {
    metric = getRankingMetric();
    showAccolades = getShowAccolades();
    showPlaylistBadges = getShowPlaylistBadges();
    showGlobalRanks = getShowGlobalRanks();
    showTrackDuration = getAlbumShowDuration();
    backdropMode = getArtistBackdrop();
    layout = getDetailLayout('artist');
    topView = { tracks: loadTopView('tracks'), albums: loadTopView('albums') };
    initialized = true;
  });

  // deps explícitas: loadData va en untrack porque sus lecturas (showAll*, flags de
  // settings) son síncronas y si no se convertirían en deps del efecto, recargando el
  // detalle entero al pulsar "show all"
  $effect(() => {
    const id = artistId;
    void metric;
    // un merge, una colección o unos créditos corregidos cambian a qué entidad cuenta
    // cada play, o sea todo ranking de esta página: hay que releer con cualquiera
    void attributionVersion();
    // las relaciones soft se pintan aquí, y pueden venir del modal global (abierto
    // desde el menú contextual de cualquier fila), que no sabe de esta página
    void relateModal.changeVersion;
    if (!initialized || !id) return;
    if (id !== prevId) {
      // abortar toggles en vuelo: su respuesta parchearía las listas del artista anterior
      listCtrl.tracks.abort();
      listCtrl.albums.abort();
      // otro artista arranca con las listas plegadas; volver atrás al anterior
      // las despliega otra vez desde su snapshot
      showAllTracks = false;
      showAllAlbums = false;
      data = null;
      trackGlobalRanks = null;
      albumGlobalRanks = null;
      prevId = id;
    }
    untrack(() => loadData(id));
  });

  // "show all" de cada lista por entrada del historial: SvelteKit lo captura al salir
  // y lo devuelve al volver atrás/adelante (el scroll lo recoloca scroll-restore
  // cuando la lista ya ha crecido). restore llega con la carga inicial ya lanzada
  // con las listas plegadas, así que hay que volver a pedir lo desplegado
  export const snapshot: Snapshot<Record<TopListKind, boolean>> = {
    capture: () => ({ tracks: showAllTracks, albums: showAllAlbums }),
    restore: value => {
      showAllTracks = !!value?.tracks;
      showAllAlbums = !!value?.albums;
      const expanded = TOP_LISTS.filter(kind => value?.[kind]);
      if (!initialized || !artistId || expanded.length === 0) return;
      // con la ficha aún en vuelo se relanza entera (aborta la plegada, que si no
      // llegaría después y pisaría las listas); ya pintada basta con las listas
      if (loading) void loadData(artistId);
      else expanded.forEach(kind => void loadList(kind));
    },
  };

</script>

{#if loading && !data}
  <div class="loading"><div class="spinner"></div></div>
{:else if data}
  {@const d = data}
  <DetailBackdrop imageUrl={backdropUrl} color={heroColor} mode={backdropMode} />

  {#snippet heroRow()}
    <div class="detail-hero-row">
      <div class="detail-hero">
        <ImagePicker
          imageUrl={d.artist.imageUrl}
          images={d.images ?? []}
          alt={d.artist.name}
          noun="picture"
          round
          bind:open={showImagePicker}
          bind:mode={pickerMode}
          backgroundUrl={d.artist.backgroundUrl}
          onSelect={selectImage}
          onUpload={handleImageUpload}
          onSetBackground={selectBackground}
          onUploadBackground={handleBackgroundUpload}
        />
        <div class="detail-header-info">
          <h1>{d.artist.name}{#if nowPlayingStore.isLive('artist', artistId)}<span class="live-badge"><span class="live-dot"></span> Live</span>{/if}{#if mergedInto}<AliasBadge entityType="artist" target={mergedInto} />{/if}<HiddenBadge entityType="artist" id={artistId} /></h1>
        </div>
      </div>
      <div class="hero-actions">
        {#if isSpotifyId(artistId)}
          <button
            class="play-entity-btn"
            title="Play on Spotify"
            disabled={playActing}
            onclick={async () => {
              playActing = true;
              await nowPlayingStore.playContext({ context_uri: `spotify:artist:${artistId}` });
              playActing = false;
            }}
          >
            <IconPlay />
          </button>
        {/if}
        <div class="hero-actions-end">
          <Accolades
            entityType="artist"
            entityId={artistId}
            showRecords={!mergedInto}
            favourites
            concerts={(d.concerts ?? []).map(c => ({
              id: c.id, artistId: c.artistId, artistName: c.artistName, date: c.date, venue: c.venue, city: c.city,
            }))}
          />
          <EntityActionsMenu
            title="Actions"
            actions={[
              ...(isSpotifyId(artistId) ? [{ label: 'View in Spotify', icon: IconExternalLink, onClick: () => window.open(`https://open.spotify.com/artist/${artistId}`, '_blank') }] : []),
              ...(canShare() ? [{ label: 'Share', icon: IconShare, onClick: () => shareEntity(data?.artist?.name ?? 'Artist', publicHref()) }] : []),
              // una entrada por modal, no por pestaña: el picker ya trae foto/fondo y el
              // de merges la pestaña de relaciones (ver ModalTabs)
              { label: 'Picture & background', icon: IconImage, onClick: () => { pickerMode = 'image'; showImagePicker = true; } },
              { label: 'Relations', icon: IconLink, onClick: () => { showArtistMergeModal = true; } },
              { label: 'Compare with…', icon: IconSwap, onClick: () => artistCompare.open({ id: d.artist.id, name: d.artist.name }) },
              { label: 'Log concert', icon: IconTicket, onClick: () => openConcertModal(null) },
              { label: 'Collections', icon: IconAlbum, onClick: () => { showCollectionModal = true; } },
              hiddenAction('artist', artistId),
            ]}
          />
        </div>
      </div>
    </div>
  {/snippet}

  <!-- List · Bar · Velocity de una lista top: mismos botones que "show all",
       que vive a su lado en la misma cabecera -->
  {#snippet viewToggle(kind: TopListKind)}
    <div class="view-toggle" role="group" aria-label="View as">
      {#each TOP_VIEW_OPTIONS as opt (opt.value)}
        <button
          class="show-all-btn"
          class:active={topView[kind] === opt.value}
          aria-pressed={topView[kind] === opt.value}
          onclick={() => setTopView(kind, opt.value)}
        >{opt.label}</button>
      {/each}
    </div>
  {/snippet}

  <!-- despacha cada sección configurable por su key (ver detail-layout.ts) -->
  {#snippet sec(key: string)}
    {#if key === 'stats'}
      <section class="detail-section">
        <StatsGrid stats={d.stats} flash={statFlashStore.isFlashing(artistId)} />
      </section>
    {:else if key === 'rankingBadges'}
      {#if !mergedInto}
        <section class="detail-section">
          <RankingBadges entityType="artist" entityId={artistId} ranks={entityRanks} bind:highlightedMonth />
        </section>
      {/if}
    {:else if key === 'chartStats'}
      {#if !mergedInto}
        <section class="detail-section">
          <ChartStats entityType="artist" ranks={entityRanks} bind:highlightedMonth />
        </section>
      {/if}
    {:else if key === 'activity'}
      <!-- misma condición que la propia gráfica: sin serie no hay sección -->
      {#if d.series.length > 1}
        <section class="detail-section">
          <ActivityChart entityType="artist" series={d.series} {metric} events={chartEvents} linkCharts={rankable} bind:highlightedMonth />
        </section>
      {/if}
    {:else if key === 'topTracks'}
      {#if d.topTracks.length > 0}
        {@const view = topView.tracks}
        <section class="detail-section">
          <div class="section-header section-header--views">
            <h2 class="section-title">Top tracks</h2>
            <div class="section-actions">
              {@render viewToggle('tracks')}
              <button class="show-all-btn" onclick={() => toggleList('tracks')}>
                {showAllTracks ? 'Show less' : 'Show all'}
              </button>
            </div>
          </div>
          {#if view === 'list'}
            <TrackList items={d.topTracks} showRank {metric} showDuration={showTrackDuration} showAccolades={showAccolades} showLibraryBadges={showPlaylistBadges} globalRanks={trackGlobalRanks} />
          {:else}
            <div class="card chart-card">
              <RankingChart items={trackChartItems} entityType="track" {metric} mode={view} />
            </div>
          {/if}
        </section>
      {/if}
    {:else if key === 'topAlbums'}
      {#if d.topAlbums.length > 0}
        {@const view = topView.albums}
        <section class="detail-section">
          <div class="section-header section-header--views">
            <h2 class="section-title">Top albums</h2>
            <div class="section-actions">
              {@render viewToggle('albums')}
              <button class="show-all-btn" onclick={() => toggleList('albums')}>
                {showAllAlbums ? 'Show less' : 'Show all'}
              </button>
            </div>
          </div>
          {#if view !== 'list'}
            <div class="card chart-card">
              <RankingChart items={albumChartItems} entityType="album" {metric} mode={view} />
            </div>
          {:else}
          <!-- la fila compartida, como los top tracks de al lado: montada a mano se
               quedaba sin ecualizador de lo que suena y sin parpadeo de cifras -->
          <div class="track-list">
            {#each d.topAlbums as item, i}
              {#if item.album}
                <TrackItem
                  href="/album/{item.albumId}"
                  rank={i + 1}
                  globalRank={albumGlobalRanks?.[item.albumId]}
                  imageUrl={item.album.imageUrl}
                  name={item.album.name}
                  isLive={nowPlayingStore.isLive('album', item.albumId)}
                  entity={{ type: 'album', id: item.albumId, name: item.album.name, imageUrl: item.album.imageUrl, parentArtistId: artistId }}
                >
                  {#snippet subtitle()}{item.album?.releaseDate ?? ''}{/snippet}
                  {#snippet badges()}
                    {#if showAccolades}
                      <Accolades entityType="album" entityId={item.albumId} />
                    {/if}
                  {/snippet}
                  {#snippet meta()}
                    <MetricMeta playCount={item.playCount} totalMs={item.totalMs} {metric} flash={statFlashStore.isFlashing(item.albumId)} />
                  {/snippet}
                </TrackItem>
              {/if}
            {/each}
          </div>
          {/if}
        </section>
      {/if}
    {:else if key === 'concerts'}
      <!-- sin bolos registrados no hay sección: el alta vive en el menú del hero -->
      {#if (d.concerts ?? []).length > 0}
        <section class="detail-section">
          <ConcertList
            concerts={d.concerts ?? []}
            onAdd={() => openConcertModal(null)}
            onEdit={(concert) => openConcertModal(concert)}
            onChanged={refreshConcerts}
          />
        </section>
      {/if}
    {:else if key === 'relations'}
      {#if d.relations.length > 0}
        <section class="detail-section">
          <EntityRelations
            entityType="artist"
            entity={{ id: d.artist.id, name: d.artist.name, imageUrl: d.artist.imageUrl }}
            relations={d.relations}
            {metric}
            onManageMerges={() => { showArtistMergeModal = true; }}
            onManageRelated={() => { showRelateModal = true; }}
          />
        </section>
      {/if}
    {:else if key === 'recentPlays'}
      {#if d.recentPlays.length > 0}
        <section class="detail-section">
          <RecentPlaysRail entityType="artist" entityId={artistId} initial={d.recentPlays} historyHref={`/history?artist=${artistId}`} />
        </section>
      {/if}
    {/if}
  {/snippet}

  <div class="detail-body">
    <div class="detail-main">
      {@render heroRow()}
      {#each layout.main as key (key)}
        {@render sec(key)}
      {/each}
    </div>

    <aside class="detail-rail">
      {#each layout.rail as key (key)}
        {@render sec(key)}
      {/each}
    </aside>
  </div>
{/if}

{#if data}
  <MergeEntityModal
    bind:show={showArtistMergeModal}
    entityType="artist"
    target={{ id: data.artist.id, name: data.artist.name, imageUrl: data.artist.imageUrl }}
    existingMerges={mergedFrom}
    onRelate={() => { showArtistMergeModal = false; showRelateModal = true; }}
  />
  <RelateArtistModal
    bind:show={showRelateModal}
    target={{ id: data.artist.id, name: data.artist.name, imageUrl: data.artist.imageUrl }}
    existing={relatedArtists}
    onMerge={() => { showRelateModal = false; showArtistMergeModal = true; }}
  />
  <ConcertModal
    bind:show={showConcertModal}
    artist={{ id: data.artist.id, name: data.artist.name }}
    editing={editingConcert}
    onSaved={refreshConcerts}
  />
  <!-- gestor de colecciones del artista: crear y borrar. No hay sección propia en la
       ficha porque las colecciones YA salen en sus top albums (rankean como el resto
       de discos); recargar el detalle es lo que las mueve de sitio ahí -->
  <CollectionModal
    bind:show={showCollectionModal}
    artistId={data.artist.id}
    artistName={data.artist.name}
    onChanged={() => loadData(artistId)}
  />
{/if}

