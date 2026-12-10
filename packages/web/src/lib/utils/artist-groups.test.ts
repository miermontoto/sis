import { describe, it, expect } from 'vitest';
import { artistGroupsFromPairs, isArtistGroupKey, ARTIST_GROUP_PREFIX, artistAxisQuery, parseArtistAxis, hasArtistAxis, DEFAULT_ARTIST_AXIS } from '@sis/shared';

const key = (id: string) => `${ARTIST_GROUP_PREFIX}${id}`;

describe('artistGroupsFromPairs', () => {
  it('sigue las relaciones de una en otra: A–B y B–C son un solo grupo', () => {
    const { groupOf, members } = artistGroupsFromPairs([['strokes', 'julian'], ['julian', 'voidz'], ['strokes', 'albert']]);
    expect(new Set(groupOf.values())).toEqual(new Set([key('albert')]));
    expect(members.get(key('albert'))).toEqual(['albert', 'julian', 'strokes', 'voidz']);
  });

  it('la clave es el menor id de la componente, venga en el orden que venga', () => {
    const a = artistGroupsFromPairs([['z', 'y'], ['y', 'x']]);
    const b = artistGroupsFromPairs([['x', 'y'], ['z', 'y']]);
    expect(a.groupOf.get('z')).toBe(key('x'));
    expect(b.groupOf.get('z')).toBe(key('x'));
  });

  it('une dos componentes ya formadas a través de un par nuevo', () => {
    const { groupOf, members } = artistGroupsFromPairs([['b', 'c'], ['e', 'f'], ['c', 'e'], ['a', 'f']]);
    expect(new Set(groupOf.values()).size).toBe(1);
    expect(members.get(key('a'))).toEqual(['a', 'b', 'c', 'e', 'f']);
  });

  it('mantiene separadas las componentes sin relación entre ellas', () => {
    const { groupOf } = artistGroupsFromPairs([['a', 'b'], ['c', 'd']]);
    expect(groupOf.get('b')).toBe(key('a'));
    expect(groupOf.get('d')).toBe(key('c'));
  });

  it('un par dentro del mismo grupo de merge (ya resuelto) no forma grupo', () => {
    expect(artistGroupsFromPairs([['a', 'a']]).groupOf.size).toBe(0);
  });

  it('un oculto sigue contando para su grupo pero no sale entre los miembros', () => {
    const { groupOf, members } = artistGroupsFromPairs([['a', 'b'], ['b', 'c']], new Set(['a']));
    expect(groupOf.get('a')).toBe(key('a'));
    expect(members.get(key('a'))).toEqual(['b', 'c']);
  });

  it('un grupo con todos sus miembros ocultos se disuelve en artistas sueltos', () => {
    const { groupOf, members } = artistGroupsFromPairs([['a', 'b'], ['c', 'd']], new Set(['a', 'b']));
    expect(groupOf.has('a')).toBe(false);
    expect(members.has(key('a'))).toBe(false);
    expect(groupOf.get('d')).toBe(key('c'));
  });

  it('las claves se distinguen de un id de artista', () => {
    const { groupOf } = artistGroupsFromPairs([['a', 'b']]);
    expect(isArtistGroupKey(groupOf.get('a')!)).toBe(true);
    expect(isArtistGroupKey('a')).toBe(false);
  });
});

describe('artist axis query', () => {
  it('sólo viajan las opciones encendidas', () => {
    expect(artistAxisQuery(DEFAULT_ARTIST_AXIS)).toEqual({});
    expect(artistAxisQuery({ primaryOnly: true, groups: false })).toEqual({ primary: '1' });
    expect(artistAxisQuery({ primaryOnly: true, groups: true })).toEqual({ primary: '1', groups: '1' });
  });

  it('ida y vuelta por la query', () => {
    const axis = { primaryOnly: false, groups: true };
    const query = artistAxisQuery(axis);
    expect(parseArtistAxis(name => query[name])).toEqual(axis);
    expect(parseArtistAxis(() => undefined)).toEqual(DEFAULT_ARTIST_AXIS);
    expect(hasArtistAxis(axis)).toBe(true);
    expect(hasArtistAxis(DEFAULT_ARTIST_AXIS)).toBe(false);
  });
});
