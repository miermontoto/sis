<script lang="ts">
  // Añadir actos al evento de un bolo: sus teloneros o, si va en un festival, los
  // actos de un día del festival (se recorren sus días). Cada acto es un concierto
  // propio (setlist, ficha, "visto en directo"); aquí sólo se vinculan. Meter un
  // bolo en un festival o crear uno es cosa del campo Event de su edición, y
  // renombrarlo o borrarlo, de la página del festival. Tres fuentes, de la más
  // barata a la más cara: tus bolos de ese día
  // (un click los vincula), lo que setlist.fm tiene en ese recinto ese día (se
  // importa con su setlist; el artista sale de la biblioteca o, por nombre
  // exacto, de spotify: sin coincidencia el servidor ni lo ofrece) y,
  // para lo que setlist.fm no tenga, cualquier artista del catálogo.
  import { untrack } from 'svelte';
  import { api, type Concert, type ConcertAct, type ConcertLineupAct, type ConcertLineupResponse } from '$lib/api';
  import { errorMessage } from '$lib/utils/errors';
  import { formatCalendarDate } from '$lib/utils/format';
  import { shiftIsoDay } from '$lib/utils/concert-events';
  import SearchModal from './SearchModal.svelte';
  import IconChevronRight from '$lib/icons/IconChevronRight.svelte';

  let {
    show = $bindable(false),
    concert,
    day: startDay,
    onChanged = () => {},
  }: {
    show: boolean;
    // el bolo al que se le añaden actos; en un festival, cualquiera de sus actos
    concert: Concert;
    // en un festival, el día en el que se abre (por defecto, el del bolo)
    day?: string;
    // el bolo releído tras cada cambio, con su cartel nuevo
    onChanged?: (concert: Concert) => void;
  } = $props();

  let festival = $derived(concert.festival ?? null);
  // a quién abren los teloneros nuevos: la cabeza del bolo, aunque se abra desde un telonero
  let rootId = $derived(concert.headlinerId ?? concert.id);
  let headlinerName = $derived((concert.lineup ?? []).find(a => a.role === 'headliner')?.artistName ?? concert.artistName);

  // día consultado en setlist.fm: el del bolo, o cualquiera del festival
  let day = $state('');
  // lo que ya va en el evento: el bolo entero o, en un festival, ese día
  let lineupActs = $derived((concert.lineup ?? []).filter(a => !festival || a.date === day));
  let lineup = $state<ConcertLineupResponse | null>(null);
  let loading = $state(false);
  let busy = $state(false);
  let error = $state('');
  let showArtistPicker = $state(false);
  let openedFor = 0;
  // token de carga: cambiar de día deprisa no puede pintar la respuesta de antes
  let loadSeq = 0;

  async function loadLineup(date: string) {
    const seq = ++loadSeq;
    loading = true;
    error = '';
    try {
      const res = await api.concertLineup(concert.id, date);
      if (seq === loadSeq) lineup = res;
    } catch (e) {
      if (seq !== loadSeq) return;
      lineup = null;
      error = errorMessage(e, 'Error loading the lineup');
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  // al abrir (o al cambiar de bolo) se arranca de cero; los cambios del propio
  // bolo mientras está abierto no lo reinician, que el día elegido se perdería.
  // En un festival cuenta el festival, no el acto: el acto desde el que se sigue
  // cambia si se quita el de partida
  $effect(() => {
    const open = show;
    const id = concert.festival ? -concert.festival.id : concert.id;
    untrack(() => {
      if (!open) {
        openedFor = 0;
        return;
      }
      if (openedFor === id) return;
      openedFor = id;
      day = startDay ?? concert.date;
      lineup = null;
      loadLineup(day);
    });
  });

  // toda mutación relee el bolo (su cartel cambia aunque se toque otro acto) y
  // el cartel de setlist.fm, del que sale lo recién vinculado. `rereadId` es el
  // acto desde el que se sigue, si el de partida deja el evento
  async function mutate(action: () => Promise<unknown>, fallback: string, rereadId = concert.id): Promise<boolean> {
    busy = true;
    error = '';
    try {
      await action();
      onChanged(await api.concert(rereadId));
      await loadLineup(day);
      return true;
    } catch (e) {
      error = errorMessage(e, fallback);
      return false;
    } finally {
      busy = false;
    }
  }

  function linkLogged(id: number) {
    const fid = festival?.id;
    mutate(
      () => (fid ? api.setConcertFestival(id, { festivalId: fid }) : api.setConcertHeadliner(id, rootId)),
      'Error linking the concert',
    );
  }

  // en un festival, quitar el acto de partida sigue desde otro de sus actos, y
  // quitar el último deshace el festival: no queda nada que editar
  async function remove(act: ConcertAct) {
    const wasFestival = !!festival;
    const next = wasFestival && act.id === concert.id ? (concert.lineup ?? []).find(a => a.id !== act.id) : null;
    const done = await mutate(
      () => (act.role === 'festival' ? api.leaveConcertFestival(act.id) : api.setConcertHeadliner(act.id, null)),
      'Error removing the act',
      next?.id ?? concert.id,
    );
    // el bolo releído ya no va en el festival: era su último acto
    if (done && wasFestival && !concert.festival) close();
  }

  function shiftDay(delta: number) {
    day = shiftIsoDay(day, delta);
    loadLineup(day);
  }

  function close() {
    show = false;
    error = '';
  }

  // con el buscador encima, Escape es suyo
  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && show && !showArtistPicker) close();
  }

  const roleLabel = (act: ConcertAct) =>
    act.role === 'festival' ? formatCalendarDate(act.date) : act.role === 'headliner' ? 'Headliner' : 'Opening act';
  const songCount = (n: number) => `${n} song${n === 1 ? '' : 's'}`;
  // a quién se le apunta el acto, si no es obvio: un cartel compartido va a quien
  // lo encabeza, y lo que sólo está en spotify entra en el catálogo al añadirlo
  function artistNote({ artist, artistName }: ConcertLineupAct): string | null {
    if (!artist) return 'not in your library';
    const as = artist.name.toLowerCase() === artistName.toLowerCase() ? null : `as ${artist.name}`;
    return [as, artist.inLibrary ? null : 'new artist, from Spotify'].filter(Boolean).join(', ') || null;
  }
