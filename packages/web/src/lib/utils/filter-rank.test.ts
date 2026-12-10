import { describe, expect, it } from 'vitest';
import type { TopArtistItem } from '@sis/shared';
import { baselineRanks, filterRankChange } from './filter-rank';

const artist = (artistId: string, members?: string[]): TopArtistItem => ({
  artistId, playCount: 1, totalMs: 1, rankChange: null, previousRank: null, isNew: false, artist: null,
  group: members && { id: `artist-group:${members[0]}`, members: members.map(id => ({ id, name: id, imageUrl: null, playCount: 1, totalMs: 1 })) },
});

describe('filterRankChange', () => {
  const baseline = baselineRanks(['a', 'b', 'c', 'd', 'e'].map(id => artist(id)));

  it('mide la subida y la bajada de un artista suelto', () => {
    expect(filterRankChange(artist('d'), 2, baseline)).toEqual({ change: 2, outside: false });
    expect(filterRankChange(artist('a'), 3, baseline)).toEqual({ change: -2, outside: false });
    expect(filterRankChange(artist('c'), 3, baseline)).toEqual({ change: 0, outside: false });
  });

  it('compara un grupo con el mejor puesto de sus miembros, no con el de quien lo encabeza', () => {
    // lo encabeza e (#5 sin filtros), pero b ya iba #2
    expect(filterRankChange(artist('e', ['b', 'e']), 1, baseline)).toEqual({ change: 1, outside: false });
  });

  it('ignora los miembros que sin filtros no llegaban a la lista', () => {
    expect(filterRankChange(artist('x', ['x', 'd']), 1, baseline)).toEqual({ change: 3, outside: false });
  });

  it('marca lo que sin filtros quedaba fuera', () => {
    expect(filterRankChange(artist('x'), 4, baseline)).toEqual({ change: 0, outside: true });
    expect(filterRankChange(artist('x', ['x', 'y']), 4, baseline)).toEqual({ change: 0, outside: true });
  });
});
