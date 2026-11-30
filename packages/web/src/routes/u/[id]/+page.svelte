<script lang="ts">
  import { isAbortError } from '$lib/utils/errors';
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { api, createFetchController, getFavouritesDefaultRank, type ProfileResponse, type ProfileShowcase, type TimeRange } from '$lib/api';
  import { formatDuration, formatNumber, formatSmartDate } from '$lib/utils/format';
  import { createDurationUnit } from '$lib/utils/duration-unit.svelte';
  import TrackList from '$lib/components/TrackList.svelte';
  import TopCollage from '$lib/components/TopCollage.svelte';
  import TimeRangeSelector from '$lib/components/TimeRangeSelector.svelte';
  import FavouriteListBlock from '$lib/components/FavouriteListBlock.svelte';
  import { ENTITY_TYPES } from '$lib/components/EntityTypePicker.svelte';
  import { FAVOURITE_NOUNS } from '$lib/utils/favourites';
  import ProfileRatings from '$lib/components/ProfileRatings.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { canShare, publicHref, shareEntity } from '$lib/utils/share';
  import IconShare from '$lib/icons/IconShare.svelte';

  // la cifra de tiempo se pulsa y cambia de unidad (misma tarjeta que en insights)
  const listening = createDurationUnit('minutes');

  let profile = $state<ProfileResponse | null>(null);
  let listenedMs = $derived(profile?.summary.totalMs ?? 0);
  let loading = $state(true);
  let notFound = $state(false);
  let range = $state<TimeRange>('month');
  let followActing = $state(false);
  const fetchCtrl = createFetchController();
  // favoritos y valoraciones: no dependen del rango, así que se piden una vez por perfil
  let showcase = $state<ProfileShowcase | null>(null);
  let showcaseId = '';
  // una tarjeta por tipo, en el orden fijo de la app; dentro, el orden del servidor
  // (del periodo más reciente al más antiguo)
  const favouriteGroups = $derived(ENTITY_TYPES
    .map((type) => ({ type, lists: (showcase?.favourites ?? []).filter((l) => l.type === type) }))
    .filter((g) => g.lists.length > 0));
  const showcaseCtrl = createFetchController();


  async function loadData(id: string) {
    const signal = fetchCtrl.reset();
    loading = true;
    notFound = false;
    try {
      const result = await api.socialProfile(id, range, signal);
      if (signal.aborted) return;
      profile = result;
    } catch (e) {
      if (isAbortError(e)) return;
      profile = null;
      notFound = true;
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  $effect(() => {
    const id = $page.params.id;
    if (!id || id === showcaseId) return;
    showcaseId = id;
    showcase = null;
    const signal = showcaseCtrl.reset();
    api.profileShowcase(id, getFavouritesDefaultRank(), signal)
      .then((r) => { if (!signal.aborted) showcase = r; })
      .catch(() => { /* sin escaparate el perfil sigue con sus cifras */ });
  });

  let prevId = '';
  $effect(() => {
    const id = $page.params.id;
    void range;
    if (!id) return;
    if (id !== prevId) {
      profile = null;
      prevId = id;
    }
    loadData(id);
  });

  async function toggleFollow() {
    const id = $page.params.id;
    if (!profile || followActing || !id) return;
    followActing = true;
    const wasFollowing = profile.isFollowing;
    profile = { ...profile, isFollowing: !wasFollowing }; // optimista
    try {
      if (wasFollowing) await api.unfollow(id);
      else await api.follow(id);
      toastStore.show(wasFollowing ? 'Unfollowed' : 'Following');
    } catch {
      profile = { ...profile, isFollowing: wasFollowing }; // revertir
      toastStore.show('Error updating follow');
    } finally {
      followActing = false;
    }
  }

  async function shareProfile() {
    const url = publicHref();
    if (canShare()) {
      await shareEntity(profile?.summary.displayName ?? 'Profile', url);
    } else {
      await navigator.clipboard.writeText(url);
      toastStore.show('Link copied');
    }
  }

  let displayName = $derived(profile?.summary.displayName ?? $page.params.id);
</script>

<svelte:head>
  <title>{displayName} — sis</title>
</svelte:head>

{#if loading && !profile}
  <div class="loading"><div class="spinner"></div></div>
{:else if notFound}
  <div class="empty-state">
    <p>This profile isn't available.</p>
  </div>
{:else if profile}
  <div class="detail-hero-row">
    <div class="detail-hero">
      {#if profile.summary.imageUrl}
        <img class="detail-image detail-image--round profile-avatar" src={profile.summary.imageUrl} alt={displayName} />
      {:else}
        <div class="detail-image detail-image--round detail-image--placeholder profile-avatar"></div>
      {/if}
      <div class="detail-header-info">
        <h1>{displayName}</h1>
        {#if profile.nowPlaying}
          <p class="detail-subtitle profile-np">
            <span class="live-dot"></span>
            {profile.nowPlaying.name} — {profile.nowPlaying.artists}
          </p>
        {/if}
      </div>
    </div>
    <div class="hero-actions profile-actions">
      <button class="profile-btn" class:profile-btn--active={profile.isFollowing} disabled={followActing} onclick={toggleFollow}>
        {profile.isFollowing ? 'Following' : 'Follow'}
      </button>
      <button class="profile-btn" onclick={() => goto(`/compare/${$page.params.id}`)}>Compare</button>
      <button class="profile-btn profile-btn--icon" title="Share" onclick={shareProfile}><IconShare /></button>
    </div>
  </div>

  <!-- resumen all-time: no depende del rango seleccionado -->
  <div class="stats-grid profile-stats">
    <div class="card stat-card">
      <div class="stat-value">{formatNumber(profile.summary.totalPlays)}</div>
      <div class="stat-label">Plays</div>
    </div>
    <button type="button" class="card stat-card stat-card--clickable" onclick={() => listening.next(listenedMs)} disabled={!listening.canCycle(listenedMs)}>
      <div class="stat-value">{listening.format(listenedMs)}</div>
      <div class="stat-label">Listening time</div>
    </button>
    <div class="card stat-card">
      <div class="stat-value">{formatNumber(profile.summary.distinctArtists)}</div>
      <div class="stat-label">Artists</div>
    </div>
    <div class="card stat-card">
      <div class="stat-value">{formatNumber(profile.summary.distinctTracks)}</div>
      <div class="stat-label">Tracks</div>
    </div>
    <!-- sólo cuando hay algo que contar: un "0" en la tarjeta de identidad de
         quien no lleva registro de conciertos sería ruido, no un dato -->
    {#if profile.summary.concertsAttended > 0}
      <div class="card stat-card">
        <div class="stat-value">{formatNumber(profile.summary.concertsAttended)}</div>
        <div class="stat-label">Shows seen</div>
      </div>
    {/if}
    {#if profile.summary.firstPlayedAt}
      <div class="card stat-card">
        <div class="stat-value">{formatSmartDate(profile.summary.firstPlayedAt)}</div>
        <div class="stat-label">First play</div>
      </div>
    {/if}
  </div>

  <!-- el rango sólo afecta a los tops de abajo -->
  <div class="profile-ranges">
    <TimeRangeSelector value={range} onchange={(r) => range = r as TimeRange} custom={false} />
  </div>

  <!-- mismos contenedores y collages que el dashboard: artistas y álbumes son
       dos rectángulos 2:1 que comparten fila, y los temas van a lo ancho -->
  <div class="section-grid">
    {#if profile.topArtists.length > 0}
      <section class="detail-section detail-section--half">
        <div class="card">
          <h3 class="section-title">Top artists</h3>
          <TopCollage items={profile.topArtists.slice(0, 5).map((a, i) => ({
            href: `/artist/${a.artistId}`,
            rank: i + 1,
            imageUrl: a.artist?.imageUrl,
            name: a.artist?.name ?? a.artistId,
            stat: formatDuration(a.totalMs),
          }))} />
        </div>
      </section>
    {/if}

    {#if profile.topAlbums.length > 0}
      <section class="detail-section detail-section--half">
        <div class="card">
          <h3 class="section-title">Top albums</h3>
          <TopCollage items={profile.topAlbums.slice(0, 5).map((a, i) => ({
            href: `/album/${a.albumId}`,
            rank: i + 1,
            imageUrl: a.album?.imageUrl,
            name: a.album?.name ?? a.albumId,
            stat: formatDuration(a.totalMs),
          }))} />
        </div>
      </section>
    {/if}

    {#if profile.topTracks.length > 0}
      <section class="detail-section">
        <div class="card">
          <h3 class="section-title">Top tracks</h3>
          <TrackList items={profile.topTracks} showRank />
        </div>
      </section>
    {/if}

    <!-- lo que el usuario eligió enseñar: sus listas del generador Favourites, agrupadas
         en una tarjeta por tipo, y sus valoraciones de álbum -->
    {#each favouriteGroups as group (group.type)}
      <section class="detail-section">
        <div class="card">
          <div class="section-header">
            <h3 class="section-title">Favourite {FAVOURITE_NOUNS[group.type]}</h3>
            <span class="fav-group-count">{group.lists.length} {group.lists.length === 1 ? 'list' : 'lists'}</span>
          </div>
          <div class="fav-blocks">
            {#each group.lists as list (`${list.basis}:${list.span}`)}
              <FavouriteListBlock {list} />
            {/each}
          </div>
        </div>
      </section>
    {/each}

    {#if showcase?.ratings.length}
      <section class="detail-section">
        <ProfileRatings ratings={showcase.ratings} />
      </section>
    {/if}
  </div>

  {#if profile.topArtists.length === 0 && profile.topTracks.length === 0 && profile.topAlbums.length === 0}
    <div class="empty-state">
      <p>No listening activity in this period.</p>
    </div>
  {/if}
{/if}

<style>
  .profile-avatar {
    object-fit: cover;
  }

  /* color y hueco los pone .detail-subtitle, como el subtítulo de cualquier hero */
  .profile-np {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: var(--fs-md);
  }

  .profile-actions {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }

  .profile-btn {
    background: var(--bg-card);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: var(--radius);
    padding: 0.4rem 0.9rem;
    font-size: var(--fs-sm);
    cursor: pointer;
    transition: border-color 0.15s, color 0.15s;
  }

  .profile-btn:hover {
    border-color: var(--accent);
  }

  .profile-btn--active {
    border-color: var(--accent);
    color: var(--accent);
  }

  .profile-btn--icon {
    display: flex;
    align-items: center;
    padding: 0.4rem 0.5rem;
  }

  .profile-ranges {
    margin-top: 1rem;
  }
  .profile-ranges :global(.time-range-selector) {
    margin-bottom: 1rem;
  }

  .profile-stats {
    margin-bottom: 1.5rem;
  }


  /* listas de un mismo tipo: a pares desde 1024px, el mismo umbral que las medias de
     .section-grid (por debajo el collage se queda en celdas ilegibles) */
  .fav-blocks {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--detail-gap);
  }
  @media (min-width: 1024px) {
    .fav-blocks { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  .fav-group-count {
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
</style>
