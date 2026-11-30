<script lang="ts">
  import { onMount } from 'svelte';
  import { api, type MergeRule, type ArtistRelationRule } from '$lib/api';

  let merges = $state<MergeRule[]>([]);
  let relations = $state<ArtistRelationRule[]>([]);
  let mergeSearch = $state('');
  let loading = $state(true);

  async function loadMerges() {
    try { merges = await api.listMerges(); } catch { merges = []; }
  }

  // relaciones soft: no tienen dirección ni canónico, así que la lista es plana
  async function loadRelations() {
    try { relations = await api.listArtistRelations(); } catch { relations = []; }
  }

  // optimista, igual que removeMerge
  async function removeRelation(id: number) {
    const previous = relations;
    relations = relations.filter(r => r.id !== id);
    try {
      await api.deleteArtistRelation(id);
    } catch (e) {
      console.error('[relation] error removing relation:', e);
      relations = previous;
    }
  }

  // optimista: la fila desaparece al instante y sólo se recarga si el servidor falla.
  // Esperar al round-trip para pintar hacía que borrar pareciera colgado.
  async function removeMerge(id: number) {
    const previous = merges;
    merges = merges.filter(m => m.id !== id);
    try {
      await api.deleteMerge(id);
    } catch (e) {
      console.error('[merge] error removing merge:', e);
      merges = previous;
    }
  }

  // promueve el source a canónico: el grupo entero (canónico viejo + hermanos) se repunta.
  // Aquí no se puede pintar optimista sin replicar la reescritura del grupo, así que se
  // marca la fila como en curso y se recarga al terminar.
  let swapping = $state<number | null>(null);
  async function swapDirection(m: MergeRule) {
    swapping = m.id;
    try {
      await api.makeCanonical(m.entity_type as 'artist' | 'album' | 'track', m.source_id);
      await loadMerges();
    } catch (e) {
      console.error('[merge] error swapping direction:', e);
    } finally {
      swapping = null;
    }
  }

  const MERGE_TYPE_ORDER: Record<string, number> = { artist: 0, album: 1, track: 2 };
  type MergeGroup = { artistId: string; artistName: string; artistImage: string | null; merges: MergeRule[] };
  function groupMergesByArtist(rules: MergeRule[], term: string): MergeGroup[] {
    const normStr = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    const filtered = term
      ? rules.filter(m =>
          normStr(m.target_name).includes(term) ||
          normStr(m.source_name).includes(term) ||
          normStr(m.artist_name ?? '').includes(term))
      : rules;
    const groups = new Map<string, MergeGroup>();
    for (const m of filtered) {
      const [aId, aName, aImg] = m.entity_type === 'artist'
        ? [m.target_id, m.target_name, m.target_image]
        : [m.artist_id ?? 'unknown', m.artist_name ?? 'Unknown', m.artist_image];
      if (!groups.has(aId)) groups.set(aId, { artistId: aId, artistName: aName, artistImage: aImg, merges: [] });
      groups.get(aId)!.merges.push(m);
    }
    for (const g of groups.values()) {
      g.merges.sort((a, b) => {
        const t = (MERGE_TYPE_ORDER[a.entity_type] ?? 9) - (MERGE_TYPE_ORDER[b.entity_type] ?? 9);
        if (t !== 0) return t;
        const tn = a.target_name.localeCompare(b.target_name);
        if (tn !== 0) return tn;
        return a.source_name.localeCompare(b.source_name);
      });
    }
    return [...groups.values()].sort((a, b) => a.artistName.localeCompare(b.artistName));
  }

  let expandedArtists = $state<Set<string>>(new Set());
  function toggleArtist(id: string) {
    const next = new Set(expandedArtists);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    expandedArtists = next;
  }

  onMount(async () => {
    await Promise.all([loadMerges(), loadRelations()]);
    loading = false;
  });
</script>

<div class="page-header">
  <a href="/settings" class="back-link">← Settings</a>
  <a href="/settings/merges/scan" class="scan-link">Scan for duplicates →</a>
</div>

