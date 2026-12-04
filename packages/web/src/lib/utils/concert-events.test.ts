import { describe, it, expect } from 'vitest';
import { eventLineup, eventKeyOf } from '@sis/shared';
import type { Concert } from '@sis/shared';
import { groupConcertEvents, eventActs, shiftIsoDay, choiceOf, eventFromChoice, headlinerCandidates } from './concert-events';

// los bolos reales del registro de Juan (2026-12-04): Cerrone abrió para
// Jamiroquai; Prince 85 y Playboi Carti, para The Weeknd; twenty one pilots y
// Balu Brigada tocaron en el Main Square, que también tuvo un sábado
function concert(id: number, date: string, artistName: string, links: { headlinerId?: number; festival?: { id: number; name: string } } = {}): Concert {
  return {
    id, artistId: `a${id}`, artistName, artistImageUrl: null, date,
    venue: null, city: null, country: null, tour: null, notes: null,
    setlistfmId: null, setlistfmUrl: null, songs: [], songsMatched: 0, songsTotal: 0,
    headlinerId: links.headlinerId ?? null, festival: links.festival ?? null, lineup: [],
  };
}

const MAIN_SQUARE = { id: 1, name: 'Main Square Festival 2026' };

// orden del servidor: fecha descendente y, a igual fecha, id descendente
const REGISTRY = [
  concert(16, '2026-08-29', 'Playboi Carti', { headlinerId: 1 }),
  concert(15, '2026-08-29', 'Prince 85', { headlinerId: 1 }),
  concert(1, '2026-08-29', 'The Weeknd'),
  concert(7, '2026-07-05', 'Balu Brigada', { festival: MAIN_SQUARE }),
  concert(3, '2026-07-05', 'twenty one pilots', { festival: MAIN_SQUARE }),
  concert(17, '2026-07-04', 'The Warning', { festival: MAIN_SQUARE }),
  concert(14, '2025-11-06', 'Cerrone', { headlinerId: 5 }),
  concert(5, '2025-11-06', 'Jamiroquai'),
  concert(12, '2025-07-30', 'Kendrick Lamar'),
];

describe('groupConcertEvents', () => {
  const events = groupConcertEvents(REGISTRY);

  it('un evento por bolo con teloneros o festival, del más reciente al más antiguo', () => {
    expect(events.map(e => e.key)).toEqual(['c1', 'f1', 'c5', 'c12']);
  });

  it('los teloneros cuelgan de su cabeza aunque lleguen antes en la lista', () => {
    const weeknd = events[0];
    expect(weeknd.kind).toBe('show');
    expect(eventActs(weeknd).map(c => c.artistName)).toEqual(['The Weeknd', 'Prince 85', 'Playboi Carti']);
  });

  it('un festival se fecha por su primer día y lista sus actos por día', () => {
    const festival = events[1];
    expect(festival.date).toBe('2026-07-04');
    expect(eventActs(festival).map(c => c.artistName)).toEqual(['The Warning', 'twenty one pilots', 'Balu Brigada']);
  });

  it('un telonero cuya cabeza no está en la lista sale como bolo propio', () => {
    const filtered = groupConcertEvents(REGISTRY.filter(c => c.id !== 5));
    expect(filtered.map(e => e.key)).toContain('c14');
  });

  it('una respuesta cacheada sin campos de evento sale como bolos sueltos', () => {
    const legacy = REGISTRY.map(({ headlinerId: _h, festival: _f, lineup: _l, ...rest }) => rest as Concert);
    expect(groupConcertEvents(legacy)).toHaveLength(REGISTRY.length);
  });
});

describe('eventLineup', () => {
  const links = REGISTRY.map(c => ({ id: c.id, date: c.date, headlinerId: c.headlinerId, festivalId: c.festival?.id ?? null }));

  it('teloneros por orden de alta y luego la cabeza de cartel, desde cualquier acto', () => {
    const fromHeadliner = eventLineup(links, 1).map(a => `${a.id}:${a.role}`);
    expect(fromHeadliner).toEqual(['15:support', '16:support', '1:headliner']);
    expect(eventLineup(links, 16).map(a => a.id)).toEqual([15, 16, 1]);
  });

  it('en un festival, todos al mismo nivel y por día', () => {
    expect(eventLineup(links, 7).map(a => `${a.id}:${a.role}`)).toEqual(['17:festival', '3:festival', '7:festival']);
  });

  it('un bolo suelto no tiene cartel', () => {
    expect(eventLineup(links, 12)).toEqual([]);
  });

  it('la clave de evento es la misma desde cualquier acto', () => {
    expect(new Set([1, 15, 16].map(id => eventKeyOf(links.find(l => l.id === id)!)))).toEqual(new Set(['c1']));
    expect(eventKeyOf(links.find(l => l.id === 3)!)).toBe('f1');
  });
});

describe('shiftIsoDay', () => {
  it('cruza meses, años y el 29 de febrero', () => {
    expect(shiftIsoDay('2026-07-05', -1)).toBe('2026-07-04');
    expect(shiftIsoDay('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftIsoDay('2028-02-28', 1)).toBe('2028-02-29');
  });
});

describe('campo Event', () => {
  const byId = (id: number) => REGISTRY.find(c => c.id === id)!;

  it('describe el evento en el que ya va cada acto', () => {
    expect(choiceOf(byId(15))).toMatchObject({ kind: 'support', headlinerId: 1 });
    expect(choiceOf(byId(3))).toMatchObject({ kind: 'festival', festivalId: 1 });
    expect(choiceOf(byId(12))).toMatchObject({ kind: 'show' });
    expect(choiceOf(null)).toMatchObject({ kind: 'show' });
  });

  it('una elección a medias no es un evento', () => {
    const base = { headlinerId: null, festivalId: null, festivalName: '' };
    expect(eventFromChoice({ ...base, kind: 'support' })).toBeNull();
    expect(eventFromChoice({ ...base, kind: 'festival' })).toBeNull();
    expect(eventFromChoice({ ...base, kind: 'festival', festivalId: 'new', festivalName: '  ' })).toBeNull();
    expect(eventFromChoice({ ...base, kind: 'festival', festivalId: 'new', festivalName: ' Mad Cool ' })).toEqual({ kind: 'festival', name: 'Mad Cool' });
    expect(eventFromChoice({ ...base, kind: 'festival', festivalId: 1 })).toEqual({ kind: 'festival', festivalId: 1 });
    expect(eventFromChoice({ ...base, kind: 'support', headlinerId: 5 })).toEqual({ kind: 'support', headlinerId: 5 });
  });

  it('se abre para cabezas de cartel del mismo día, nunca dentro de un festival', () => {
    expect(headlinerCandidates(REGISTRY, '2026-08-29', null).map(c => c.id)).toEqual([1]);
    expect(headlinerCandidates(REGISTRY, '2026-07-05', null)).toEqual([]);
    expect(headlinerCandidates(REGISTRY, null, null).map(c => c.id)).toEqual([1, 5, 12]);
  });

  it('una cabeza de cartel puede pasar a abrir para uno de sus teloneros', () => {
    expect(headlinerCandidates(REGISTRY, '2025-11-06', 5).map(c => c.id)).toEqual([14]);
  });
});
