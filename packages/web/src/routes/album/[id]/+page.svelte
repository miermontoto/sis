<script lang="ts">
  import { isAbortError } from '$lib/utils/errors';
  import { attributionVersion } from '$lib/stores/attribution';
  import { playUpdatesStore, batchTouches } from '$lib/stores/play-updates.svelte';
  import { invalidateEntityDetail } from '$lib/utils/optimistic-play';
  import { statFlashStore } from '$lib/stores/stat-flash.svelte';
  import { page } from '$app/stores';
  import { onMount, onDestroy, untrack } from 'svelte';
  import { api, createFetchController, type AlbumDetail, type AlbumCover, type RankingMetric, type AlbumTrackDisplay, type TopTrackItem, getRankingMetric, getAlbumTrackDisplay, getAlbumShowDuration, ALBUM_RATING_MAX, getShowAccolades, getShowPlaylistBadges, getShowGlobalRanks } from '$lib/api';
  import { getDetailLayout } from '$lib/api/settings';
  import { defaultLayout, type DetailLayout } from '$lib/detail-layout';
  import { formatDuration, formatNumber, formatDate, formatCalendarDate, localDateKey } from '$lib/utils/format';
  import type { ChartEvent } from '$lib/utils/chart';
  import { extractColor, hexToRgb, rgbToHex, type Rgb } from '$lib/utils/color';
  import TrackList from '$lib/components/TrackList.svelte';
  import RecentPlaysRail from '$lib/components/RecentPlaysRail.svelte';
  import ActivityChart from '$lib/components/charts/ActivityChart.svelte';
  import { EntityRanks } from '$lib/stores/entity-ranks.svelte';
  import EntityRelations from '$lib/components/EntityRelations.svelte';
  import AliasBadge from '$lib/components/AliasBadge.svelte';
  import HiddenBadge from '$lib/components/HiddenBadge.svelte';
  import ArtistRankStats from '$lib/components/ArtistRankStats.svelte';
  import StatsGrid from '$lib/components/StatsGrid.svelte';
  import ChartStats from '$lib/components/ChartStats.svelte';
  import RankingBadges from '$lib/components/RankingBadges.svelte';
  import Accolades from '$lib/components/Accolades.svelte';
  import EntityActionsMenu from '$lib/components/EntityActionsMenu.svelte';
  import MergeEntityModal from '$lib/components/MergeEntityModal.svelte';
  import AlbumRating, { REVIEW_ANCHOR } from '$lib/components/AlbumRating.svelte';
  import CollectionModal from '$lib/components/CollectionModal.svelte';
  import CollectionCandidatePicker from '$lib/components/CollectionCandidatePicker.svelte';
  import MetricMeta from '$lib/components/MetricMeta.svelte';
  import TrackItem from '$lib/components/TrackItem.svelte';
  import ImagePicker from '$lib/components/ImagePicker.svelte';
  import { nowPlayingStore } from '$lib/stores/now-playing.svelte';
  import { isSpotifyId, queueEntity, hiddenAction } from '$lib/utils/entity-context';
  import { creditsModal } from '$lib/stores/credits-modal.svelte';
  import IconPlay from '$lib/icons/IconPlay.svelte';
  import IconQueue from '$lib/icons/IconQueue.svelte';
  import IconExternalLink from '$lib/icons/IconExternalLink.svelte';
  import IconShare from '$lib/icons/IconShare.svelte';
  import IconImage from '$lib/icons/IconImage.svelte';
  import IconPalette from '$lib/icons/IconPalette.svelte';
  import IconMerge from '$lib/icons/IconMerge.svelte';
  import IconArtist from '$lib/icons/IconArtist.svelte';
  import IconAlbum from '$lib/icons/IconAlbum.svelte';
  import IconStar from '$lib/icons/IconStar.svelte';
  import { canShare, publicHref, shareEntity } from '$lib/utils/share';
  import { parseCollectionKey, collectionKey, type CollectionMember } from '$lib/api';
  import { contextMenu } from '$lib/stores/context-menu.svelte';
  import { collectionsStore } from '$lib/stores/collections.svelte';
  import { collectionMembersModal } from '$lib/stores/collection-members-modal.svelte';
  import { renameEntity } from '$lib/utils/rename-entity';
  import { playCollection, renameCollection as renameCollectionAction, deleteCollection as deleteCollectionAction } from '$lib/utils/collection-actions';
  import { entityContextActions } from '$lib/utils/entity-context';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { errorMessage } from '$lib/utils/errors';
  import IconPlus from '$lib/icons/IconPlus.svelte';
  import IconEdit from '$lib/icons/IconEdit.svelte';
  import IconTrash from '$lib/icons/IconTrash.svelte';
  import { goto } from '$app/navigation';


  // id de la ruta [id]: $page tipa params como opcional aunque el router garantice que existe
  const albumId = $derived($page.params.id ?? '');

  let data = $state<AlbumDetail | null>(null);

  // merges en la misma lista que las relaciones del artista (ver shared/relations.ts):
  // lo que sigue hablando de merges se deriva de ahí por `kind`
  let mergedInto = $derived(data?.relations.find(r => r.kind === 'alias') ?? null);
  let mergedFrom = $derived((data?.relations ?? [])
    .filter(r => r.kind === 'absorbed')
    .map(r => ({ id: r.id, ruleId: r.ruleIds[0], name: r.name, imageUrl: r.imageUrl })));
  let loading = $state(true);
  // color extraído de la portada activa: es el valor por defecto del tinte y el "auto"
  // del picker de color, así que se calcula aunque haya un pick manual
  let coverRgb = $state<Rgb | null>(null);
  // color en vivo mientras el input nativo está abierto: tiñe sin guardar todavía
  let colorPreview = $state<string | null>(null);
  let pickerMode = $state<'image' | 'background' | 'color'>('image');
  // el tinte del hero: la vista previa, si no el pick manual del álbum, si no la portada
  let heroColor = $derived((hexToRgb(colorPreview ?? data?.album.color) ?? coverRgb)?.join(',') ?? '');
  let highlightedMonth = $state('');
  let metric = $state<RankingMetric>('time');
  let showCoverPicker = $state(false);
  let showMergeModal = $state(false);
  let showCollectionModal = $state(false);
  // esta página ES la de una colección cuando el id lo es: mismo componente, mismas
  // secciones y mismos ajustes, más la sección de miembros (ver shared/collections.ts)
  const collectionId = $derived(parseCollectionKey(albumId));
  let addingMember = $state(false);
  let mergeInitialStep = $state<'select' | 'remerge' | undefined>(undefined);
  let playActing = $state(false);
  let trackSort = $state<'ranked' | 'natural'>('ranked');
  let albumTrackDisplay = $state<AlbumTrackDisplay>('fill');
  let albumShowDuration = $state(true);
  let showAccolades = $state(true);
  let showPlaylistBadges = $state(true);
  let showGlobalRanks = $state(true);
  let trackGlobalRanks = $state<Record<string, number> | null>(null);
  let singleGlobalRanks = $state<Record<string, number> | null>(null);
  let naturalTracks = $state<TopTrackItem[] | null>(null);
  let loadingNatural = $state(false);
  let layout = $state<DetailLayout>(defaultLayout('album'));

  // posiciones, historial de ranking y trayectoria en charts: los leen los badges (y su
  // gráfica) y chart stats, y se piden a nivel de página según qué esté visible (ver EntityRanks).
  // `rankable` es $derived a propósito: el detalle se relee con cada play confirmado, y
  // leer `data` a pelo dentro del efecto relanzaría el escaneo de ranking cada vez
  let rankable = $derived(!!data && !mergedInto && !data.collection);
  const sectionShown = (key: string) => !layout.hidden.includes(key);
  const entityRanks = new EntityRanks(() => ({
    type: 'album',
    id: albumId,
    metric,
    ranks: rankable && sectionShown('rankingBadges'),
    chart: rankable && sectionShown('chartStats'),
  }));
  const fetchCtrl = createFetchController();
  // salir de la página cancela su carga: un fetch que ya nadie va a pintar seguía
  // ocupando la red, y en el servidor el trabajo que aún no había empezado
  onDestroy(() => fetchCtrl.abort());

  // lanzamiento del propio álbum + singles de adelanto ligados a él como eventos de las gráficas
  let releaseEvents = $derived.by<ChartEvent[]>(() => {
    if (!data) return [];
    const out: ChartEvent[] = [];
    if (data.album.releaseDate) {
      out.push({ id: data.album.id, date: data.album.releaseDate, label: data.album.name, kind: data.album.albumType === 'single' ? 'single' : 'album', imageUrl: data.album.imageUrl });
    }
    for (const s of data.relatedSingles ?? []) {
      out.push({ id: s.id, date: s.date, label: s.name, kind: 'single', imageUrl: s.imageUrl });
    }
    return out;
  });

  let displayTracks = $derived((trackSort === 'natural' && naturalTracks ? naturalTracks : data?.tracks ?? []).filter(t => t.playCount > 0));

  // duración total del álbum: suma del tracklist completo (ensureFullAlbumTracks
  // lo completa server-side, así que incluye también los tracks nunca escuchados)
  let albumLengthMs = $derived((data?.tracks ?? []).reduce((sum, t) => sum + (t.track?.durationMs ?? 0), 0));
  let trackSharePercents = $derived.by(() => {
    if (albumTrackDisplay === 'off') return undefined;
    const value = (t: TopTrackItem) => metric === 'plays' ? t.playCount : t.totalMs;
    const total = displayTracks.reduce((sum, t) => sum + value(t), 0);
    if (total === 0) return undefined;
    return displayTracks.map(t => (value(t) / total) * 100);
  });

  let hasMultipleCovers = $derived((data?.covers?.length ?? 0) > 1 || data?.album.imageUrl === null);

  function refreshCoverColor(imageUrl: string | null, signal?: AbortSignal) {
    if (!imageUrl) { coverRgb = null; return; }
    extractColor(imageUrl).then((rgb) => { if (!signal?.aborted) coverRgb = rgb; });
  }

  // renombrar y borrar (o dejar de vigilar, si es un álbum que viene) son las mismas
  // acciones que el menú contextual de su fila: ver utils/collection-actions.ts
  async function renameCollection() {
    if (collectionId === null || !data) return;
    if (await renameCollectionAction(collectionId, data.album.name)) await loadData(albumId);
  }

  async function deleteCollection() {
    if (collectionId === null || !data) return;
    const artistId = data.artists[0]?.id;
    if (await deleteCollectionAction(collectionId, data.album.name, !!data.upcoming)) goto(artistId ? `/artist/${artistId}` : '/');
  }

  async function removeMember(m: CollectionMember) {
    const id = collectionId;
    if (id === null) return;
    try {
      await api.removeCollectionMember(id, m.entityType, m.entityId);
      collectionsStore.invalidate();
      await loadData(albumId);
    } catch (e) {
      toastStore.show(errorMessage(e, 'Error removing the member'));
    }
  }

  // menú contextual de un miembro: sus acciones de siempre + sacarlo de la colección,
  // que es la única que sólo existe aquí
  function memberMenu(m: CollectionMember) {
    return (e: MouseEvent) => {
      contextMenu.open(e, [
        ...entityContextActions({ type: m.entityType, id: m.entityId, name: m.name, imageUrl: m.imageUrl, parentArtistId: m.artists[0]?.id }),
        { label: 'Remove from collection', icon: IconTrash, danger: true, onClick: () => removeMember(m) },
      ]);
    };
  }

  async function selectCover(imageUrl: string) {
    if (!data) return;
    await api.setAlbumCover(albumId, imageUrl);
    data = { ...data, album: { ...data.album, imageUrl } };
    refreshCoverColor(imageUrl);
  }

  // pick manual del color: null vuelve al extraído de la portada
  async function selectColor(color: string | null) {
    if (!data) return;
    colorPreview = null;
    await api.setAlbumColor(albumId, color);
    data = { ...data, album: { ...data.album, color } };
  }

  async function handleCoverUpload(file: File) {
    if (!data) return;
    const { imageUrl } = await api.uploadAlbumCover(albumId, file);
    data = {
      ...data,
      album: { ...data.album, imageUrl },
      covers: [{ id: 0, imageUrl, source: 'upload' as const, observedAt: new Date().toISOString() }, ...(data.covers ?? [])],
    };
    refreshCoverColor(imageUrl);
  }

  async function loadNaturalTracks(id: string) {
    if (naturalTracks || loadingNatural) return;
    loadingNatural = true;
    try {
      const result = await api.albumDetail(id, 'all', 'natural');
      naturalTracks = result.tracks;
    } catch {}
    loadingNatural = false;
  }

  // un álbum se reproduce por contexto; una colección no existe en spotify, así que se
  // manda su tracklist natural (cronológico, ver getCollectionTracks) como cola de uris.
  // Sólo lo que aportan sus miembros directos: un álbum absorbido por merge repetiría
  // los temas de su canónico
  async function play() {
    playActing = true;
    try {
      // una colección no tiene uri: su cola sale del servidor, la misma que la del menú
      // contextual de su fila y la de "Add to queue"
      if (collectionId === null) await nowPlayingStore.playContext({ context_uri: `spotify:album:${albumId}` });
      else await playCollection(collectionId);
    } catch {}
    playActing = false;
  }

  function toggleTrackSort(mode: 'ranked' | 'natural') {
    trackSort = mode;
    if (mode === 'natural' && !naturalTracks) {
      loadNaturalTracks(albumId);
    }
  }

  async function loadData(id: string) {
    const signal = fetchCtrl.reset();
    loading = true;
    try {
      const result = await api.albumDetail(id, 'all', metric === 'plays' ? 'plays' : 'time', signal);
      if (signal.aborted) return;
      // la colección de un álbum que venía ya es el disco: el servidor lo sirve con su id
      if (result.album.id !== id) return void goto(`/album/${result.album.id}`, { replaceState: true });
      data = result;
      // posición all-time de cada item listado: fetch aparte no bloqueante (un scan por tipo)
      if (showGlobalRanks) {
        const sort = metric === 'plays' ? 'plays' : 'time';
        if (result.tracks.length > 0) {
          api.rankingsBatch('track', result.tracks.map(t => t.trackId), sort, signal)
            .then(r => { if (!signal.aborted) trackGlobalRanks = r; })
            .catch(() => {});
        }
        if ((result.relatedSingles ?? []).length > 0) {
          api.rankingsBatch('album', result.relatedSingles.map(s => s.id), sort, signal)
            .then(r => { if (!signal.aborted) singleGlobalRanks = r; })
            .catch(() => {});
        }
      }
      refreshCoverColor(result.album.imageUrl, signal);
    } catch (e) {
      if (isAbortError(e)) return;
      throw e;
    } finally {
      if (!signal.aborted) loading = false;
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
      const id = albumId;
      if (!id || !batchTouches(batch.updates, 'albums', id)) return;
      invalidateEntityDetail('album', id)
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
    albumTrackDisplay = getAlbumTrackDisplay();
    albumShowDuration = getAlbumShowDuration();
    showAccolades = getShowAccolades();
    showPlaylistBadges = getShowPlaylistBadges();
    showGlobalRanks = getShowGlobalRanks();
    layout = getDetailLayout('album');
    initialized = true;
  });

  $effect(() => {
    const id = albumId;
    void metric;
    // merges, colecciones y créditos corregidos (ver attributionVersion): la línea de
    // pertenencia y los badges de esta página dependen de las colecciones, y los
    // artistas del hero y de cada fila, de los créditos
    void attributionVersion();
    if (!initialized || !id) return;
    // resetear al cambiar de álbum para mostrar spinner
    if (id !== prevId) {
      data = null;
      naturalTracks = null;
      trackSort = 'ranked';
      trackGlobalRanks = null;
      singleGlobalRanks = null;
      prevId = id;
    }
    loadData(id);
  });

