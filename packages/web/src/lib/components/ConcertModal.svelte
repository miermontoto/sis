<script lang="ts">
  // Alta / edición de un concierto asistido. Dos vías: importar de setlist.fm
  // (con la fecha, el recinto y el setlist ya resueltos) o darlo de alta a mano.
  // La búsqueda es la pestaña por defecto sólo si el servidor tiene credenciales;
  // si no las tiene, el modal abre directamente en manual — un buscador vacío sin
  // explicación sería el peor sitio donde dejar al usuario.
  //
  // En las dos vías se elige también el evento (bolo propio, telonero de otro bolo
  // de ese día o acto de un festival). En la búsqueda, elegir a quién abrió acota
  // la lista a los setlists de ese día.
  import { untrack } from 'svelte';
  import { errorMessage } from '$lib/utils/errors';
  import { api, CONCERT_YEAR_OPTIONS, SETLISTFM_AUTO_PAGES, type Concert, type FestivalSummary, type SetlistfmShow } from '$lib/api';
  import { choiceOf, eventFromChoice, type EventChoice } from '$lib/utils/concert-events';
  import ConcertEventField from './ConcertEventField.svelte';
  import { searchSetlists, billedAs } from '$lib/utils/setlist-search';
  import { formatCalendarDate } from '$lib/utils/format';
  import IconTicket from '$lib/icons/IconTicket.svelte';
  import DatePicker from '$lib/components/DatePicker.svelte';

  let {
    show = $bindable(false),
    artist,
    editing = null,
    onSaved = () => {},
    onChangeArtist,
  }: {
    show: boolean;
    // el artista se elige FUERA, con SearchModal en modo pick: este modal siempre
    // se abre ya sabiendo a quién fuiste a ver
    artist: { id: string; name: string };
    editing?: Concert | null;
    onSaved?: (concert: Concert | null) => void;
    // presente sólo donde el artista se puede cambiar (alta desde /concerts):
    // cierra este modal y devuelve el control al buscador
    onChangeArtist?: () => void;
  } = $props();

  type Tab = 'setlistfm' | 'manual';

  let tab = $state<Tab>('setlistfm');
  let error = $state('');
  let saving = $state(false);

  // setlist.fm
  let shows = $state<SetlistfmShow[]>([]);
  let importedIds = $state<string[]>([]);
  // nombre con el que el SERVIDOR buscó: es contra este contra el que se decide
  // si un bolo está acreditado a otra entidad (gira co-cabecera)
  let searchedName = $state('');
  let configured = $state(true);
  let page = $state(0);
  let totalPages = $state(0);
  let searching = $state(false);
  let loadingMore = $state(false);
  // filtro de año, con el año actual por defecto: es el caso común ("acabo de ir
  // a un concierto") y acota a un artista de gira larga, donde el historial
  // entero son decenas de páginas.
  const CURRENT_YEAR = new Date().getFullYear();
  const YEAR_CHOICES = Array.from({ length: CONCERT_YEAR_OPTIONS }, (_, i) => String(CURRENT_YEAR - i));
  let year = $state('');
  // el año lo puso el default, no el usuario: si ese año no tiene bolos se cae a
  // "todos" en vez de dejar un vacío que parece un fallo (Kendrick Lamar, con su
  // último bolo en diciembre de 2025, abriría en blanco)
  let autoYear = false;
  let importingId = $state('');
  let loadedKey = '';
  // token de carga: cada llamada se queda con el suyo y aborta si otra la ha
  // adelantado. Sin esto, dos cargas solapadas se intercalaban appends sobre la
  // misma lista y salían bolos repetidos
  let loadSeq = 0;

  // evento: lo elegido, lo que había al abrir (la edición sólo lo manda si cambia)
  // y lo que se puede elegir (tus bolos y tus festivales)
  let choice = $state<EventChoice>(choiceOf(null));
  let initialEvent = '';
  let loggedConcerts = $state<Concert[]>([]);
  let festivals = $state<FestivalSummary[]>([]);
  let event = $derived(eventFromChoice(choice));
  // un bolo propio es lo de siempre: en un alta no hace falta mandarlo
  let eventToSend = $derived(
    !event || (editing ? JSON.stringify(event) === initialEvent : event.kind === 'show') ? undefined : event,
  );
  // la búsqueda se acota al día del bolo al que abrió
  let supportDate = $derived(choice.kind === 'support' ? loggedConcerts.find(c => c.id === choice.headlinerId)?.date ?? null : null);
  let visibleShows = $derived(supportDate ? shows.filter(s => s.date === supportDate) : shows);

  async function loadEventOptions() {
    try {
      const [list, fests] = await Promise.all([api.concerts(), api.festivals()]);
      loggedConcerts = list.concerts;
      festivals = fests;
    } catch {
      // sin la lista el campo ofrece menos, pero el alta sigue funcionando
    }
  }

  // formulario manual
  let date = $state('');
  let venue = $state('');
  let city = $state('');
  let country = $state('');
  let tour = $state('');
  let notes = $state('');

  function resetForm() {
    date = editing?.date ?? '';
    venue = editing?.venue ?? '';
    city = editing?.city ?? '';
    country = editing?.country ?? '';
    tour = editing?.tour ?? '';
    notes = editing?.notes ?? '';
  }

  function close() {
    show = false;
    error = '';
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && show) close();
  }

  // carga encadenando páginas en UNA lista continua. La lógica vive (y se
  // prueba) en utils/setlist-search: aquí sólo queda el estado y el token que
  // invalida las cargas adelantadas.
  async function loadShows(reset: boolean) {
    const seq = ++loadSeq;
    if (reset) {
      shows = [];
      page = 0;
      totalPages = 0;
    }
    searching = reset;
    loadingMore = !reset;
    error = '';
    try {
      const res = await searchSetlists(
        (p, y) => api.setlistfmShows(artist.id, p, y),
        {
          year,
          autoYear,
          maxPages: SETLISTFM_AUTO_PAGES,
          from: reset ? undefined : { shows, page, totalPages },
          isStale: () => seq !== loadSeq,
        },
      );
      // null = otra carga nos adelantó; escribir aquí duplicaría la lista
      if (res === null || seq !== loadSeq) return;

      configured = res.configured;
      if (!res.configured) {
        tab = 'manual';
        shows = [];
        return;
      }
      shows = res.shows;
      page = res.page;
      totalPages = res.totalPages;
      importedIds = res.importedIds;
      searchedName = res.artistName;
      if (res.fellBackToAllYears) year = '';
      autoYear = false;
      loadedKey = artist.id;
    } catch (e) {
      if (seq !== loadSeq) return;
      error = errorMessage(e, 'Error searching setlist.fm');
      if (reset) shows = [];
      loadedKey = '';
    } finally {
      // sólo la carga vigente apaga los indicadores: si nos adelantaron, apagarlos
      // dejaría el "No setlists found" a la vista mientras la nueva sigue en vuelo
      if (seq === loadSeq) {
        searching = false;
        loadingMore = false;
      }
    }
  }

  async function importShow(showId: string) {
    importingId = showId;
    error = '';
    try {
      const created = await api.importSetlist(artist.id, showId, eventToSend);
      importedIds = [...importedIds, showId];
      onSaved(created);
      close();
    } catch (e) {
      error = errorMessage(e, 'Error importing setlist');
    } finally {
      importingId = '';
    }
  }

  async function submitManual(e: SubmitEvent) {
    e.preventDefault();
    if (saving || !date) return;
    saving = true;
    error = '';
    const fields = {
      date,
      venue: venue.trim() || null,
      city: city.trim() || null,
      country: country.trim() || null,
      tour: tour.trim() || null,
      notes: notes.trim() || null,
      event: eventToSend,
    };
    try {
      const saved = editing
        ? await api.updateConcert(editing.id, fields)
        : await api.createConcert({ artistId: artist.id, ...fields });
      onSaved(saved);
      close();
    } catch (err) {
      error = errorMessage(err, 'Error saving concert');
    } finally {
      saving = false;
    }
  }

  // al abrir: editar entra siempre en manual y prellena; dar de alta arranca en
  // la búsqueda y la carga una sola vez por artista (loadedKey)
  $effect(() => {
    if (!show) return;
    // deps explícitas: el cuerpo va en untrack porque loadShows lee estado
    // ($state: year, page…) que él mismo escribe, y esas lecturas se volverían
    // dependencias del efecto. Se re-disparaba en mitad de la carga, con
    // loadedKey aún sin fijar (se fija al final, que es async), y arrancaba una
    // segunda carga en paralelo: dos cadenas apilando sobre la misma lista =
    // bolos duplicados. Mismo patrón que loadData en la página de artista.
    const isEditing = editing;
    const artistId = artist.id;
    untrack(() => {
      resetForm();
      choice = choiceOf(isEditing);
      initialEvent = JSON.stringify(eventFromChoice(choice));
      loadEventOptions();
      if (isEditing) {
        tab = 'manual';
        return;
      }
      tab = 'setlistfm';
      if (loadedKey !== artistId) {
        year = String(CURRENT_YEAR);
        autoYear = true;
        loadShows(true);
      }
    });
  });

  // elegir a quién abrió en la búsqueda lleva la lista al año de ese bolo
  $effect(() => {
    const day = supportDate;
    untrack(() => {
      if (!day || !show || tab !== 'setlistfm' || !configured || year === day.slice(0, 4)) return;
      year = day.slice(0, 4);
      autoYear = false;
      loadShows(true);
    });
  });

  let location = $derived((s: SetlistfmShow) => [s.venue, s.city, s.country].filter(Boolean).join(' · '));
