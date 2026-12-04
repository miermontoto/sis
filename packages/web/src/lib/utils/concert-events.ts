// Eventos del registro de conciertos: un bolo con sus teloneros o un festival.
// Cada acto es un concierto propio (setlist, ficha, "visto en directo"); el
// registro los enseña agrupados y cuenta un evento como un concierto.
import type { Concert, ConcertFestival } from '@sis/shared';

export interface ConcertShowEvent {
  kind: 'show';
  key: string;
  date: string;
  headliner: Concert;
  // por orden de alta, como el cartel del servidor
  supports: Concert[];
}

export interface ConcertFestivalEvent {
  kind: 'festival';
  key: string;
  // primer día del festival: el que lo coloca en su año
  date: string;
  festival: ConcertFestival;
  // por día y orden de alta
  acts: Concert[];
}

export type ConcertEvent = ConcertShowEvent | ConcertFestivalEvent;

const byDateThenId = (a: Concert, b: Concert) => a.date.localeCompare(b.date) || a.id - b.id;

/** Agrupa el registro en eventos, del más reciente al más antiguo. Un telonero
 *  cuya cabeza de cartel no está en la lista (filtrada, o en un festival por un
 *  dato inconsistente) sale como bolo propio: nunca se pierde una fila. Los
 *  campos de evento se leen con `??` porque una respuesta cacheada por la versión
 *  anterior no los trae. */
export function groupConcertEvents(concerts: Concert[]): ConcertEvent[] {
  const shows = new Map<number, ConcertShowEvent>();
  const festivals = new Map<number, ConcertFestivalEvent>();
  const isSupport = (c: Concert) => !c.festival && c.headlinerId != null;

  for (const c of concerts) {
    if (c.festival || isSupport(c)) continue;
    shows.set(c.id, { kind: 'show', key: `c${c.id}`, date: c.date, headliner: c, supports: [] });
  }
  for (const c of concerts) {
    const festival = c.festival ?? null;
    if (festival) {
      const ev = festivals.get(festival.id);
      if (ev) ev.acts.push(c);
      else festivals.set(festival.id, { kind: 'festival', key: `f${festival.id}`, date: c.date, festival, acts: [c] });
    } else if (isSupport(c)) {
      const show = shows.get(c.headlinerId!);
      if (show) show.supports.push(c);
      else shows.set(c.id, { kind: 'show', key: `c${c.id}`, date: c.date, headliner: c, supports: [] });
    }
  }

  for (const show of shows.values()) show.supports.sort((a, b) => a.id - b.id);
  for (const ev of festivals.values()) {
    ev.acts.sort(byDateThenId);
    ev.date = ev.acts[0].date;
  }
  // sort estable: a igual fecha conserva el orden del servidor (id descendente)
  return [...shows.values(), ...festivals.values()].sort((a, b) => b.date.localeCompare(a.date));
}

/** Los actos de un evento, en el orden en que se pintan. */
export function eventActs(ev: ConcertEvent): Concert[] {
  return ev.kind === 'festival' ? ev.acts : [ev.headliner, ...ev.supports];
}

/** Día de calendario (YYYY-MM-DD) desplazado `days`, para recorrer los días de un
 *  festival. En UTC: es aritmética de calendario, no de instantes. */
export function shiftIsoDay(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
