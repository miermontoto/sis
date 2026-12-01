<script lang="ts">
  import { isAbortError } from '$lib/utils/errors';
  import { attributionVersion } from '$lib/stores/attribution';
  import { playUpdatesStore, batchTouches } from '$lib/stores/play-updates.svelte';
  import { invalidateEntityDetail } from '$lib/utils/optimistic-play';
  import { statFlashStore } from '$lib/stores/stat-flash.svelte';
  import { page } from '$app/stores';
  import { onMount, onDestroy, untrack } from 'svelte';
  import { api, createFetchController, type TrackDetail, type RankingMetric, getRankingMetric } from '$lib/api';
  import { getDetailLayout } from '$lib/api/settings';
  import { defaultLayout, type DetailLayout } from '$lib/detail-layout';
  import { shortcutStore } from '$lib/stores/keyboard-shortcuts.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { formatTrackLength, formatNumber, formatDate, formatShortDate, localDateKey } from '$lib/utils/format';
  import type { ChartEvent } from '$lib/utils/chart';
  import { compareByMetric } from '$lib/utils/library-items';
  import { resolveEntityColor } from '$lib/utils/color';
  import RecentPlaysRail from '$lib/components/RecentPlaysRail.svelte';
  import TrackItem from '$lib/components/TrackItem.svelte';
  import MetricMeta from '$lib/components/MetricMeta.svelte';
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
  import CollectionModal from '$lib/components/CollectionModal.svelte';
  import { collectionKey } from '$lib/api';
  import MergeEntityModal from '$lib/components/MergeEntityModal.svelte';
  import { nowPlayingStore } from '$lib/stores/now-playing.svelte';
  import { isSpotifyId, queueEntity, hiddenAction } from '$lib/utils/entity-context';
  import { creditsModal } from '$lib/stores/credits-modal.svelte';
  import IconPlay from '$lib/icons/IconPlay.svelte';
  import IconHeartFilled from '$lib/icons/IconHeartFilled.svelte';
  import IconHeartOutline from '$lib/icons/IconHeartOutline.svelte';
  import IconQueue from '$lib/icons/IconQueue.svelte';
  import IconExternalLink from '$lib/icons/IconExternalLink.svelte';
  import IconShare from '$lib/icons/IconShare.svelte';
  import IconMerge from '$lib/icons/IconMerge.svelte';
  import IconArtist from '$lib/icons/IconArtist.svelte';
  import IconAlbum from '$lib/icons/IconAlbum.svelte';
  import IconEdit from '$lib/icons/IconEdit.svelte';
  import { renameEntity } from '$lib/utils/rename-entity';
  import PlaylistPopover from '$lib/components/PlaylistPopover.svelte';
  import { playlistMembershipStore } from '$lib/stores/playlist-membership.svelte';
  import { canShare, publicHref, shareEntity } from '$lib/utils/share';

  // id de la ruta [id]: $page tipa params como opcional aunque el router garantice que existe
  const trackId = $derived($page.params.id ?? '');

  let data = $state<TrackDetail | null>(null);

  // merges en la misma lista que las relaciones del artista (ver shared/relations.ts):
  // lo que sigue hablando de merges se deriva de ahí por `kind`
  let mergedInto = $derived(data?.relations.find(r => r.kind === 'alias') ?? null);
  let mergedFrom = $derived((data?.relations ?? [])
    .filter(r => r.kind === 'absorbed')
    .map(r => ({ id: r.id, ruleId: r.ruleIds[0], name: r.name, imageUrl: r.imageUrl })));
  let loading = $state(true);
  let heroColor = $state('');
  let highlightedMonth = $state('');
  let metric = $state<RankingMetric>('time');
  let showMergeModal = $state(false);
  let showCollectionModal = $state(false);
  let playActing = $state(false);
  // el corazón del hero sale del store compartido: darle aquí o en una fila de
  // una lista es la misma acción sobre el mismo dato
  let isLiked = $derived(playlistMembershipStore.isLiked(trackId) === true);
  let likeLoading = $derived(isSpotifyId(trackId) && playlistMembershipStore.isLiked(trackId) === undefined);
  let likeActing = $state(false);
  let editingDuration = $state(false);
  let durationInput = $state('');
  let recheckingDuration = $state(false);
  let layout = $state<DetailLayout>(defaultLayout('track'));

  // posiciones, historial de ranking y trayectoria en charts: los leen los badges (y su
  // gráfica) y chart stats, y se piden a nivel de página según qué esté visible (ver EntityRanks).
  // `rankable` es $derived a propósito: el detalle se relee con cada play confirmado, y
  // leer `data` a pelo dentro del efecto relanzaría el escaneo de ranking cada vez
  let rankable = $derived(!!data && !mergedInto);
  const sectionShown = (key: string) => !layout.hidden.includes(key);
  const entityRanks = new EntityRanks(() => ({
    type: 'track',
    id: trackId,
    metric,
    ranks: rankable && sectionShown('rankingBadges'),
    chart: rankable && sectionShown('chartStats'),
  }));
  const fetchCtrl = createFetchController();

  // foco al abrir la edición inline: el atributo autofocus es un antipatrón de a11y
  function focusOnMount(node: HTMLInputElement) { node.focus(); }

  // lanzamientos de los álbumes donde aparece el track (single vs álbum) como eventos de las gráficas
  let releaseEvents = $derived.by<ChartEvent[]>(() => {
    if (!data) return [];
    const seen = new Set<string>();
    const out: ChartEvent[] = [];
    const push = (id: string, name: string, date: string | null | undefined, type: string | null | undefined, imageUrl: string | null | undefined) => {
      if (!date || seen.has(id)) return;
      seen.add(id);
      out.push({ id, date, label: name, kind: type === 'single' ? 'single' : 'album', imageUrl });
    };
    if (data.track.album) push(data.track.album.id, data.track.album.name, data.track.album.releaseDate, data.track.album.albumType, data.track.album.imageUrl);
    for (const b of data.albumBreakdown) push(b.albumId, b.album.name, b.album.releaseDate, b.album.albumType, b.album.imageUrl);
    return out;
  });

  // el servidor ordena "played in" y las versiones por plays; el orden (y las medallas)
  // sigue a la métrica elegida aquí, para no partir la cache del detalle por métrica
  let albumBreakdown = $derived(data ? [...data.albumBreakdown].sort(compareByMetric(metric)) : []);
  let versions = $derived(data ? [...data.versions].sort(compareByMetric(metric)) : []);

  async function loadData(id: string) {
    const signal = fetchCtrl.reset();
    loading = true;
    try {
      const result = await api.trackDetail(id, 'all', signal);
      if (signal.aborted) return;
      data = result;
      // el detalle ya trae sus playlists: sembrarlas evita volver a preguntarlas
      // y deja al store como única verdad para el popover del hero
      playlistMembershipStore.seed(id, result.playlists);
      // el tinte sale del álbum: su color manual si lo tiene, si no el de la portada
      const album = result.track.album;
      if (album?.color || album?.imageUrl) {
        resolveEntityColor(album.color, album.imageUrl).then(([r, g, b]) => {
          if (!signal.aborted) heroColor = `${r},${g},${b}`;
        });
      } else {
        heroColor = '';
      }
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
      const id = trackId;
      if (!id || !batchTouches(batch.updates, 'tracks', id)) return;
      invalidateEntityDetail('track', id)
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
    layout = getDetailLayout('track');
    initialized = true;
    shortcutStore.registerPageShortcuts(
      [{ key: 'Q', description: 'Add to queue', category: 'page' }],
      (e) => {
        if (e.key.toLowerCase() === 'q' && isSpotifyId(trackId)) {
          e.preventDefault();
          queueEntity('track', trackId);
          return true;
        }
        return false;
      },
    );
  });
  onDestroy(() => {
    shortcutStore.unregisterPageShortcuts();
    // salir de la página cancela su carga (ver el detalle de artista)
    fetchCtrl.abort();
  });

  $effect(() => {
    const id = trackId;
    // merges, colecciones y créditos corregidos (ver attributionVersion); los artistas
    // del hero salen de los créditos
    void attributionVersion();
    if (!initialized || !id) return;
    if (id !== prevId) {
      data = null;
      prevId = id;
    }
    loadData(id);
    // `untrack`: ensure() LEE la pertenencia de este tema y loadData() la ESCRIBE
    // (seed con las playlists del DTO), así que sin él la respuesta reejecuta el
    // efecto, que vuelve a cargar, que vuelve a sembrar... y la página se cuelga
    if (isSpotifyId(id)) untrack(() => playlistMembershipStore.ensure([id]));
  });

  async function toggleLike() {
    const id = trackId;
    if (!id || likeActing) return;
    likeActing = true;
    try {
      await playlistMembershipStore.toggleLiked(id);
    } finally {
      likeActing = false;
    }
  }

  function parseDurationInput(val: string): number | null {
    // acepta "3:45", "3m45s", "225" (segundos)
    let match = val.match(/^(\d+):(\d{1,2})$/);
    if (match) return (parseInt(match[1]) * 60 + parseInt(match[2])) * 1000;
    match = val.match(/^(\d+)m\s*(\d{1,2})s?$/);
    if (match) return (parseInt(match[1]) * 60 + parseInt(match[2])) * 1000;
    match = val.match(/^(\d+)$/);
    if (match) return parseInt(match[1]) * 1000;
    return null;
  }

  async function saveDuration() {
    const ms = parseDurationInput(durationInput);
    if (ms === null || !data) return;
    try {
      await api.updateTrackDuration(trackId, ms);
      data.track.durationMs = ms;
    } catch (e) {
      console.error('error actualizando duración:', e);
    }
    editingDuration = false;
  }

  async function recheckDuration() {
    if (recheckingDuration || !data) return;
    recheckingDuration = true;
    try {
      const res = await api.refreshTrackDuration(trackId);
      data.track.durationMs = res.durationMs;
      if (res.changed) {
        toastStore.show(`Duración actualizada: ${formatTrackLength(res.durationMs)}`);
      } else {
        toastStore.show('Duración correcta');
      }
    } catch {
      toastStore.show('Error al consultar Spotify');
    } finally {
      recheckingDuration = false;
    }
  }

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
        <StatsGrid stats={d.stats} flash={statFlashStore.isFlashing(trackId)} />
      </section>
    {:else if key === 'rankingBadges'}
      {#if !mergedInto}
        <section class="detail-section">
          <RankingBadges entityType="track" entityId={trackId} ranks={entityRanks} bind:highlightedMonth />
        </section>
      {/if}
    {:else if key === 'chartStats'}
      {#if !mergedInto}
        <section class="detail-section">
          <ChartStats entityType="track" ranks={entityRanks} bind:highlightedMonth />
        </section>
      {/if}
    {:else if key === 'albumBreakdown'}
      {#if albumBreakdown.length > 1}
        <section class="detail-section">
          <h2 class="section-title">Played in</h2>
          <!-- el DTO no trae los artistas de cada álbum: el padre del menú es el
               principal del tema, que casi siempre es el del álbum -->
          <div class="track-list">
            {#each albumBreakdown as item, i (item.albumId)}
              {#snippet albumSubtitle()}{item.album.releaseDate ?? ''}{/snippet}
              {#snippet albumMeta()}
                <MetricMeta playCount={item.playCount} totalMs={item.totalMs} {metric} />
              {/snippet}
              <TrackItem
                href="/album/{item.album.id}"
                rank={i + 1}
                imageUrl={item.album.imageUrl}
                name={item.album.name}
                isLive={nowPlayingStore.isLive('album', item.album.id)}
                entity={{ type: 'album', id: item.album.id, name: item.album.name, imageUrl: item.album.imageUrl, parentArtistId: d.track.artists[0]?.id }}
                subtitle={albumSubtitle}
                meta={albumMeta}
              />
            {/each}
          </div>
        </section>
      {/if}
    {:else if key === 'activity'}
      <!-- misma condición que la propia gráfica: sin serie no hay sección -->
      {#if d.series.length > 1}
        <section class="detail-section">
          <ActivityChart entityType="track" series={d.series} {metric} events={releaseEvents} linkCharts={rankable} bind:highlightedMonth />
        </section>
      {/if}
    {:else if key === 'versions'}
      {#if versions.length > 0}
        <section class="detail-section">
          <h2 class="section-title">Versions</h2>
          <!-- filas de TrackItem como el resto de listas: con ellas llegan el menú
               contextual, el ecualizador de lo que suena y MetricMeta. Una versión
               comparte artista principal por definición, de ahí el padre del menú -->
          <div class="track-list versions-list">
            {#each versions as v, i (v.trackId)}
              {#snippet versionSubtitle()}{v.album?.name ?? ''}{/snippet}
              {#snippet versionMeta()}
                <MetricMeta playCount={v.playCount} totalMs={v.totalMs} {metric} />
              {/snippet}
              <TrackItem
                href={v.isCurrent ? undefined : `/track/${v.trackId}`}
                rank={i + 1}
                imageUrl={v.album?.imageUrl}
                name={v.name}
                isLive={nowPlayingStore.isLive('track', v.trackId)}
                entity={{ type: 'track', id: v.trackId, name: v.name, imageUrl: v.album?.imageUrl ?? null, parentArtistId: d.track.artists[0]?.id }}
                subtitle={versionSubtitle}
                meta={versionMeta}
              />
            {/each}
          </div>
        </section>
      {/if}
    {:else if key === 'relations'}
      {#if d.relations.length > 0}
        <section class="detail-section">
          <EntityRelations
            entityType="track"
            entity={{ id: d.track.id, name: d.track.name, imageUrl: d.track.album?.imageUrl ?? null }}
            relations={d.relations}
            {metric}
            parentArtistId={d.track.artists[0]?.id}
            onManageMerges={() => { showMergeModal = true; }}
          />
        </section>
      {/if}
    {:else if key === 'recentPlays'}
      {#if d.recentPlays.length > 0}
        <section class="detail-section">
          <RecentPlaysRail entityType="track" entityId={trackId} initial={d.recentPlays} historyHref={`/history?track=${trackId}`} />
        </section>
      {/if}
    {/if}
  {/snippet}

  <div class="detail-body">
    <div class="detail-main">
  <div class="detail-hero-row">
    <div class="detail-hero">
      {#if data.track.album}
        <a class="cover-link" href="/album/{data.track.album.id}" aria-label="View album {data.track.album.name}">
          {#if data.track.album.imageUrl}
            <img class="detail-image" src={data.track.album.imageUrl} alt={data.track.album.name} />
          {:else}
            <div class="detail-image detail-image--placeholder"></div>
          {/if}
        </a>
      {:else}
        <div class="detail-image detail-image--placeholder"></div>
      {/if}
      <div class="detail-header-info">
        <h1>{data.track.name}{#if nowPlayingStore.isLive('track', trackId)}<span class="live-badge"><span class="live-dot"></span> Live</span>{/if}{#if mergedInto}<AliasBadge entityType="track" target={mergedInto} />{/if}<HiddenBadge entityType="track" id={trackId} /></h1>
        <p class="detail-subtitle">
          {#each data.track.artists as artist, i}
            <a href="/artist/{artist.id}">{artist.name}</a>{#if i < data.track.artists.length - 1}{', '}{/if}
          {/each}
        </p>
        {#if data.collection}
          <!-- `direct: false` = entra por su álbum, así que desde aquí no se puede
               sacar; el sitio es la página del álbum -->
          <p class="detail-meta-line">
            {data.collection.direct ? 'In' : 'Through its album, in'}
            <a href="/album/{collectionKey(data.collection.id)}">{data.collection.name}</a>
          </p>
        {/if}
        {#if data.track.album}
          <p class="detail-album">
            <a class="meta-stat" href="/album/{data.track.album.id}">{data.track.album.name}</a>
            {#if data.track.album.releaseDate}
              <span class="detail-meta meta-stat">{data.track.album.releaseDate}</span>
            {/if}
            <span class="detail-meta meta-stat">
              {#if !isSpotifyId(trackId) && editingDuration}
                <input
                  class="duration-input"
                  type="text"
                  placeholder="3:45"
                  bind:value={durationInput}
                  onkeydown={(e) => { if (e.key === 'Enter') saveDuration(); if (e.key === 'Escape') editingDuration = false; }}
                  use:focusOnMount
                />
              {:else if !isSpotifyId(trackId)}
                <button class="duration-edit-btn" title="Editar duración" onclick={() => { editingDuration = true; durationInput = ''; }}>
                  {data.track.durationMs > 0 ? formatTrackLength(data.track.durationMs) : '??:??'}
                </button>
              {:else}
                <button type="button" class="detail-meta duration-recheck" title="Doble click para recomprobar duración" ondblclick={recheckDuration} onkeydown={(e) => { if (e.key === 'Enter') recheckDuration(); }}>
                  {#if recheckingDuration}...{:else}{formatTrackLength(data.track.durationMs)}{/if}
                </button>
              {/if}
            </span>
            <ArtistRankStats entityType="track" entityId={trackId} artists={data.track.artists} {metric} ranked={rankable} />
          </p>
        {:else}
          <p class="detail-album">
            <span class="detail-meta meta-stat">
              {#if !isSpotifyId(trackId) && editingDuration}
                <input
                  class="duration-input"
                  type="text"
                  placeholder="3:45"
                  bind:value={durationInput}
                  onkeydown={(e) => { if (e.key === 'Enter') saveDuration(); if (e.key === 'Escape') editingDuration = false; }}
                  use:focusOnMount
                />
              {:else if !isSpotifyId(trackId)}
                <button class="duration-edit-btn" title="Editar duración" onclick={() => { editingDuration = true; durationInput = ''; }}>
                  {data.track.durationMs > 0 ? formatTrackLength(data.track.durationMs) : '??:??'}
                </button>
              {:else}
                <button type="button" class="detail-meta duration-recheck" title="Doble click para recomprobar duración" ondblclick={recheckDuration} onkeydown={(e) => { if (e.key === 'Enter') recheckDuration(); }}>
                  {#if recheckingDuration}...{:else}{formatTrackLength(data.track.durationMs)}{/if}
                </button>
              {/if}
            </span>
            <ArtistRankStats entityType="track" entityId={trackId} artists={data.track.artists} {metric} ranked={rankable} />
          </p>
        {/if}
      </div>
    </div>
    <div class="hero-actions">
      {#if isSpotifyId(trackId)}
        <button
          class="play-entity-btn"
          title="Play on Spotify"
          disabled={playActing}
          onclick={async () => {
            playActing = true;
            await nowPlayingStore.playContext({ uris: [`spotify:track:${trackId}`] });
            playActing = false;
          }}
        >
          <IconPlay />
        </button>
        <!-- la pertenencia se sirve del store compartido con las filas de las
             listas (sembrado con lo que ya trae el detalle), para que añadir aquí
             se vea allí y al revés -->
        <PlaylistPopover
          trackId={trackId}
          inPlaylists={playlistMembershipStore.get(trackId) ?? data.playlists}
          onAdd={(pl) => playlistMembershipStore.add(trackId, pl)}
          onRemove={(id) => playlistMembershipStore.remove(trackId, id)}
        >
          {#snippet likeButton()}
            <button
              class="like-btn"
              class:like-btn--liked={isLiked}
              title={likeLoading ? 'Loading...' : isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
              disabled={likeActing || likeLoading}
              onclick={toggleLike}
            >
              {#if likeLoading}
                <span class="btn-spinner"></span>
              {:else if isLiked}
                <IconHeartFilled />
              {:else}
                <IconHeartOutline />
              {/if}
            </button>
          {/snippet}
        </PlaylistPopover>
      {/if}
      <div class="hero-actions-end">
        <Accolades
          entityType="track"
          entityId={trackId}
          showRecords={!mergedInto}
          favourites
          concerts={data.liveConcerts ?? []}
        />
        <EntityActionsMenu
          title="Actions"
          actions={[
            ...(isSpotifyId(trackId) ? [
              { label: 'Add to queue', icon: IconQueue, onClick: () => queueEntity('track', trackId) },
              { label: 'View in Spotify', icon: IconExternalLink, onClick: () => window.open(`https://open.spotify.com/track/${trackId}`, '_blank') },
            ] : []),
            ...(canShare() ? [{ label: 'Share', icon: IconShare, onClick: () => shareEntity(data?.track?.name ?? 'Track', publicHref()) }] : []),
            { label: 'Relations', icon: IconMerge, onClick: () => { showMergeModal = true; } },
            { label: data?.collection ? 'Collection' : 'Add to a collection', icon: IconAlbum, onClick: () => { showCollectionModal = true; } },
            { label: 'Credits', icon: IconArtist, onClick: () => data && creditsModal.open({ type: 'track', entity: { id: trackId, name: data.track.name, imageUrl: data.track.album?.imageUrl ?? null } }) },
            hiddenAction('track', trackId),
            { label: 'Rename', icon: IconEdit, onClick: () => { if (data) renameEntity('track', trackId, data.track.name); } },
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

{#if data}
  <MergeEntityModal
    bind:show={showMergeModal}
    entityType="track"
    target={{ id: data.track.id, name: data.track.name, imageUrl: data.track.album?.imageUrl ?? null }}
    parentId={data.track.artists[0]?.id ?? ''}
    existingMerges={mergedFrom}
  />
{/if}

{#if data && data.track.artists[0]}
  <CollectionModal
    bind:show={showCollectionModal}
    artistId={data.track.artists[0].id}
    artistName={data.track.artists[0].name}
    entity={{ type: 'track', id: trackId, name: data.track.name, imageUrl: data.track.album?.imageUrl ?? null }}
    memberOfId={data.collection?.direct ? data.collection.id : null}
    onChanged={() => loadData(trackId)}
  />
{/if}

<style>
  /* resaltar la versión que se está viendo ahora mismo: es la única fila sin enlace
     (no se enlaza a sí misma), así que TrackItem la pinta como div. el radio no se
     toca: lo pone .track-item con --radius, y un valor propio aquí redondeaba
     también el anillo de now playing (box-shadow) cuando esa versión suena */
  .versions-list > :global(div.track-item) {
    background: color-mix(in srgb, var(--accent) 9%, transparent);
  }
  /* la portada enlaza al álbum: el track hereda su carátula, no hay nada que editar aquí */
  .cover-link {
    display: block;
    line-height: 0;
    flex-shrink: 0;
    border-radius: var(--radius);
    transition: opacity 0.05s;
  }
  .cover-link:hover {
    opacity: 0.85;
  }
</style>