{#if loading}
  <div class="loading">
    <div class="spinner"></div>
  </div>
{:else if merges.length === 0}
  <div class="card section-card">
    <h2 class="section-title">Merges</h2>
    <p style="color: var(--text-muted);">No merge rules configured.</p>
  </div>
{:else}
  {@const term = mergeSearch.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')}
  {@const groups = groupMergesByArtist(merges, term)}
  <div class="card section-card">
    <div class="merge-header">
      <h2 class="section-title merge-title">Merges <span class="merge-count">{merges.length} rule{merges.length !== 1 ? 's' : ''}</span></h2>
      <input class="merge-search" type="text" placeholder="Filter merges..." bind:value={mergeSearch} />
    </div>
    {#if groups.length > 0}
      <ul class="merge-groups">
        {#each groups as g}
          {@const open = term.length > 0 || expandedArtists.has(g.artistId)}
          <li class="merge-group" class:merge-group--open={open}>
            <button class="merge-group-header" onclick={() => toggleArtist(g.artistId)} aria-expanded={open}>
              <span class="merge-chevron">{open ? '▾' : '▸'}</span>
              {#if g.artistImage}
                <img class="merge-group-avatar" src={g.artistImage} alt="" />
              {:else}
                <div class="merge-group-avatar merge-group-avatar--empty"></div>
              {/if}
              <span class="merge-group-name">{g.artistName}</span>
              <span class="merge-group-count">{g.merges.length}</span>
            </button>
            {#if open}
              <ul class="merge-flat">
                {#each g.merges as m}
                  {@const round = m.entity_type === 'artist'}
                  <li class="merge-row">
                    <span class="merge-type-pill merge-type-pill--{m.entity_type}" title={m.entity_type}>{m.entity_type[0].toUpperCase()}</span>
                    <a class="merge-side" href="/{m.entity_type}/{m.source_id}" title={m.source_name}>
                      {#if m.source_image}
                        <img class="merge-flat-thumb" class:merge-flat-thumb--round={round} src={m.source_image} alt="" />
                      {:else}
                        <div class="merge-flat-thumb" class:merge-flat-thumb--round={round} class:merge-flat-thumb--empty={true}></div>
                      {/if}
                      <span class="merge-flat-name">{m.source_name}</span>
                    </a>
                    <span class="merge-arrow">→</span>
                    <a class="merge-side" href="/{m.entity_type}/{m.target_id}" title={m.target_name}>
                      {#if m.target_image}
                        <img class="merge-flat-thumb" class:merge-flat-thumb--round={round} src={m.target_image} alt="" />
                      {:else}
                        <div class="merge-flat-thumb" class:merge-flat-thumb--round={round} class:merge-flat-thumb--empty={true}></div>
                      {/if}
                      <span class="merge-flat-name">{m.target_name}</span>
                    </a>
                    <button
                      class="merge-flat-swap"
                      title="Make {m.source_name} the canonical one (repoints the whole group)"
                      disabled={swapping === m.id}
                      onclick={() => swapDirection(m)}
                    >⇅</button>
                    <button class="merge-flat-unmerge" title="Unmerge" onclick={() => removeMerge(m.id)}>&times;</button>
                  </li>
                {/each}
              </ul>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p style="color: var(--text-muted); padding: 0.5rem 0;">No merges match your filter.</p>
    {/if}
  </div>
{/if}

<!-- relaciones soft: sin dirección ni canónico, así que no hay swap ni agrupación por
     artista — cada fila es un enlace simétrico entre dos artistas -->
{#if !loading}
  <div class="card section-card">
    <div class="merge-header">
      <h2 class="section-title merge-title">Relations <span class="merge-count">{relations.length} link{relations.length !== 1 ? 's' : ''}</span></h2>
    </div>
    {#if relations.length === 0}
      <p style="color: var(--text-muted); padding: 0.5rem 0;">
        No artist relations configured. Add them from an artist page or its context menu.
      </p>
    {:else}
      <ul class="merge-flat merge-flat--flush">
        {#each relations as r (r.id)}
          <li class="merge-row">
            <span class="merge-type-pill merge-type-pill--relation" title="artist relation">R</span>
            <a class="merge-side" href="/artist/{r.a_id}" title={r.a_name}>
              {#if r.a_image}
                <img class="merge-flat-thumb merge-flat-thumb--round" src={r.a_image} alt="" />
              {:else}
                <div class="merge-flat-thumb merge-flat-thumb--round merge-flat-thumb--empty"></div>
              {/if}
              <span class="merge-flat-name">{r.a_name}</span>
            </a>
            <span class="merge-arrow">↔</span>
            <a class="merge-side" href="/artist/{r.b_id}" title={r.b_name}>
              {#if r.b_image}
                <img class="merge-flat-thumb merge-flat-thumb--round" src={r.b_image} alt="" />
              {:else}
                <div class="merge-flat-thumb merge-flat-thumb--round merge-flat-thumb--empty"></div>
              {/if}
              <span class="merge-flat-name">{r.b_name}</span>
            </a>
            <button class="merge-flat-unmerge" title="Remove relation" onclick={() => removeRelation(r.id)}>&times;</button>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{/if}

<style>
  /* volver a la izquierda, escanear a la derecha: lo reparte la fila */
  .page-header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 1rem;
  }
  .back-link {
    font-size: var(--fs-md);
    color: var(--text-muted);
    text-decoration: none;
  }
  .back-link:hover {
    color: var(--accent);
  }
  .scan-link {
    font-size: var(--fs-md);
    color: var(--accent);
    text-decoration: none;
  }
  .scan-link:hover {
    text-decoration: underline;
  }

  /* cabecera y contenido de la card apilados */
  .section-card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .merge-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }
  /* el título y su recuento en una fila con su hueco */
  .merge-title {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    column-gap: 0.5rem;
  }
  .merge-count {
    white-space: nowrap;
    font-size: var(--fs-md);
    font-weight: 400;
    text-transform: none;
    letter-spacing: 0;
    color: var(--text-muted);
  }
  .merge-search {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    font-size: var(--fs-md);
    padding: 0.35rem 0.7rem;
    outline: none;
    width: 180px;
    transition: border-color 0.05s;
  }
  .merge-search:focus {
    border-color: var(--accent);
  }
  .merge-search::placeholder {
    color: var(--text-muted);
  }

  .merge-groups {
    list-style: none;
    padding: 0;
    display: flex;
    flex-direction: column;
  }
  .merge-group + .merge-group {
    border-top: 1px solid var(--border);
  }
  .merge-group-header {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    width: 100%;
    padding: 0.45rem 0;
    background: transparent;
    border: none;
    color: var(--text);
    cursor: pointer;
    text-align: left;
  }
  .merge-group-header:hover { color: var(--accent); }
  .merge-chevron {
    color: var(--text-muted);
    font-size: var(--fs-sm);
    width: 0.9rem;
    flex-shrink: 0;
  }
  .merge-group-avatar {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    object-fit: cover;
    flex-shrink: 0;
  }
  .merge-group-avatar--empty { background: var(--border); }
  .merge-group-name {
    font-size: var(--fs-md);
    font-weight: 600;
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .merge-group-count {
    color: var(--text-muted);
    font-size: var(--fs-xs);
    padding: 0.1rem 0.5rem;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 999px;
    flex-shrink: 0;
  }

  /* la lista sangra sus filas bajo el nombre del grupo; el grupo abierto deja aire debajo */
  .merge-flat {
    list-style: none;
    padding: 0 0 0 2.25rem;
    display: flex;
    flex-direction: column;
  }
  .merge-group--open {
    padding-bottom: 0.4rem;
  }
  /* la lista de relaciones no cuelga de ningún grupo: sin sangrado */
  .merge-flat--flush { padding-left: 0; }
  .merge-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.2rem 0;
    font-size: var(--fs-md);
    min-width: 0;
  }
  .merge-type-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    border-radius: var(--radius);
    font-size: var(--fs-xs);
    font-weight: 700;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border);
    flex-shrink: 0;
  }
  .merge-type-pill--artist { color: var(--purple); border-color: color-mix(in srgb, var(--purple) 40%, transparent); }
  .merge-type-pill--relation { color: var(--info); border-color: color-mix(in srgb, var(--info) 40%, transparent); }
  .merge-type-pill--album  { color: var(--accent); border-color: var(--accent-a40); }
  .merge-type-pill--track  { color: var(--warning); border-color: color-mix(in srgb, var(--warning) 40%, transparent); }

  .merge-side {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    text-decoration: none;
    color: var(--text);
    min-width: 0;
    flex: 1 1 0;
    overflow: hidden;
  }
  .merge-side:hover { color: var(--accent); }

  .merge-flat-thumb {
    width: 20px;
    height: 20px;
    border-radius: var(--radius);
    object-fit: cover;
    flex-shrink: 0;
  }
  .merge-flat-thumb--round { border-radius: 50%; }
  .merge-flat-thumb--empty { background: var(--border); }

  .merge-flat-name {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }

  .merge-arrow {
    color: var(--text-muted);
    flex-shrink: 0;
  }

  .merge-flat-unmerge {
    background: none;
    border: none;
    color: var(--text-muted);
    font-size: var(--fs-base);
    cursor: pointer;
    padding: 0 0.3rem;
    line-height: 1;
    flex-shrink: 0;
    opacity: 0;
    transition: opacity 0.05s, color 0.05s;
  }
  .merge-row:hover .merge-flat-unmerge { opacity: 1; }
  .merge-flat-unmerge:hover { color: var(--danger); }

  .merge-flat-swap {
    background: none;
    border: none;
    color: var(--text-muted);
    font-size: var(--fs-md);
    cursor: pointer;
    padding: 0 0.3rem;
    line-height: 1;
    flex-shrink: 0;
    opacity: 0;
    transition: opacity 0.05s, color 0.05s;
  }
  .merge-row:hover .merge-flat-swap { opacity: 1; }
  .merge-flat-swap:hover:not(:disabled) { color: var(--accent); }
  .merge-flat-swap:disabled { opacity: 0.4; cursor: wait; }
</style>
