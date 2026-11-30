<script lang="ts">
  // Badge de records del hero. Los bolos a los que fuiste van dentro, como una
  // sección más: son otra distinción de la entidad y no merecen un segundo botón
  // idéntico al lado (el ticket en el trigger ya dice que ahí hay directo). Lo mismo
  // las listas del generador Favourites en las que la elegiste (la estrella).
  //
  // Ausencia NO es prueba de lo contrario: un concierto dado de alta a mano no
  // tiene setlist, así que un tema puede haber sonado sin que aquí conste.
  import { api, createFetchController, getFavouritesDefaultRank, getWeekStart, ACCOLADE_RECORD_KEYS, WEEK_SCOPED_ACCOLADES, type Accolade, type ConcertRef, type EntityType, type FavouritePick, type RankingMetric, type WeekStartOption } from '$lib/api';
  import { parseSpan } from '@sis/shared';
  import HoverPopover from '$lib/components/HoverPopover.svelte';
  import IconTicket from '$lib/icons/IconTicket.svelte';
  import IconStar from '$lib/icons/IconStar.svelte';
  import { defaultRankLabel, favouritesHref, favouritesTitle, spanLabel } from '$lib/utils/favourites';
  import { formatCalendarDate } from '$lib/utils/format';
  import { accoladeLabel, accoladeMedal, formatAccoladeValue } from '$lib/utils/accolades';
  import { toIsoDate, weekDateRange } from '$lib/utils/periods';

  let {
    entityType,
    entityId,
    concerts = [],
    showRecords = true,
    favourites = false,
  }: {
    entityType: EntityType;
    entityId: string;
    // en el artista, los bolos suyos; en el tema, aquellos cuyo setlist lo incluía.
    // llegan con la respuesta de detalle, así que no cuestan una petición aparte
    concerts?: ConcertRef[];
    // una entidad fusionada no tiene records propios (son del target), pero sus
    // bolos sí se muestran: por eso el badge se pinta igual y sólo se salta el fetch
    showRecords?: boolean;
    // las listas de favoritos piden su propia lectura: sólo los heroes, nunca cada fila
    // de una lista (TrackList y los álbumes del artista montan este mismo badge)
    favourites?: boolean;
  } = $props();

  // el artista se ve, el tema se escucha
  let liveVerb = $derived(entityType === 'track' ? 'Heard live' : 'Seen live');
  const place = (c: ConcertRef) => [c.venue, c.city].filter(Boolean).join(' · ');

  // plural con el que /records, /top y /charts nombran el tipo en su query
  let chartType = $derived(entityType === 'artist' ? 'artists' : entityType === 'album' ? 'albums' : 'tracks');
  let weekStart = $state<WeekStartOption>('monday');

  // cada record vive en la sección homónima de /records (id = clave de su lista)
  function recordsHref(a: Accolade): string | null {
    const key = (ACCOLADE_RECORD_KEYS as Record<string, string>)[a.type];
    return key ? `/records?tab=${chartType}#${key}` : null;
  }

  // el top con el rango exacto en que se midió el valor y la entidad enfocada
  const topRangeHref = (start: string, end: string) =>
    `/top?tab=${chartType}&range=custom&startDate=${start}&endDate=${end}&focus=${entityId}`;

  // sólo un record semanal tiene un "cuándo" que enseñar: su valor lleva al top
  // de esa semana. El resto son all-time y la fila entera va a /records
  function periodHref(a: Accolade): string | null {
    if (!a.week || !WEEK_SCOPED_ACCOLADES.has(a.type)) return null;
    const range = weekDateRange(a.week, weekStart);
    return range ? topRangeHref(toIsoDate(range.start), toIsoDate(range.end)) : null;
  }

  let accolades = $state<Accolade[]>([]);
  let picks = $state<FavouritePick[]>([]);
  let metric = $state<RankingMetric>('time');
  let loading = $state(true);
  let open = $state(false);
  const fetchCtrl = createFetchController();
  const picksCtrl = createFetchController();

  const formatValue = (a: Accolade) => formatAccoladeValue(a, metric);

  // el record de directo (nº de bolos) se pinta en la cabecera de la sección de
  // conciertos, no como una fila más: ahí abajo están esos mismos bolos listados y
  // una fila "Seen live · 1 show" encima sólo repetiría el título
  const liveType = $derived(entityType === 'track' ? 'mostHeardLive' : 'mostConcerts');
  let liveAccolade = $derived(concerts.length > 0 ? accolades.find(a => a.type === liveType) ?? null : null);

  // separar year-end finishes del resto para renderizarlos en su propia sección
  let regularAccolades = $derived(accolades.filter(a => a.type !== 'yearEnd' && a.type !== liveAccolade?.type));
  // agrupar year-end por rank y juntar los años en un array ordenado desc
  let yearEndGroups = $derived.by(() => {
    const byRank = new Map<number, number[]>();
    for (const a of accolades) {
      if (a.type !== 'yearEnd' || a.year == null) continue;
      const arr = byRank.get(a.rank) ?? [];
      arr.push(a.year);
      byRank.set(a.rank, arr);
    }
    return [...byRank.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([rank, years]) => ({ rank, years: years.sort((a, b) => b - a) }));
  });

  // resumen compacto: agrupar por rank (gold/silver/bronze/#N) y mostrar los 3 primeros grupos
  let triggerGroups = $derived.by(() => {
    const counts = new Map<number, number>();
    for (const a of accolades) counts.set(a.rank, (counts.get(a.rank) ?? 0) + 1);
    return [...counts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([rank, count]) => ({ rank, count }));
  });
  let triggerPreview = $derived(triggerGroups.slice(0, 3));
  let triggerOverflow = $derived.by(() => {
    const shown = triggerPreview.reduce((s, g) => s + g.count, 0);
    return Math.max(0, accolades.length - shown);
  });

  // etiqueta del trigger: enumera lo que hay dentro, que puede ser sólo directo
  let triggerLabel = $derived([
    accolades.length > 0 ? `${accolades.length} record${accolades.length !== 1 ? 's' : ''}` : null,
    concerts.length > 0 ? `${liveVerb}${concerts.length > 1 ? ` · ${concerts.length} times` : ''}` : null,
    picks.length > 0 ? `In ${picks.length} favourites list${picks.length !== 1 ? 's' : ''}` : null,
  ].filter(Boolean).join(' · '));

  $effect(() => {
    void entityId;
    picks = [];
    if (!favourites) return;
    const signal = picksCtrl.reset();
    api.favouritePicks(entityType, entityId, getFavouritesDefaultRank(), signal)
      .then(r => { if (!signal.aborted) picks = r; })
      .catch(() => { /* sin listas el badge sigue con records y bolos */ });
    return () => picksCtrl.abort();
  });

  $effect(() => {
    void entityId;
    open = false;
    if (!showRecords) {
      accolades = [];
      loading = false;
      return;
    }
    const signal = fetchCtrl.reset();
    weekStart = getWeekStart();
    loading = true;
    accolades = [];
    api.accolades(entityType, entityId, signal)
      .then(r => {
        if (signal.aborted) return;
        metric = r.metric;
        accolades = [...r.accolades].sort((a, b) => a.rank - b.rank);
        loading = false;
      })
      .catch(() => { if (!signal.aborted) { accolades = []; loading = false; } });
    return () => fetchCtrl.abort();
  });

