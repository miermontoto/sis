<script lang="ts">
  // los extras de un rango: las fechas de custom o, en un rango con nombre, el
  // "as of". TimeRangeSelector los pinta en línea; /top, dentro de su panel de filtros
  import DatePicker from './DatePicker.svelte';
  import { todayKey } from '$lib/utils/calendar';

  interface Props {
    range: string;
    startDate?: string;
    endDate?: string;
    ondatechange?: (start: string, end: string) => void;
    // día pasado en el que acaba el rango con nombre ('' = hoy); sólo con onasofchange
    asOf?: string;
    onasofchange?: (day: string) => void;
  }

  let { range, startDate = '', endDate = '', ondatechange, asOf = '', onasofchange }: Props = $props();

  const today = todayKey();

  function handleDate(which: 'start' | 'end', val: string) {
    const s = which === 'start' ? val : startDate;
    const en = which === 'end' ? val : endDate;
    if (s && en && s <= en) ondatechange?.(s, en);
  }
</script>

{#if range === 'custom'}
  {#if ondatechange}
    <div class="period-field">
      <DatePicker value={startDate} label="Start date" placeholder="Start" max={endDate || today} onchange={(v) => handleDate('start', v)} />
      <span class="date-sep">—</span>
      <DatePicker value={endDate} label="End date" placeholder="End" min={startDate} max={today} onchange={(v) => handleDate('end', v)} />
    </div>
  {/if}
{:else if onasofchange}
  <div class="period-field">
    <span class="as-of-label">As of</span>
    <DatePicker value={asOf} label="As of" placeholder="Today" max={today} clearable onchange={onasofchange} />
  </div>
{/if}

<style>
  .period-field {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .date-sep {
    color: var(--text-muted);
    font-size: var(--fs-md);
  }

  .as-of-label {
    color: var(--text-muted);
    font-family: var(--font-mono);
    font-size: var(--fs-2xs);
    letter-spacing: var(--track-wide);
    text-transform: uppercase;
  }
</style>
