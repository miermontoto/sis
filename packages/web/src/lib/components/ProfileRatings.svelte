<script lang="ts">
  // valoraciones de álbum en el perfil: la fila del álbum con sus estrellas y, si la
  // escribió, la reseña debajo. Sólo lectura: se valora desde el detalle del álbum
  import { SvelteSet } from 'svelte/reactivity';
  import { ALBUM_RATING_MAX, type ProfileRating } from '$lib/api';
  import TrackItem from './TrackItem.svelte';
  import IconStar from '$lib/icons/IconStar.svelte';

  // filas visibles antes de "show all", y largo a partir del cual la reseña se recorta
  const PREVIEW = 8;
  const REVIEW_CLAMP_CHARS = 280;
  const STAR_SIZE = 13;

  let { ratings }: { ratings: ProfileRating[] } = $props();

  let expanded = $state(false);
  const openReviews = new SvelteSet<string>();
  const stars = Array.from({ length: ALBUM_RATING_MAX }, (_, i) => i + 1);
  const shown = $derived(expanded ? ratings : ratings.slice(0, PREVIEW));
  const withReview = $derived(ratings.filter((r) => r.review).length);
</script>

<div class="card">
  <div class="section-header">
    <h3 class="section-title">Ratings</h3>
    <span class="ratings-count">{ratings.length}{withReview ? ` · ${withReview} reviewed` : ''}</span>
  </div>
  <div class="track-list">
    {#each shown as r (r.albumId)}
      {@const long = (r.review?.length ?? 0) > REVIEW_CLAMP_CHARS}
      {@const open = openReviews.has(r.albumId)}
      <div class="rating">
        <TrackItem
          imageUrl={r.album.imageUrl}
          imageHref="/album/{r.albumId}"
          name={r.album.name}
          nameHref="/album/{r.albumId}"
          entity={{ type: 'album', id: r.albumId, name: r.album.name, imageUrl: r.album.imageUrl, parentArtistId: r.artists[0]?.id }}
          subtitle={r.artists.length ? artistsSnippet : undefined}
          meta={starsSnippet}
        />
        {#snippet artistsSnippet()}{r.artists.map((a) => a.name).join(', ')}{/snippet}
        {#snippet starsSnippet()}
          <span class="stars" role="img" aria-label="{r.rating} of {ALBUM_RATING_MAX} stars">
            {#each stars as value (value)}<IconStar size={STAR_SIZE} filled={value <= r.rating} />{/each}
          </span>
        {/snippet}
        {#if r.review}
          <div class="rating-review">
            <p class="review" class:review--clamped={long && !open}>{r.review}</p>
            {#if long}
              <button class="review-more" onclick={() => (open ? openReviews.delete(r.albumId) : openReviews.add(r.albumId))}>
                {open ? 'Show less' : 'Read more'}
              </button>
            {/if}
          </div>
        {/if}
      </div>
    {/each}
  </div>
  {#if ratings.length > PREVIEW}
    <button class="show-all-btn ratings-more" onclick={() => (expanded = !expanded)}>
      {expanded ? 'Show less' : `Show all ${ratings.length}`}
    </button>
  {/if}
</div>

<style>
  .ratings-count {
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
  .stars {
    display: inline-flex;
    gap: 1px;
    color: var(--accent);
  }
  /* la reseña cuelga de la fila, alineada con el nombre y no con la carátula: relleno
     izquierdo de la fila (--row-pad lleva dos valores en móvil, no entra en un calc) +
     carátula + hueco */
  .rating { --review-indent: calc(0.75rem + var(--row-art) + var(--row-gap)); }
  @media (max-width: 768px) {
    .rating { --review-indent: calc(0.375rem + var(--row-art) + var(--row-gap)); }
  }
  /* fila y reseña apiladas; la reseña sangra bajo el nombre y deja aire bajo su bloque */
  .rating {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
  }
  .rating-review {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.2rem;
    padding: 0 0 0.6rem var(--review-indent);
  }
  .review {
    font-size: var(--fs-sm);
    line-height: 1.5;
    color: var(--text-secondary);
    white-space: pre-line;
    overflow-wrap: anywhere;
  }
  .review--clamped {
    display: -webkit-box;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .review-more {
    padding: 0;
    border: none;
    background: none;
    color: var(--accent);
    font-size: var(--fs-xs);
    cursor: pointer;
  }
  .ratings-more { align-self: flex-start; }
</style>