</script>

{#snippet medalLabel(a: Accolade)}
  <span class="popover-medal" class:popover-medal--text={a.rank > 3}>{accoladeMedal(a.rank)}</span>
  <span class="popover-label">{accoladeLabel(a)}</span>
{/snippet}

<!-- los bolos no se esperan: vienen con el detalle, así que el badge ya puede
     pintarse mientras los accolades siguen en vuelo -->
{#if concerts.length > 0 || picks.length > 0 || (!loading && accolades.length > 0)}
  <HoverPopover label={triggerLabel} tone="gold" bind:open>
    {#snippet trigger()}
      {#each triggerPreview as g}
        <span class="trigger-medal" class:trigger-medal--text={g.rank > 3}>
          {accoladeMedal(g.rank)}{#if g.count > 1}<span class="trigger-times">×{g.count}</span>{/if}
        </span>
      {/each}
      {#if triggerOverflow > 0}<span class="trigger-more">+{triggerOverflow}</span>{/if}
      {#if concerts.length > 0}
        <span class="trigger-live">
          <IconTicket size={14} />{#if concerts.length > 1}<span class="trigger-live-count">{concerts.length}</span>{/if}
        </span>
      {/if}
      {#if picks.length > 0}
        <span class="trigger-live">
          <IconStar size={13} filled />{#if picks.length > 1}<span class="trigger-live-count">{picks.length}</span>{/if}
        </span>
      {/if}
    {/snippet}

    <!-- cada grupo (records, year-end, bolos, favoritos) es un título y su lista -->
    <div class="popover-groups">
      {#if regularAccolades.length > 0}
        <section class="popover-group">
          <div class="popover-title">Records</div>
          <ul class="popover-list">
            {#each regularAccolades as a}
              {@const href = recordsHref(a)}
              {@const valueHref = periodHref(a)}
              <li>
                {#if valueHref}
                  <!-- fila partida: la etiqueta lleva a la sección de /records y el
                       valor al top de la semana en que se midió. Dos enlaces, así
                       que ninguno puede envolver al otro -->
                  <div class="popover-row popover-row--split">
                    <a {href} class="popover-main">{@render medalLabel(a)}</a>
                    <a href={valueHref} class="popover-value popover-value--link" title="Top {chartType} that week">{formatValue(a)}</a>
                  </div>
                {:else}
                  <a {href} class="popover-row" class:popover-row--link={!!href}>
                    {@render medalLabel(a)}
                    <span class="popover-value">{formatValue(a)}</span>
                  </a>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if yearEndGroups.length > 0}
        <section class="popover-group">
          <div class="popover-title">Year-end finishes</div>
          <div class="popover-pills">
            {#each yearEndGroups as g}
              <span class="popover-pill" class:popover-pill--text={g.rank > 3}>
                <span class="pill-medal">{accoladeMedal(g.rank)}</span>
                {#if g.years.length > 1}<span class="pill-count">×{g.years.length}</span>{/if}
                <span class="pill-years">{#each g.years as year, yi}{#if yi > 0},{' '}{/if}<a href={topRangeHref(`${year}-01-01`, `${year}-12-31`)} class="pill-year-link">{year}</a>{/each}</span>
              </span>
            {/each}
          </div>
        </section>
      {/if}

      {#if concerts.length > 0}
        <section class="popover-group">
          <div class="popover-title live-title">
            <span>{liveVerb}</span>
            {#if liveAccolade}
              <a class="live-title-rank" href={recordsHref(liveAccolade)}>{accoladeMedal(liveAccolade.rank)} {formatValue(liveAccolade)}</a>
            {/if}
          </div>
          <ul class="popover-list">
            {#each concerts as c (c.id)}
              <li>
                <a class="popover-row popover-row--link" href="/concert/{c.id}">
                  <span class="live-date">{formatCalendarDate(c.date)}</span>
                  <span class="live-place">
                    <!-- {' · '} y no un literal: svelte recorta los espacios pegados al
                         borde de un bloque y el separador salía sin ellos -->
                    {#if entityType === 'track'}{c.artistName}{#if place(c)}{' · '}{/if}{/if}{place(c)}
                  </span>
                </a>
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if picks.length > 0}
        <section class="popover-group">
          <div class="popover-title">Your favourites</div>
          <ul class="popover-list">
            {#each picks as p (`${p.basis}:${p.span}`)}
              {@const span = parseSpan(p.span)}
              {#if span}
                <li>
                  <!-- una línea, como las de records: el tipo ya lo dice la página y "Your
                       favourites" la sección, así que el rótulo es el periodo y su lectura; el
                       valor, el tamaño de la lista o su puesto por escucha si se pidió -->
                  <a
                    class="popover-row popover-row--link"
                    href={favouritesHref(entityType, p.basis, p.span)}
                    title={[favouritesTitle(entityType, span), p.basis === 'released' ? 'by release' : 'by listening date', `${p.rank} of ${p.total}`, defaultRankLabel(p.defaultRank)].filter(Boolean).join(' · ')}
                  >
                    <span class="popover-medal" class:popover-medal--text={p.rank > 3}>{accoladeMedal(p.rank)}</span>
                    <span class="popover-label fav-label">{spanLabel(span)} · {p.basis === 'released' ? 'released' : 'played'}</span>
                    <span class="popover-value">{p.defaultRank !== undefined ? defaultRankLabel(p.defaultRank) : `of ${p.total}`}</span>
                  </a>
                </li>
              {/if}
            {/each}
          </ul>
        </section>
      {/if}
    </div>
  </HoverPopover>
{/if}

<style>
  /* el trigger, el panel y las filas los estila HoverPopover; aquí sólo queda
     lo propio de los records: medallas y pills de year-end */
  .trigger-medal {
    font-size: var(--fs-md);
    line-height: 1;
    display: inline-flex;
    align-items: center;
    gap: 0.05rem;
  }
  .trigger-medal--text {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    font-weight: 700;
  }
  .trigger-times {
    font-family: var(--font-mono);
    font-size: var(--fs-2xs);
    font-weight: 700;
    opacity: 0.7;
  }
  .trigger-more {
    font-size: var(--fs-2xs);
    font-weight: 700;
    opacity: 0.7;
  }
  /* el ticket mantiene el verde aunque el trigger se ponga dorado al hover: es el
     único distintivo que no es una posición en un ranking, sino haber estado allí. La
     estrella de favoritos lo comparte: tampoco es un ranking de escuchas, es una elección */
  .trigger-live {
    display: inline-flex;
    align-items: center;
    gap: 0.15rem;
    color: var(--accent);
  }
  .trigger-live-count {
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
  }

  /* el periodo en una línea, recortado si no cabe, como un rótulo de record */
  .fav-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* la cabecera de la sección de directo lleva a la derecha el record: la medalla
     y el número de bolos (HoverPopover pinta el resto del .popover-title) */
  .live-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .live-title-rank {
    color: var(--text);
    white-space: nowrap;
    text-decoration: none;
    transition: color 0.05s;
  }
  .live-title-rank:hover {
    color: var(--accent);
  }

  /* fila partida: la etiqueta hereda el hover de fila y el valor se marca como
     enlace propio con subrayado punteado, para que se lea que va a otro sitio */
  .popover-row.popover-row--split {
    padding: 0;
    gap: 0;
  }
  .popover-main {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    flex: 1;
    min-width: 0;
    padding: 0.35rem 0.4rem;
    border-radius: var(--radius);
    color: inherit;
    text-decoration: none;
    transition: background 0.05s;
  }
  .popover-main:hover {
    background: var(--accent-a10);
  }
  .popover-value--link {
    padding: 0.35rem 0.4rem;
    border-radius: var(--radius);
    text-decoration: underline dotted;
    text-decoration-color: var(--text-muted);
    text-underline-offset: 3px;
    transition: background 0.05s, color 0.05s;
  }
  .popover-value--link:hover {
    color: var(--accent);
    background: var(--accent-a10);
  }

  /* la fecha hace de columna fija a la izquierda, como la medalla en los records */
  .live-date {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .live-place {
    font-size: var(--fs-sm);
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .popover-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    padding: 0.1rem 0.2rem 0.2rem;
  }
  .popover-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.2rem 0.55rem 0.2rem 0.4rem;
    border-radius: 999px;
    background: var(--accent-a10);
    border: 1px solid var(--accent-a15);
    font-size: var(--fs-sm);
    color: var(--text);
    line-height: 1.2;
    white-space: nowrap;
  }
  .popover-pill--text .pill-medal {
    font-size: var(--fs-xs);
    font-weight: 700;
    color: var(--text-muted);
  }
  .pill-medal {
    font-size: var(--fs-md);
    line-height: 1;
  }
  .pill-count {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    font-size: var(--fs-xs);
    font-weight: 700;
    color: var(--text);
    background: var(--border);
    border-radius: 999px;
    padding: 0 0.35rem;
    min-width: 1rem;
    text-align: center;
  }
  .pill-years {
    color: var(--text-muted);
    font-size: var(--fs-xs);
  }
  .pill-year-link {
    color: var(--text-muted);
    text-decoration: none;
    transition: color 0.05s;
  }
  .pill-year-link:hover {
    color: var(--text);
    text-decoration: underline;
  }
  .popover-medal {
    font-size: var(--fs-base);
    line-height: 1;
    min-width: 1.4rem;
    text-align: center;
  }
  .popover-medal--text {
    font-size: var(--fs-sm);
    font-weight: 700;
    color: var(--text-muted);
  }
</style>