</script>

<svelte:window onkeydown={onKey} />

{#if show}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="concert-overlay" onmousedown={(e) => { if (e.target === e.currentTarget) close(); }}>
    <!-- marcado como diálogo: así la barra nativa del iphone se oculta encima -->
    <div class="concert-modal" role="dialog" aria-modal="true" aria-label={editing ? 'Edit concert' : 'Add concert'}>
      <div class="concert-header">
        <h3>{editing ? 'Edit concert' : 'Add concert'}</h3>
        <button class="concert-close" onclick={close} aria-label="Close">&times;</button>
      </div>

      <div class="concert-target">
        <IconTicket size={18} />
        <span class="concert-target-name">{artist.name}</span>
        {#if onChangeArtist && !editing}
          <button class="concert-change-artist" onclick={() => { close(); onChangeArtist(); }}>Change</button>
        {/if}
      </div>

      {#if !editing}
        <div class="concert-tabs">
          <button class="concert-tab" class:active={tab === 'setlistfm'} disabled={!configured} onclick={() => (tab = 'setlistfm')}>
            setlist.fm
          </button>
          <button class="concert-tab" class:active={tab === 'manual'} onclick={() => (tab = 'manual')}>
            Manual
          </button>
        </div>
      {/if}

      {#if error}
        <div class="concert-error-wrap"><div class="concert-error">{error}</div></div>
      {/if}

      {#if tab === 'setlistfm' && !editing && configured}
        <div class="concert-event">
          <ConcertEventField bind:choice concerts={loggedConcerts} {festivals} date={null} />
        </div>
        <div class="concert-filter">
          <!-- desplegable en vez de caja de texto: aplica al seleccionar, sin
               depender de que el usuario pulse Enter o saque el foco -->
          <select
            class="concert-year"
            aria-label="Filter by year"
            disabled={searching}
            bind:value={year}
            onchange={() => { autoYear = false; loadShows(true); }}
          >
            <option value="">All years</option>
            {#each YEAR_CHOICES as y (y)}
              <option value={y}>{y}</option>
            {/each}
          </select>
          <span class="concert-filter-hint">
            {#if visibleShows.length > 0}{visibleShows.length} show{visibleShows.length === 1 ? '' : 's'}{/if}
          </span>
          <!-- con un año puesto, el resto del historial queda fuera de la lista.
               "faltan conciertos" se ha reportado cuatro veces y casi siempre era
               esto: hay que poder verlo y quitarlo desde la propia lista -->
          {#if year}
            <button class="concert-show-all" onclick={() => { year = ''; autoYear = false; loadShows(true); }}>
              Show all years
            </button>
          {/if}
        </div>
      {/if}

      {#if tab === 'setlistfm' && !editing}
        {#if !configured}
          <div class="concert-empty">
            setlist.fm is not configured on this server. Add a concert manually instead.
          </div>
        {:else if searching}
          <div class="concert-empty">Searching setlist.fm…</div>
        {:else if visibleShows.length === 0}
          <div class="concert-empty">
            {supportDate ? `No ${artist.name} setlists on ${formatCalendarDate(supportDate)}.` : `No setlists found for ${artist.name}.`}
          </div>
        {:else}
          <div class="concert-list">
            {#each visibleShows as s (s.id)}
              {@const already = importedIds.includes(s.id)}
              <button class="concert-item" disabled={already || !!importingId || !event} onclick={() => importShow(s.id)}>
                <div class="concert-item-date">{formatCalendarDate(s.date)}</div>
                <div class="concert-item-info">
                  <div class="concert-item-venue">{location(s) || 'Unknown venue'}</div>
                  <div class="concert-item-meta">
                    <!-- las giras co-cabecera están acreditadas a otra entidad
                         ("Kendrick Lamar & SZA"): sin pintarlo, esos bolos se
                         veían idénticos a los del artista solo y parecía que
                         faltaban -->
                    {#if billedAs(s.artistName, searchedName)}
                      <span class="concert-item-billing">{s.artistName}</span>{' · '}
                    {/if}
                    {s.songs.length} song{s.songs.length === 1 ? '' : 's'}{s.tour ? ` · ${s.tour}` : ''}
                  </div>
                </div>
                <span class="concert-item-action">
                  {already ? 'Added' : importingId === s.id ? '…' : 'Add'}
                </span>
              </button>
            {/each}
          </div>
          {#if page < totalPages}
            <div class="concert-pager">
              <button disabled={loadingMore || searching} onclick={() => loadShows(false)}>
                {loadingMore ? 'Loading…' : 'Load more'}
              </button>
              <span>{page} of {totalPages} pages loaded</span>
            </div>
          {/if}
        {/if}
      {:else}
        <form class="concert-form" onsubmit={submitManual}>
          <div class="concert-field">
            <span>Date</span>
            <DatePicker bind:value={date} label="Concert date" />
          </div>
          <ConcertEventField bind:choice concerts={loggedConcerts} {festivals} date={date || null} selfId={editing?.id ?? null} />
          <label>
            <span>Venue</span>
            <input type="text" bind:value={venue} placeholder="Wizink Center" />
          </label>
          <div class="concert-form-row">
            <label>
              <span>City</span>
              <input type="text" bind:value={city} placeholder="Madrid" />
            </label>
            <label>
              <span>Country</span>
              <input type="text" bind:value={country} placeholder="Spain" />
            </label>
          </div>
          <label>
            <span>Tour</span>
            <input type="text" bind:value={tour} placeholder="Optional" />
          </label>
          <label>
            <span>Notes</span>
            <textarea bind:value={notes} rows="3" placeholder="Who you went with, how it was…"></textarea>
          </label>
          <div class="concert-form-actions">
            <button type="submit" class="concert-save" disabled={saving || !date || !event}>
              {editing ? 'Save' : 'Add concert'}
            </button>
            <button type="button" class="concert-cancel" onclick={close}>Cancel</button>
          </div>
        </form>
      {/if}
    </div>
  </div>
{/if}

<style>
  .concert-overlay {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    z-index: 200;
    display: flex;
    justify-content: center;
    padding-top: 10vh;
    backdrop-filter: blur(4px);
  }

  .concert-modal {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    width: 460px;
    max-width: calc(100% - 2rem);
    max-height: 80vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    align-self: flex-start;
  }

  .concert-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1rem 1.25rem;
    border-bottom: 1px solid var(--border);
  }
  .concert-header h3 {
    font-size: var(--fs-base);
    font-weight: 600;
  }
  .concert-close {
    background: none;
    border: none;
    color: var(--text-muted);
    font-size: var(--fs-xl);
    cursor: pointer;
    padding: 0;
    line-height: 1;
  }

  .concert-target {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.75rem 1.25rem;
    border-bottom: 1px solid var(--border);
    background: var(--fg-a03);
    font-size: var(--fs-md);
    color: var(--accent);
  }
  .concert-target span { color: var(--text); }
  /* el nombre crece y deja "Change" al final */
  .concert-target-name {
    flex: 1;
    min-width: 0;
  }
  .concert-change-artist {
    background: none;
    border: none;
    color: var(--text-muted);
    font: inherit;
    font-size: var(--fs-xs);
    cursor: pointer;
    padding: 0;
  }
  .concert-change-artist:hover { color: var(--accent); }

  .concert-tabs {
    display: flex;
    gap: 0.4rem;
    padding: 0.75rem 1.25rem 0;
  }
  .concert-tab {
    background: none;
    border: 1px solid var(--border);
    border-radius: 999px;
    color: var(--text-muted);
    font: inherit;
    font-size: var(--fs-sm);
    padding: 0.2rem 0.8rem;
    cursor: pointer;
    transition: color 0.05s, border-color 0.05s;
  }
  .concert-tab.active {
    color: var(--accent);
    border-color: var(--accent);
  }
  .concert-tab:disabled { opacity: 0.4; cursor: default; }

  .concert-filter {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem 1.25rem 0;
  }
  .concert-year {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-sm);
    padding: 0.2rem 0.45rem;
  }
  /* esta clase gana al anti-zoom de base.css: en táctil, el suelo sin zoom de ios */
  @media (hover: none) {
    .concert-year { font-size: var(--fs-input-touch); }
  }
  .concert-year:focus { outline: none; border-color: var(--accent); }
  .concert-year:disabled { opacity: 0.6; }
  /* el recuento ocupa el resto de la fila, alineado a la derecha */
  .concert-filter-hint {
    flex: 1;
    text-align: right;
    font-size: var(--fs-xs);
    color: var(--text-muted);
  }
  .concert-show-all {
    background: none;
    border: none;
    padding: 0;
    color: var(--accent);
    font: inherit;
    font-size: var(--fs-xs);
    cursor: pointer;
  }
  .concert-show-all:hover { text-decoration: underline; }

  /* el aviso va con el sangrado de las secciones del modal, que pone su contenedor */
  .concert-error-wrap {
    padding: 0.75rem 1.25rem 0;
  }
  .concert-error {
    padding: 0.5rem 0.75rem;
    color: var(--danger);
    font-size: var(--fs-sm);
    background: var(--danger-a10);
    border-radius: var(--radius);
  }

  .concert-empty {
    padding: 1.5rem 1.25rem;
    color: var(--text-muted);
    font-size: var(--fs-md);
    text-align: center;
  }

  /* flex:1 + min-height:0 es lo que hace que la lista scrollee DENTRO del modal
     en vez de estirarlo: sin ellos toma su alto de contenido, el contenedor
     (max-height 80vh, overflow hidden) recorta lo que sobra y el paginador se
     queda fuera de la vista — con lo que la lista parece acabarse en el último
     bolo de la página 1 y no hay forma de llegar a las otras 26. Mismo patrón
     que .search-results en SearchModal. */
  .concert-list {
    overflow-y: auto;
    flex: 1;
    min-height: 0;
    padding: 0.5rem 0.75rem;
  }
  .concert-item {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    padding: 0.5rem 0.6rem;
    background: none;
    border: none;
    border-radius: var(--radius);
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: background 0.05s;
  }
  .concert-item:hover:not(:disabled) { background: var(--fg-a05); }
  .concert-item:disabled { opacity: 0.45; cursor: default; }

  .concert-item-date {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    width: 5.5rem;
    flex-shrink: 0;
  }
  .concert-item-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 0.1rem; }
  .concert-item-venue {
    font-size: var(--fs-md);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .concert-item-meta {
    font-size: var(--fs-xs);
    color: var(--text-muted);
  }
  .concert-item-billing {
    color: var(--accent);
  }
  .concert-item-action {
    font-size: var(--fs-sm);
    color: var(--accent);
    flex-shrink: 0;
  }

  .concert-pager {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    padding: 0.6rem;
    border-top: 1px solid var(--border);
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
  .concert-pager button {
    background: none;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text-muted);
    font: inherit;
    font-size: var(--fs-sm);
    padding: 0.15rem 0.6rem;
    cursor: pointer;
  }
  .concert-pager button:hover:not(:disabled) { color: var(--text); }
  .concert-pager button:disabled { opacity: 0.4; cursor: default; }

  /* el campo de evento de la búsqueda, con el relleno lateral del filtro de año */
  .concert-event {
    padding: 0.75rem 1.25rem 0;
  }

  .concert-form {
    padding: 1rem 1.25rem 1.25rem;
    overflow-y: auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
  }
  .concert-form label,
  .concert-field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: var(--fs-sm);
    color: var(--text-muted);
    flex: 1;
    min-width: 0;
  }
  .concert-form-row { display: flex; gap: 0.7rem; }
  .concert-form input,
  .concert-form textarea {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-md);
    padding: 0.4rem 0.55rem;
    width: 100%;
    box-sizing: border-box;
  }
  /* empata con el anti-zoom de base.css y gana por orden: en táctil, el suelo sin zoom de ios */
  @media (hover: none) {
    .concert-form input,
    .concert-form textarea { font-size: var(--fs-input-touch); }
  }
  .concert-form textarea { resize: vertical; }
  .concert-form input:focus,
  .concert-form textarea:focus {
    outline: none;
    border-color: var(--accent);
  }

  .concert-form-actions {
    display: flex;
    gap: 0.5rem;
  }
  .concert-form-actions button {
    border: 1px solid var(--border);
    background: var(--bg-card);
    color: var(--text-muted);
    border-radius: var(--radius);
    padding: 0.3rem 0.9rem;
    font: inherit;
    font-size: var(--fs-sm);
    cursor: pointer;
    transition: all 0.05s;
  }
  .concert-form-actions .concert-save {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  .concert-form-actions .concert-save:hover:not(:disabled) { opacity: 0.85; }
  .concert-form-actions .concert-cancel:hover { color: var(--text); }
  .concert-form-actions button:disabled { opacity: 0.5; cursor: default; }
</style>
