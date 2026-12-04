<script lang="ts">
  // "Event" del alta y la edición de un concierto: un bolo propio, telonero de
  // otro bolo de ese día o un acto de un festival (existente o nuevo). Sin fecha
  // (la pestaña de setlist.fm, donde la pone el setlist) se ofrecen los bolos de
  // cualquier día y es la elección la que acota la lista de setlists.
  import type { Concert, FestivalSummary } from '$lib/api';
  import { formatCalendarDate } from '$lib/utils/format';
  import { headlinerCandidates, type EventChoice, type EventKind } from '$lib/utils/concert-events';

  let {
    choice = $bindable(),
    concerts,
    festivals,
    date,
    selfId = null,
  }: {
    choice: EventChoice;
    concerts: Concert[];
    festivals: FestivalSummary[];
    date: string | null;
    selfId?: number | null;
  } = $props();

  const KINDS: { kind: EventKind; label: string }[] = [
    { kind: 'show', label: 'Own show' },
    { kind: 'support', label: 'Opening act' },
    { kind: 'festival', label: 'Festival' },
  ];

  let candidates = $derived(headlinerCandidates(concerts, date, selfId));

  // con otra fecha la cabeza elegida puede dejar de valer: se suelta, y el alta
  // queda a medias hasta elegir otra. Con la lista aún sin cargar no se sabe, y
  // soltarla ahí vaciaba la cabeza de un telonero nada más abrir su edición
  $effect(() => {
    if (concerts.length === 0) return;
    if (choice.kind === 'support' && choice.headlinerId !== null && !candidates.some(c => c.id === choice.headlinerId)) {
      choice.headlinerId = null;
    }
  });

  function pick(kind: EventKind) {
    choice.kind = kind;
    // el festival más reciente es el caso común (los actos de un festival se dan
    // de alta seguidos); sin ninguno, uno nuevo
    if (kind === 'festival' && choice.festivalId === null) choice.festivalId = festivals[0]?.id ?? 'new';
  }

  const candidateLabel = (c: Concert) => date === null
    ? `${formatCalendarDate(c.date)} · ${c.artistName}`
    : [c.artistName, c.venue].filter(Boolean).join(' · ');
  const festivalLabel = (f: FestivalSummary) =>
    `${f.name} · ${f.firstDate === f.lastDate ? formatCalendarDate(f.firstDate) : `${formatCalendarDate(f.firstDate)} – ${formatCalendarDate(f.lastDate)}`}`;
</script>

<div class="ev">
  <span>Event</span>
  <div class="range-options">
    {#each KINDS as k (k.kind)}
      <button type="button" class="range-btn" class:active={choice.kind === k.kind} onclick={() => pick(k.kind)}>{k.label}</button>
    {/each}
  </div>

  {#if choice.kind === 'support'}
    {#if candidates.length > 0}
      <select bind:value={choice.headlinerId} aria-label="Opening for">
        <option value={null} disabled>Opening for…</option>
        {#each candidates as c (c.id)}
          <option value={c.id}>{candidateLabel(c)}</option>
        {/each}
      </select>
    {:else}
      <p class="ev-hint">
        {date === null ? 'No concert to open for yet: log the headliner first.' : `No other concert logged on ${formatCalendarDate(date)}: log the headliner first.`}
      </p>
    {/if}
  {:else if choice.kind === 'festival'}
    <select bind:value={choice.festivalId} aria-label="Festival">
      {#each festivals as f (f.id)}
        <option value={f.id}>{festivalLabel(f)}</option>
      {/each}
      <option value="new">New festival…</option>
    </select>
    {#if choice.festivalId === 'new'}
      <input type="text" bind:value={choice.festivalName} placeholder="Festival name" aria-label="Festival name" maxlength="200" />
    {/if}
  {/if}
</div>

<style>
  .ev {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
  .ev select,
  .ev input {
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
    .ev select,
    .ev input { font-size: var(--fs-input-touch); }
  }
  .ev select:focus,
  .ev input:focus {
    outline: none;
    border-color: var(--accent);
  }
  .ev-hint {
    font-size: var(--fs-sm);
  }
</style>
