<script lang="ts">
  import PeriodFields from './PeriodFields.svelte';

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
    // bar: una sola línea que se desplaza de lado, sin fechas ni "as of": los pinta
    // quien aloja la barra (el panel de filtros de /top, con PeriodFields)
    variant?: 'inline' | 'bar';
  }

  let { value, onchange, startDate = '', endDate = '', ondatechange, custom = true, asOf = '', onasofchange, variant = 'inline' }: Props = $props();

  const ranges = [
    { key: 'week', label: '7D' },
    { key: 'month', label: '30D' },
    { key: '3months', label: '3M' },
    { key: '6months', label: '6M' },
    { key: 'year', label: '1Y' },
    { key: 'thisYear', label: 'YTD' },
    { key: 'all', label: 'All' },
  ];

  // en la barra: qué lado tiene más botones fuera (se difumina) y el activo siempre a la vista
  let scroller = $state<HTMLElement | null>(null);
  let fadeStart = $state(false);
  let fadeEnd = $state(false);
  const SCROLL_SLACK_PX = 1;
  // ancho del difuminado de los lados (también en el css, vía --range-fade)
  const RANGE_FADE_PX = 24;

  function measure() {
    if (!scroller) return;
    const { scrollLeft, scrollWidth, clientWidth } = scroller;
    fadeStart = scrollLeft > SCROLL_SLACK_PX;
    fadeEnd = scrollLeft + clientWidth < scrollWidth - SCROLL_SLACK_PX;
  }

  // el activo, fuera del difuminado. Sólo el desplazamiento lateral: scrollIntoView
  // también movería la página
  function revealActive() {
    const btn = scroller?.querySelector<HTMLElement>('.range-btn.active');
    if (scroller && btn) {
      const b = btn.getBoundingClientRect();
      const box = scroller.getBoundingClientRect();
      if (b.right > box.right - RANGE_FADE_PX) scroller.scrollLeft += b.right - box.right + RANGE_FADE_PX;
      else if (b.left < box.left + RANGE_FADE_PX) scroller.scrollLeft -= box.left - b.left + RANGE_FADE_PX;
    }
    measure();
  }

  // también al cambiar el ancho: la barra se asienta después del primer pintado
  $effect(() => {
    if (variant !== 'bar' || !scroller) return;
    const ro = new ResizeObserver(revealActive);
    ro.observe(scroller);
    return () => ro.disconnect();
  });

  $effect(() => {
    void value;
    if (variant === 'bar') revealActive();
  });
</script>

<!-- grupos: los rangos y sus extras (fechas de custom, as of); el hueco entre grupos es mayor que entre botones -->
<div class="time-range-selector" class:time-range-selector--bar={variant === 'bar'}>
  <div
    class="range-options"
    class:fade-start={fadeStart}
    class:fade-end={fadeEnd}
    style:--range-fade="{RANGE_FADE_PX}px"
    bind:this={scroller}
    onscroll={variant === 'bar' ? measure : undefined}
  >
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
  {#if variant === 'inline'}
    <PeriodFields range={value} {startDate} {endDate} ondatechange={custom ? ondatechange : undefined} {asOf} {onasofchange} />
  {/if}
</div>

<style>
  /* una línea: lo que no cabe se desplaza de lado, sin barra visible (táctil y rueda) */
  .time-range-selector--bar {
    flex-wrap: nowrap;
    min-width: 0;
  }
  .time-range-selector--bar .range-options {
    flex-wrap: nowrap;
    overflow-x: auto;
    scrollbar-width: none;
    min-width: 0;
  }
  /* el lado con botones fuera se difumina: dice que la fila sigue */
  .fade-end {
    mask-image: linear-gradient(to right, #000 calc(100% - var(--range-fade)), transparent);
  }
  .fade-start {
    mask-image: linear-gradient(to left, #000 calc(100% - var(--range-fade)), transparent);
  }
  .fade-start.fade-end {
    mask-image: linear-gradient(to right, transparent, #000 var(--range-fade), #000 calc(100% - var(--range-fade)), transparent);
  }
  .time-range-selector--bar .range-options::-webkit-scrollbar {
    display: none;
  }
  .time-range-selector--bar .range-btn {
    flex-shrink: 0;
    white-space: nowrap;
  }
</style>
