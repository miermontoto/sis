<script lang="ts">
  // una lista del generador Favourites dentro de la tarjeta de su tipo en el perfil
  // ("Favourite albums" agrupa las de álbumes): el periodo como cabecera, cómo se lee
  // (lanzamiento o escucha) y los ítems en el orden que eligió su dueño. Los cinco
  // primeros van en el mismo collage que los tops del perfil y el resto en filas,
  // plegadas. Sólo lectura: la lista se edita en el generador
  import { parseSpan, type FavouriteList } from '@sis/shared';
  import TopCollage from './TopCollage.svelte';
  import TrackItem from './TrackItem.svelte';
  import { toPlural } from './EntityTypePicker.svelte';
  import { fromTopItem, type LibraryItem } from '$lib/utils/library-items';
  import { basisLine, defaultRankLabel, spanLabel } from '$lib/utils/favourites';

  // los que caben en el collage (uno grande y cuatro pequeños)
  const COLLAGE_SIZE = 5;

  let { list }: { list: FavouriteList } = $props();

  let expanded = $state(false);
  const span = $derived(parseSpan(list.span));
  const items = $derived(list.items.map((r) => fromTopItem(r, toPlural(list.type))).filter((i): i is LibraryItem => i !== null));
  const rest = $derived(items.slice(COLLAGE_SIZE));
  // un artista no lleva subtítulo en las filas de la app (fromTopItem le pone un género)
  const subtitleOf = (item: LibraryItem) => (item.kind === 'artist' ? '' : item.subtitle);
  const hrefOf = (item: LibraryItem) => `/${item.kind}/${item.id}`;
  // puesto por escucha, alineado con list.items: vacío si el servidor no lo mandó
  // (fromTopItem no descarta nada en una lista ya formateada, así que el índice casa)
  const rankLabel = (i: number) => defaultRankLabel(list.defaultRanks?.[i]);
</script>

{#if span && items.length > 0}
  <div class="fav-block">
    <!-- cabecera y collage: un grupo, más pegados entre sí que al resto -->
    <div class="fav-main">
      <div class="fav-head" title={basisLine(list.basis, span)}>
        <span class="fav-period">{spanLabel(span)}</span>
        <span class="fav-basis">{list.basis === 'released' ? 'released' : 'played'}</span>
        <span class="fav-count">{items.length}</span>
      </div>
      <TopCollage items={items.slice(0, COLLAGE_SIZE).map((item, i) => ({
        href: hrefOf(item),
        rank: i + 1,
        imageUrl: item.imageUrl,
        name: item.name,
        stat: [rankLabel(i), subtitleOf(item)].filter(Boolean).join(' · '),
      }))} />
    </div>

    {#if rest.length > 0}
      {#if expanded}
        <div class="track-list fav-rest">
          {#each rest as item, i (item.key)}
            {@const subtitle = subtitleOf(item)}
            {@const rank = rankLabel(COLLAGE_SIZE + i)}
            <TrackItem
              compact
              rank={COLLAGE_SIZE + i + 1}
              imageUrl={item.imageUrl}
              imageRound={item.kind === 'artist'}
              imageHref={hrefOf(item)}
              name={item.name}
              nameHref={hrefOf(item)}
              entity={{ type: item.kind, id: item.id, name: item.name, imageUrl: item.imageUrl }}
              subtitle={subtitle ? subtitleSnippet : undefined}
              meta={rank ? rankSnippet : undefined}
            />
            {#snippet subtitleSnippet()}{subtitle}{/snippet}
            {#snippet rankSnippet()}<span class="fav-default-rank">{rank}</span>{/snippet}
          {/each}
        </div>
      {/if}
      <button class="show-all-btn fav-more" onclick={() => (expanded = !expanded)}>
        {expanded ? 'Show less' : `Show all ${items.length}`}
      </button>
    {/if}
  </div>
{/if}

<style>
  .fav-block { min-width: 0; display: flex; flex-direction: column; gap: 0.75rem; }
  .fav-main { display: flex; flex-direction: column; gap: 0.6rem; }
  /* cabecera del bloque: el periodo manda, la lectura y el recuento van en muted */
  .fav-head {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
  }
  .fav-period {
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--text);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fav-basis {
    flex: 1;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    letter-spacing: var(--track-wide);
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .fav-count {
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
  .fav-default-rank {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
  }
  .fav-more { align-self: flex-start; }
</style>