</script>

{#if loading && !data}
  <div class="loading"><div class="spinner"></div></div>
{:else if data}
  {@const d = data}
  {#if heroColor}
    <div class="detail-color-bg" style="background: linear-gradient(180deg, rgba({heroColor},0.18) 0%, transparent 100%);"></div>
  {/if}

  <!-- despacha cada sección configurable por su key (ver detail-layout.ts) -->
  {#snippet sec(key: string)}
    {#if key === 'stats'}
      <section class="detail-section">
        <StatsGrid stats={d.stats} flash={statFlashStore.isFlashing(albumId)} />
      </section>
    {:else if key === 'rankingBadges'}
      {#if !mergedInto && !d.collection}
        <section class="detail-section">
          <RankingBadges entityType="album" entityId={albumId} ranks={entityRanks} bind:highlightedMonth />
        </section>
      {/if}
    {:else if key === 'chartStats'}
      {#if !mergedInto && !d.collection}
        <section class="detail-section">
          <ChartStats entityType="album" ranks={entityRanks} bind:highlightedMonth />
        </section>
      {/if}
    {:else if key === 'activity'}
      <!-- misma condición que la propia gráfica: sin serie no hay sección -->
      {#if d.series.length > 1}
        <section class="detail-section">
          <ActivityChart entityType="album" series={d.series} {metric} events={releaseEvents} linkCharts={rankable} bind:highlightedMonth />
        </section>
      {/if}
    {:else if key === 'tracks'}
      {#if d.tracks.length > 0}
        <section class="detail-section">
          <div class="section-header">
            <h2 class="section-title">Tracks</h2>
            <div class="track-sort-toggle">
              <button class:active={trackSort === 'ranked'} onclick={() => toggleTrackSort('ranked')}>Ranked</button>
              <button class:active={trackSort === 'natural'} onclick={() => toggleTrackSort('natural')}># Order</button>
            </div>
          </div>
          {#if trackSort === 'natural' && loadingNatural}
            <div class="loading"><div class="spinner"></div></div>
          {:else if trackSort === 'natural'}
            <TrackList items={displayTracks} showRank ranks={displayTracks.map(t => t.track?.trackNumber ?? undefined)} {metric} fillPercents={albumTrackDisplay === 'fill' ? trackSharePercents : undefined} percentLabels={albumTrackDisplay === 'percent' ? trackSharePercents : undefined} showDuration={albumShowDuration} showAccolades={showAccolades} showLibraryBadges={showPlaylistBadges} globalRanks={trackGlobalRanks} />
          {:else}
            <TrackList items={displayTracks} showRank {metric} fillPercents={albumTrackDisplay === 'fill' ? trackSharePercents : undefined} percentLabels={albumTrackDisplay === 'percent' ? trackSharePercents : undefined} showDuration={albumShowDuration} showAccolades={showAccolades} showLibraryBadges={showPlaylistBadges} globalRanks={trackGlobalRanks} />
          {/if}
        </section>
      {/if}
    {:else if key === 'members'}
      <!-- sólo en un álbum lógico: un disco de verdad no tiene miembros -->
      {#if collectionId !== null}
        <section class="detail-section">
          <div class="section-header">
            <h2 class="section-title">Members</h2>
            <button class="show-all-btn" onclick={() => { addingMember = !addingMember; }}>
              <IconPlus size={13} /> Add
            </button>
          </div>
          {#if addingMember}
            <div class="card member-picker">
              <!-- el picker sólo ofrece lo acreditado a este artista: es lo único que
                   el servidor deja entrar en una colección suya -->
              <CollectionCandidatePicker collectionId={collectionId} onadded={() => loadData(albumId)} />
            </div>
          {/if}
          <div class="track-list">
            {#each d.members ?? [] as m (m.entityType + m.entityId)}
              {#snippet memberSubtitle()}
                <span>{[m.entityType === 'album' ? 'Album' : 'Track', m.artists.map(a => a.name).join(', ')].filter(Boolean).join(' · ')}</span>
              {/snippet}
              {#snippet memberMeta()}
                <MetricMeta playCount={m.playCount} totalMs={m.totalMs} {metric} />
              {/snippet}
              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <div oncontextmenu={memberMenu(m)}>
                <TrackItem
                  name={m.name}
                  nameHref={m.entityType === 'album' ? `/album/${m.entityId}` : `/track/${m.entityId}`}
                  imageUrl={m.imageUrl}
                  subtitle={memberSubtitle}
                  meta={memberMeta}
                />
              </div>
            {:else}
              <div class="empty-state">
                Nothing in this collection yet. Add albums or loose tracks of {d.artists[0]?.name ?? 'this artist'} and they will rank together as one.
              </div>
            {/each}
          </div>
        </section>
      {/if}
    {:else if key === 'singles'}
      {#if (d.relatedSingles ?? []).length > 0}
        <section class="detail-section">
          <h2 class="section-title">Singles</h2>
          <!-- van por fecha de lanzamiento (el servidor ordena por release_date), no por
               escuchas: sin columna de puesto, que RankCell la pintaría con medallas -->
          <div class="track-list singles-list">
            {#each d.relatedSingles as s (s.id)}
              {#snippet singleSubtitle()}{s.date}{/snippet}
              {#snippet singleMeta()}
                <MetricMeta playCount={s.playCount} totalMs={s.totalMs} {metric} />
              {/snippet}
              <TrackItem
                href="/album/{s.id}"
                imageUrl={s.imageUrl}
                name={s.name}
                globalRank={singleGlobalRanks?.[s.id]}
                isLive={nowPlayingStore.isLive('album', s.id)}
                entity={{ type: 'album', id: s.id, name: s.name, imageUrl: s.imageUrl, parentArtistId: d.artists[0]?.id }}
                subtitle={singleSubtitle}
                meta={singleMeta}
              />
            {/each}
          </div>
        </section>
      {/if}
    {:else if key === 'relations'}
      {#if d.relations.length > 0}
        <section class="detail-section">
          <EntityRelations
            entityType="album"
            entity={{ id: d.album.id, name: d.album.name, imageUrl: d.album.imageUrl }}
            relations={d.relations}
            {metric}
            parentArtistId={d.artists[0]?.id}
            onManageMerges={() => { mergeInitialStep = undefined; showMergeModal = true; }}
          />
        </section>
      {/if}
    {:else if key === 'review'}
      <!-- siempre presente: sin valoración, sus estrellas son donde se valora -->
      <section class="detail-section">
        <AlbumRating {albumId} rating={d.rating ?? null} onchange={(r) => { if (data) data.rating = r; }} />
      </section>
    {:else if key === 'recentPlays'}
      {#if d.recentPlays.length > 0}
        <section class="detail-section">
          <RecentPlaysRail entityType="album" entityId={albumId} initial={d.recentPlays} historyHref={`/history?album=${albumId}`} />
        </section>
      {/if}
    {/if}
  {/snippet}

  <div class="detail-body">
    <div class="detail-main">
  <div class="detail-hero-row">
    <div class="detail-hero">
      <ImagePicker
        imageUrl={data.album.imageUrl}
        images={data.covers ?? []}
        alt={data.album.name}
        noun="cover"
        bind:open={showCoverPicker}
        bind:mode={pickerMode}
        color={data.album.color}
        defaultColor={coverRgb ? rgbToHex(coverRgb) : null}
        onSelect={selectCover}
        onUpload={handleCoverUpload}
        onSetColor={selectColor}
        onPreviewColor={(c) => { colorPreview = c; }}
      />
      <div class="detail-header-info">
        <!-- una colección del barrido de álbumes que vienen ES ese álbum hasta que sale -->
        {#if collectionId !== null}<div class="data-label">{data.upcoming ? 'Upcoming album' : 'Collection'}</div>{/if}
        <h1>{data.album.name}{#if nowPlayingStore.isLive('album', albumId)}<span class="live-badge"><span class="live-dot"></span> Live</span>{/if}{#if mergedInto}<AliasBadge entityType="album" target={mergedInto} />{/if}<HiddenBadge entityType="album" id={albumId} /></h1>
        <p class="detail-subtitle">
          {#each data.artists as artist, i}
            <a href="/artist/{artist.id}">{artist.name}</a>{#if i < data.artists.length - 1}{', '}{/if}
          {/each}
        </p>
        {#if data.album.releaseDate || data.album.totalTracks || albumLengthMs > 0 || data.upcoming || data.rating}
          <p class="detail-meta-line">
            {#if data.upcoming}<span class="meta-stat">Out {formatCalendarDate(data.upcoming.releaseDate)}</span>{/if}
            {#if data.album.releaseDate}<span class="meta-stat">{data.album.releaseDate}</span>{/if}
            {#if data.album.totalTracks}<span class="meta-stat">{data.album.totalTracks} tracks</span>{/if}
            {#if albumLengthMs > 0}<span class="meta-stat">{formatDuration(albumLengthMs)}</span>{/if}
            <ArtistRankStats entityType="album" entityId={albumId} artists={data.artists} {metric} ranked={rankable} />
            <!-- la valoración vive en su sección (review): aquí sólo la cifra, que lleva a ella
                 salvo que el usuario la haya ocultado -->
            {#if data.rating}
              {@const ratingTitle = `Your rating: ${data.rating.rating}/${ALBUM_RATING_MAX}`}
              {#if sectionShown('review')}
                <a class="meta-stat meta-rating" href="#{REVIEW_ANCHOR}" title={ratingTitle}><span class="icon-text"><IconStar size={12} filled />{data.rating.rating}</span></a>
              {:else}
                <span class="meta-stat meta-rating" title={ratingTitle}><span class="icon-text"><IconStar size={12} filled />{data.rating.rating}</span></span>
              {/if}
            {/if}
          </p>
        {/if}
        {#if data.collection}
          <!-- mientras esté en una colección es ELLA quien rankea por este álbum: la
               página lo dice en vez de enseñar unos badges que ya no existen -->
          <p class="detail-meta-line">
            Part of <a href="/album/{collectionKey(data.collection.id)}">{data.collection.name}</a>
          </p>
        {/if}
        {#if data.notes}<p class="detail-meta-line">{data.notes}</p>{/if}
      </div>
    </div>
    <div class="hero-actions">
      {#if isSpotifyId(albumId) || (data.members?.length ?? 0) > 0}
        <button class="play-entity-btn" title="Play on Spotify" disabled={playActing} onclick={play}>
          <IconPlay />
        </button>
      {/if}
      <div class="hero-actions-end">
        <!-- un alias o un miembro de colección no tiene records propios (son del grupo),
             pero sí puede estar en una lista de favoritos -->
        <Accolades entityType="album" entityId={albumId} showRecords={!mergedInto && !data.collection} favourites />
        <EntityActionsMenu
          title="Actions"
          actions={[
            ...(isSpotifyId(albumId) ? [
              { label: 'Add to queue', icon: IconQueue, onClick: () => queueEntity('album', albumId) },
              { label: 'View in Spotify', icon: IconExternalLink, onClick: () => window.open(`https://open.spotify.com/album/${albumId}`, '_blank') },
            ] : []),
            ...(canShare() ? [{ label: 'Share', icon: IconShare, onClick: () => shareEntity(data?.album?.name ?? 'Album', publicHref()) }] : []),
            // una entrada por modal, no por pestaña ni por paso: el picker ya trae
            // portada/color y el modal de merges su botón de auto-merge
            { label: 'Cover & color', icon: IconImage, onClick: () => { pickerMode = 'image'; showCoverPicker = true; } },
            // un álbum lógico no se mergea (no es un lanzamiento) ni se mete en otra
            // colección: anidarlas contaría sus plays dos veces
            ...(collectionId === null ? [
              { label: 'Relations', icon: IconMerge, onClick: () => { mergeInitialStep = undefined; showMergeModal = true; } },
              { label: data?.collection ? 'Collection' : 'Add to a collection', icon: IconAlbum, onClick: () => { showCollectionModal = true; } },
              { label: 'Credits', icon: IconArtist, onClick: () => data && creditsModal.open({ type: 'album', entity: { id: albumId, name: data.album.name, imageUrl: data.album.imageUrl } }) },
              { label: 'Rename', icon: IconEdit, onClick: () => { if (data) renameEntity('album', albumId, data.album.name); } },
            ] : [
              // sus "Relations" son lo que tiene dentro: una colección no se mergea
              { label: 'Relations', icon: IconMerge, onClick: () => collectionId !== null && data && collectionMembersModal.open({ id: collectionId, name: data.album.name }) },
              { label: 'Rename', icon: IconEdit, onClick: renameCollection },
              { label: data?.upcoming ? 'Stop tracking' : 'Delete collection', icon: IconTrash, danger: true, onClick: deleteCollection },
            ]),
            hiddenAction('album', albumId),
          ]}
        />
      </div>
    </div>
  </div>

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

{#if data && data.artists[0] && collectionId === null}
  <CollectionModal
    bind:show={showCollectionModal}
    artistId={data.artists[0].id}
    artistName={data.artists[0].name}
    entity={{ type: 'album', id: albumId, name: data.album.name, imageUrl: data.album.imageUrl }}
    memberOfId={data.collection?.id ?? null}
    onChanged={() => loadData(albumId)}
  />
{/if}

{#if data && collectionId === null}
  <MergeEntityModal
    bind:show={showMergeModal}
    entityType="album"
    target={{ id: data.album.id, name: data.album.name, imageUrl: data.album.imageUrl }}
    parentId={data.artists[0]?.id ?? ''}
    existingMerges={mergedFrom}
    initialStep={mergeInitialStep}
    onMerged={() => { mergeInitialStep = undefined; }}
  />
{/if}

<style>
  .member-picker {
    padding: 0.75rem;
  }
  .track-sort-toggle {
    display: flex;
    gap: 2px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 2px;
  }
  .track-sort-toggle button {
    background: none;
    border: none;
    color: var(--text-muted);
    padding: 0.2rem 0.6rem;
    border-radius: var(--radius);
    cursor: pointer;
    font-size: var(--fs-sm);
    font-weight: 500;
    transition: all 0.05s;
  }
  .track-sort-toggle button:hover {
    color: var(--text);
  }
  .track-sort-toggle button.active {
    background: var(--accent);
    color: #fff;
  }
</style>