</script>

<svelte:window onkeydown={onKey} />

{#if show}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="lu-overlay" onmousedown={(e) => { if (e.target === e.currentTarget) close(); }}>
    <div class="lu-modal" role="dialog" aria-modal="true" aria-label={festival ? `Add acts to ${festival.name}` : `Opening acts for ${headlinerName}`}>
      <div class="lu-header">
        <h3>{festival ? `Add acts · ${festival.name}` : `Opening acts · ${headlinerName}`}</h3>
        <button class="lu-close" onclick={close} aria-label="Close">&times;</button>
      </div>

      {#if festival}
        <div class="lu-day">
          <button class="lu-day-btn lu-day-btn--prev" disabled={loading} onclick={() => shiftDay(-1)} aria-label="Previous day"><IconChevronRight /></button>
          <span>{formatCalendarDate(day)}</span>
          <button class="lu-day-btn" disabled={loading} onclick={() => shiftDay(1)} aria-label="Next day"><IconChevronRight /></button>
        </div>
      {/if}

      {#if error}<div class="lu-error">{error}</div>{/if}

      {#if lineupActs.length > 0}
        <section class="lu-section">
          <h4 class="lu-label">{festival ? 'That day' : 'In this show'}</h4>
          <div class="lu-list">
            {#each lineupActs as act (act.id)}
              <div class="lu-item" class:lu-item--self={!festival && act.id === concert.id}>
                {#if act.artistImageUrl}
                  <img class="lu-thumb" src={act.artistImageUrl} alt="" />
                {:else}
                  <div class="lu-thumb lu-thumb--empty"></div>
                {/if}
                <div class="lu-info">
                  <a class="lu-name" href="/concert/{act.id}" onclick={close}>{act.artistName}</a>
                  <div class="lu-meta">{roleLabel(act)} · {songCount(act.songsTotal)}</div>
                </div>
                {#if act.role === 'support'}
                  <!-- un telonero puede pasar a encabezar: es el arreglo de haberlos vinculado al revés -->
                  <button class="lu-btn" disabled={busy} onclick={() => mutate(() => api.setConcertHeadliner(rootId, act.id), 'Error swapping the headliner')}>
                    Make headliner
                  </button>
                {/if}
                {#if act.role !== 'headliner'}
                  <button class="lu-btn" disabled={busy} onclick={() => remove(act)}>Remove</button>
                {/if}
              </div>
            {/each}
          </div>
        </section>
      {/if}

      {#if loading && !lineup}
        <div class="loading"><div class="spinner"></div></div>
      {:else if lineup}
        {#if lineup.logged.length > 0}
          <section class="lu-section">
            <h4 class="lu-label">Logged that day</h4>
            <div class="lu-list">
              {#each lineup.logged as act (act.id)}
                <div class="lu-item">
                  {#if act.artistImageUrl}
                    <img class="lu-thumb" src={act.artistImageUrl} alt="" />
                  {:else}
                    <div class="lu-thumb lu-thumb--empty"></div>
                  {/if}
                  <div class="lu-info">
                    <div class="lu-name">{act.artistName}</div>
                    <div class="lu-meta">{songCount(act.songsTotal)}</div>
                  </div>
                  <button class="lu-btn" disabled={busy} onclick={() => linkLogged(act.id)}>Add</button>
                </div>
              {/each}
            </div>
          </section>
        {/if}

        <section class="lu-section">
          <h4 class="lu-label">On setlist.fm</h4>
          {#if !lineup.configured}
            <p class="lu-hint">setlist.fm is not configured on this server. Add the other acts as artists below.</p>
          {:else if lineup.acts.length === 0}
            <p class="lu-hint">No other acts on setlist.fm at {concert.venue ?? 'this venue'} on {formatCalendarDate(lineup.date)}.</p>
          {:else}
            <div class="lu-list">
              {#each lineup.acts as act (act.setlistId)}
                <div class="lu-item">
                  {#if act.artist?.imageUrl}
                    <img class="lu-thumb" src={act.artist.imageUrl} alt="" />
                  {:else}
                    <div class="lu-thumb lu-thumb--empty"></div>
                  {/if}
                  <div class="lu-info">
                    <div class="lu-name">{act.artistName}</div>
                    <div class="lu-meta">
                      {[songCount(act.songs), act.tour, artistNote(act)].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <button
                    class="lu-btn"
                    disabled={busy}
                    onclick={() => mutate(() => api.addConcertAct(concert.id, { setlistId: act.setlistId }), `Error adding ${act.artistName}`)}
                  >
                    Add
                  </button>
                </div>
              {/each}
            </div>
          {/if}
        </section>
      {/if}

      <button class="lu-btn lu-add-artist" disabled={busy} onclick={() => (showArtistPicker = true)}>
        Add another artist…
      </button>
    </div>
  </div>
{/if}

<SearchModal
  bind:show={showArtistPicker}
  pick={{
    types: ['artist'],
    placeholder: festival ? `Who else played on ${formatCalendarDate(day)}?` : 'Who opened?',
    onPick: (entity) => mutate(() => api.addConcertAct(concert.id, { artistId: entity.id, date: day }), `Error adding ${entity.name}`),
  }}
/>

<style>
  .lu-overlay {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    display: flex;
    align-items: safe center;
    justify-content: center;
    z-index: 200;
    padding: 1rem;
  }
  .lu-modal {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    width: min(520px, 100%);
    max-height: 85vh;
    overflow-y: auto;
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .lu-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .lu-header h3 {
    font-size: var(--fs-base);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lu-close {
    background: none;
    border: none;
    color: var(--text-muted);
    font-size: var(--fs-xl);
    line-height: 1;
    cursor: pointer;
  }

  .lu-hint {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
  .lu-error {
    font-size: var(--fs-sm);
    color: var(--danger);
  }

  .lu-section {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }
  .lu-label {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    font-weight: 400;
    text-transform: uppercase;
    letter-spacing: var(--track-wide);
    color: var(--text-muted);
  }
  .lu-list {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }
  .lu-item {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.35rem;
    border-radius: var(--radius);
  }
  .lu-item:hover {
    background: var(--bg-hover);
  }
  /* el bolo desde el que se abrió: se ve dónde cae en el cartel */
  .lu-item--self {
    background: var(--accent-a05);
  }
  .lu-thumb {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    object-fit: cover;
    flex-shrink: 0;
  }
  .lu-thumb--empty {
    background: var(--bg-hover);
  }
  .lu-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .lu-name {
    font-size: var(--fs-md);
    font-weight: 500;
    color: var(--text);
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  a.lu-name:hover {
    color: var(--accent);
  }
  .lu-meta {
    font-size: var(--fs-xs);
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .lu-btn {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text-muted);
    border-radius: var(--radius);
    padding: 0.3rem 0.7rem;
    font: inherit;
    font-size: var(--fs-sm);
    cursor: pointer;
    flex-shrink: 0;
    transition: color 0.05s, border-color 0.05s;
  }
  .lu-btn:hover:not(:disabled) {
    color: var(--accent);
    border-color: var(--accent);
  }
  .lu-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .lu-add-artist {
    align-self: flex-start;
  }

  /* días del festival: ‹ fecha › */
  .lu-day {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    font-size: var(--fs-sm);
    font-variant-numeric: tabular-nums;
  }
  .lu-day-btn {
    display: flex;
    align-items: center;
    background: none;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text-muted);
    padding: 0.2rem;
    cursor: pointer;
  }
  .lu-day-btn:hover:not(:disabled) {
    color: var(--accent);
    border-color: var(--accent);
  }
  .lu-day-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .lu-day-btn--prev {
    transform: scaleX(-1);
  }
</style>
