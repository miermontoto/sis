<script lang="ts">
  import DatePicker from './DatePicker.svelte';
  import { todayKey } from '$lib/utils/calendar';

  interface Props {
    value: string;
    onchange: (range: string) => void;
    startDate?: string;
    endDate?: string;
    ondatechange?: (start: string, end: string) => void;
    // false en las vistas cuyo endpoint no acepta fechas (perfil, compare)
    custom?: boolean;
    // día pasado en el que acaba el rango con nombre ('' = hoy): el ranking tal y como
    // estaba. Sólo se pinta con onasofchange y nunca con custom, que ya trae su fin
    asOf?: string;
    onasofchange?: (day: string) => void;
  }

  let { value, onchange, startDate = '', endDate = '', ondatechange, custom = true, asOf = '', onasofchange }: Props = $props();

  const ranges = [
    { key: 'week', label: '7D' },
    { key: 'month', label: '30D' },
    { key: '3months', label: '3M' },
    { key: '6months', label: '6M' },
    { key: 'year', label: '1Y' },
    { key: 'thisYear', label: 'YTD' },
    { key: 'all', label: 'All' },
  ];

  const today = todayKey();

  function handleDate(which: 'start' | 'end', val: string) {
    const s = which === 'start' ? val : startDate;
    const en = which === 'end' ? val : endDate;
    if (s && en && s <= en) ondatechange?.(s, en);
  }
</script>

<!-- grupos: los rangos y sus extras (fechas de custom, as of); el hueco entre grupos es mayor que entre botones -->
<div class="time-range-selector">
  <div class="range-options">
    {#each ranges as r}
      <button
        class="range-btn"
        class:active={value === r.key}
        onclick={() => onchange(r.key)}
      >
        {r.label}
      </button>
    {/each}
    {#if custom}
      <button
        class="range-btn"
        class:active={value === 'custom'}
        onclick={() => onchange('custom')}
      >
        Custom
      </button>
    {/if}
  </div>
  {#if custom}
    {#if value === 'custom'}
      <div class="custom-dates">
        <DatePicker value={startDate} label="Start date" placeholder="Start" max={endDate || today} onchange={(v) => handleDate('start', v)} />
        <span class="date-sep">—</span>
        <DatePicker value={endDate} label="End date" placeholder="End" min={startDate} max={today} onchange={(v) => handleDate('end', v)} />
      </div>
    {/if}
  {/if}
  {#if onasofchange && value !== 'custom'}
    <div class="as-of">
      <span class="as-of-label">As of</span>
      <DatePicker value={asOf} label="As of" placeholder="Today" max={today} clearable onchange={onasofchange} />
    </div>
  {/if}
</div>

<style>
  .custom-dates {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .date-sep {
    color: var(--text-muted);
    font-size: var(--fs-md);
  }

  .as-of {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .as-of-label {
    color: var(--text-muted);
    font-family: var(--font-mono);
    font-size: var(--fs-2xs);
    letter-spacing: var(--track-wide);
    text-transform: uppercase;
  }
</style>
