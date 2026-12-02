<script lang="ts">
  // Línea de artistas del hero de álbum y tema. Junto a cada uno, la posición de esta
  // entidad dentro de su catálogo: la fila que ocupa en sus top albums/tracks all-time, la
  // misma que enseña la página del artista que enlaza el nombre ("Eminem (#3)", el detalle en
  // el title)
  import { api, createFetchController, getShowArtistRanks, type ArtistScopedRank, type RankingMetric } from '$lib/api';
  import { attributionVersion } from '$lib/stores/attribution';

  let {
    entityType,
    entityId,
    artists,
    metric,
    ranked = true,
  }: {
    entityType: 'track' | 'album';
    entityId: string;
    artists: { id: string; name: string }[];
    metric: RankingMetric;
    // un alias o un álbum dentro de una colección rankean con otro id: no tienen fila propia
    ranked?: boolean;
  } = $props();

  let ranks = $state<Record<string, ArtistScopedRank>>({});
  const fetchCtrl = createFetchController();
  // se lee al montar: los heroes y la hoja de now playing remontan al abrirse, así que
  // cambiarlo en settings ya vale para el siguiente
  const showRanks = getShowArtistRanks();

  // los ids como string: el detalle se relee con cada play confirmado y trae un array
  // nuevo con los mismos artistas, que no debe relanzar un escaneo por artista
  let artistKey = $derived(artists.map(a => a.id).join(','));

  let metricLabel = $derived(metric === 'plays' ? 'plays' : 'listening time');

  $effect(() => {
    const ids = artistKey ? artistKey.split(',') : [];
    // merges, colecciones y créditos mueven las posiciones (ver attributionVersion)
    void attributionVersion();
    ranks = {};
    // apagado no se pide: es un escaneo de ranking por artista
    if (!showRanks || !ranked || ids.length === 0) return;
    const signal = fetchCtrl.reset();
    api.artistScopedRanks(entityType, entityId, ids, metric, signal)
      .then(r => { if (!signal.aborted) ranks = r; })
      .catch(() => {});
    return () => fetchCtrl.abort();
  });
</script>

<!-- el nbsp pega la posición a su artista: al partirse la línea bajan juntos -->
<p class="detail-subtitle">
  {#each artists as artist, i (artist.id)}
    {@const pos = ranks[artist.id]}
    <!-- con un solo tema/álbum del artista en la biblioteca, el #1 no dice nada -->
    <a href="/artist/{artist.id}">{artist.name}</a>{#if pos && pos.total > 1}&nbsp;<span class="artist-rank" title="#{pos.rank} of {artist.name}'s {pos.total} {entityType}s, all time by {metricLabel}">(#{pos.rank})</span>{/if}{#if i < artists.length - 1}{', '}{/if}
  {/each}
</p>

<style>
  .artist-rank {
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
</style>
