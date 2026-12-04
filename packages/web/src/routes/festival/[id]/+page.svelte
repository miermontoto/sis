<script lang="ts">
  // Página de un festival: el hero (nombre, días, recintos), las cifras de todos
  // sus actos juntos y los actos por día, cada uno como en /concerts. Es donde se
  // edita el festival entero: renombrarlo, borrarlo (sus actos se quedan como
  // bolos sueltos), añadir actos a cualquier día y sacar los que sobran. Un acto
  // sigue siendo un concierto propio con su ficha; meter en el festival un bolo
  // ya registrado es cosa de su "Edit concert" o de "Logged that day" al añadir.
  import { isAbortError, errorMessage } from '$lib/utils/errors';
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { onMount, untrack } from 'svelte';
  import { api, createFetchController, getArtistBackdrop, type Concert, type FestivalDetail } from '$lib/api';
  import type { ArtistBackdrop } from '@sis/shared';
  import { formatCalendarDate, formatCalendarDateLong, formatNumber } from '$lib/utils/format';
  import { extractColor } from '$lib/utils/color';
  import { isSpotifyId } from '$lib/utils/entity-context';
  import { nowPlayingStore } from '$lib/stores/now-playing.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import ConcertRow from '$lib/components/ConcertRow.svelte';
  import ConcertModal from '$lib/components/ConcertModal.svelte';
  import ConcertLineupModal from '$lib/components/ConcertLineupModal.svelte';
  import DetailBackdrop from '$lib/components/DetailBackdrop.svelte';
  import EntityActionsMenu, { type MenuAction } from '$lib/components/EntityActionsMenu.svelte';
  import IconTicket from '$lib/icons/IconTicket.svelte';
  import IconPlay from '$lib/icons/IconPlay.svelte';
  import IconEdit from '$lib/icons/IconEdit.svelte';
  import IconTrash from '$lib/icons/IconTrash.svelte';
  import IconQueue from '$lib/icons/IconQueue.svelte';

  // fotos del mosaico del hero: un festival no tiene imagen, sus actos sí
  const MOSAIC_SIZE = 4;

  const festivalId = $derived(Number($page.params.id ?? 0));

  let data = $state<FestivalDetail | null>(null);
  let loading = $state(true);
  let error = $state('');
  let heroColor = $state('');
  let backdropMode = $state<ArtistBackdrop>('blur');
  let playActing = $state(false);
  // acto desde el que se añaden otros (cualquiera vale: el día lo elige el modal)
  let lineupAnchor = $state<Concert | null>(null);
  let lineupDay = $state('');
  let showLineup = $state(false);
  let editing = $state<Concert | null>(null);
  let showEdit = $state(false);
  const fetchCtrl = createFetchController();

  async function load(id: number) {
    const signal = fetchCtrl.reset();
    loading = true;
    error = '';
    try {
      const res = await api.festival(id, signal);
      if (signal.aborted) return;
      data = res;
      const image = res.acts.find(a => a.artistImageUrl)?.artistImageUrl;
      if (image) {
        extractColor(image).then(([r, g, b]) => { if (!signal.aborted) heroColor = `${r},${g},${b}`; });
      } else {
        heroColor = '';
      }
    } catch (e) {
      if (isAbortError(e)) return;
      error = errorMessage(e, 'Error loading festival');
      data = null;
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  let initialized = false;
  onMount(() => {
    backdropMode = getArtistBackdrop();
    initialized = true;
  });

  $effect(() => {
    const id = festivalId;
    if (!initialized || !id) return;
    untrack(() => load(id));
  });

  let acts = $derived(data?.acts ?? []);
  // los actos por día, en el orden en que tocaron (el servidor ya los ordena)
  let days = $derived.by(() => {
    const out: { date: string; acts: Concert[] }[] = [];
    for (const a of acts) {
      if (out.at(-1)?.date !== a.date) out.push({ date: a.date, acts: [] });
      out.at(-1)!.acts.push(a);
    }
    return out;
  });
  let dateRange = $derived.by(() => {
    const first = days[0]?.date;
    const last = days.at(-1)?.date;
    if (!first || !last) return '';
    return first === last ? formatCalendarDateLong(first) : `${formatCalendarDate(first)} – ${formatCalendarDate(last)}`;
  });
  let places = $derived([...new Set(acts.map(a => [a.venue, a.city, a.country].filter(Boolean).join(' · ')).filter(Boolean))]);
  let mosaic = $derived([...new Set(acts.map(a => a.artistImageUrl).filter((u): u is string => !!u))].slice(0, MOSAIC_SIZE));
  let songs = $derived(acts.flatMap(a => a.songs));
  let songsMatched = $derived(acts.reduce((n, a) => n + a.songsMatched, 0));
  let knownBefore = $derived(songs.filter(s => (s.playsBefore ?? 0) > 0).length);
  // el festival en Spotify: los setlists de sus actos, día a día y en su orden
  let playableUris = $derived(songs.filter(s => s.trackId && isSpotifyId(s.trackId)).map(s => `spotify:track:${s.trackId}`));

  function addActs(day?: string) {
    const anchor = (day && acts.find(a => a.date === day)) || acts[0];
    if (!anchor) return;
    lineupAnchor = anchor;
    lineupDay = day ?? anchor.date;
    showLineup = true;
  }

  async function rename() {
    const current = data?.festival;
    if (!current) return;
    const name = prompt('Festival name', current.name)?.trim();
    if (!name || name === current.name) return;
    try {
      await api.renameFestival(current.id, name);
      await load(current.id);
    } catch (e) {
      toastStore.show(errorMessage(e, 'Error renaming the festival'));
    }
  }

  async function removeFestival() {
    const current = data?.festival;
    if (!current) return;
    if (!confirm(`Delete ${current.name}? Its ${acts.length} act${acts.length === 1 ? '' : 's'} stay in your log as separate concerts.`)) return;
    try {
      await api.deleteFestival(current.id);
      goto('/concerts');
    } catch (e) {
      toastStore.show(errorMessage(e, 'Error deleting the festival'));
    }
  }

  // tras cualquier cambio en un acto: si el festival se quedó sin actos, se ha
  // borrado con el último y no queda página que enseñar
  async function reload() {
    await load(festivalId);
    if (!data && !loading) goto('/concerts');
  }

  async function removeAct(concert: Concert) {
    if (!confirm(`Remove ${concert.artistName} · ${formatCalendarDate(concert.date)}? Its setlist and attributions go with it.`)) return;
    try {
      await api.deleteConcert(concert.id);
      await reload();
    } catch (e) {
      toastStore.show(errorMessage(e, 'Error removing concert'));
    }
  }

  async function leave(concert: Concert) {
    try {
      await api.leaveConcertFestival(concert.id);
      await reload();
    } catch (e) {
      toastStore.show(errorMessage(e, 'Error updating the concert'));
    }
  }

  function edit(concert: Concert) {
    editing = concert;
    showEdit = true;
  }

  async function playFestival() {
    if (playableUris.length === 0) return;
    playActing = true;
    await nowPlayingStore.playContext({ uris: playableUris });
    playActing = false;
  }

  let heroActions = $derived<MenuAction[]>([
    { label: 'Add acts…', icon: IconQueue, onClick: () => addActs() },
    { label: 'Rename festival', icon: IconEdit, onClick: rename },
    { label: 'Delete festival', icon: IconTrash, danger: true, onClick: removeFestival },
  ]);
</script>

{#if loading && !data}
  <div class="loading"><div class="spinner"></div></div>
{:else if !data}
  <div class="empty-state">{error || 'Festival not found.'}</div>
{:else}
  {@const d = data}
  <DetailBackdrop imageUrl={mosaic[0] ?? null} color={heroColor} mode={backdropMode} />

  <div class="detail-hero-row">
    <div class="detail-hero">
      <!-- un festival no tiene foto: la componen las de sus actos -->
      <div class="detail-image festival-mosaic" class:festival-mosaic--single={mosaic.length < MOSAIC_SIZE}>
        {#if mosaic.length >= MOSAIC_SIZE}
          {#each mosaic as url (url)}<img src={url} alt="" />{/each}
        {:else if mosaic.length > 0}
          <img src={mosaic[0]} alt="" />
        {:else}
          <IconTicket size={32} />
        {/if}
      </div>
      <div class="detail-header-info">
        <div class="data-label">Festival</div>
        <h1>{d.festival.name}</h1>
        {#if dateRange}<p class="detail-subtitle">{dateRange}</p>{/if}
        {#each places as place (place)}<p class="detail-meta-line">{place}</p>{/each}
      </div>
    </div>
    <div class="hero-actions">
      {#if playableUris.length > 0}
        <button class="play-entity-btn" title="Play every setlist on Spotify" disabled={playActing} onclick={playFestival}>
          <IconPlay />
        </button>
      {/if}
      <div class="hero-actions-end">
        <EntityActionsMenu title="Actions" actions={heroActions} />
      </div>
    </div>
  </div>

  <section class="detail-section">
    <div class="stats-grid">
      <div class="card stat-card">
        <div class="stat-value">{formatNumber(acts.length)}</div>
        <div class="stat-label">{acts.length === 1 ? 'Act' : 'Acts'}</div>
      </div>
      <div class="card stat-card">
        <div class="stat-value">{formatNumber(songs.length)}</div>
        <div class="stat-label">Songs live</div>
      </div>
      <div class="card stat-card">
        <div class="stat-value">{formatNumber(songsMatched)}</div>
        <div class="stat-label">In your library</div>
      </div>
      <div class="card stat-card">
        <div class="stat-value">{formatNumber(knownBefore)}</div>
        <div class="stat-label">Already knew</div>
      </div>
    </div>
  </section>

  {#each days as day (day.date)}
    <section class="detail-section">
      <div class="section-header">
        <h2 class="section-title">{formatCalendarDateLong(day.date)}</h2>
        <button class="show-all-btn" onclick={() => addActs(day.date)}>+ Add acts</button>
      </div>
      <div class="track-list">
        {#each day.acts as act (act.id)}
          <ConcertRow concert={act} grouped="festival" onEdit={edit} onRemove={removeAct} onLeave={leave} />
        {/each}
      </div>
    </section>
  {/each}

  {#if lineupAnchor}
    <ConcertLineupModal bind:show={showLineup} concert={lineupAnchor} day={lineupDay} onChanged={(c) => { lineupAnchor = c; reload(); }} />
  {/if}
  {#if editing}
    <ConcertModal
      bind:show={showEdit}
      artist={{ id: editing.artistId, name: editing.artistName }}
      {editing}
      onSaved={reload}
    />
  {/if}
{/if}

<style>
  .festival-mosaic {
    display: grid;
    grid-template: repeat(2, 1fr) / repeat(2, 1fr);
    overflow: hidden;
    place-items: center;
    background: var(--bg-card);
    color: var(--accent);
  }
  .festival-mosaic--single {
    grid-template: 1fr / 1fr;
  }
  .festival-mosaic img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
</style>
