// qué scrobbles de un lote son escuchas que sis no tiene. puro: lo alimenta history-import.
// un scrobble marca el ARRANQUE, así que la prueba es cuándo empezó cada play, y cada play
// responde por UN scrobble: con una ventana de "algo parecido cerca" un tema en bucle
// contaba una vez, y uno que arranca en el segundo en que acaba el anterior no entraba
import { normalizeTitle, withoutRemasterSuffix } from '@sis/shared';
import { isSyntheticId } from '../ids.js';

export interface KnownPlay {
  ts: number;
  start: number;
  end: number;
  // duración reproducida medida: sólo entonces su ventana prueba que no sonaba otra cosa
  measured: boolean;
  // import antiguo sin medir: su marca puede ser el inicio o el fin
  ambiguous: boolean;
  // lo registró spotify: su marca es el fin
  marksEnd: boolean;
  title: string;
  trackId: string;
}

export interface ScrobbleEvent {
  ts: number;
  title: string;
  trackId: string;
  durationS: number | null;
}

// margen (s) entre el arranque del scrobble y el de su play (el export redondea al minuto)
const START_TOLERANCE_S = 90;
// cuánto puede retrasar una pausa el arranque que se deduce de la marca de fin
const PAUSE_ALLOWANCE_S = 300;
// dos plays de títulos distintos que arrancan a la vez son la misma escucha con otro nombre
const SAME_START_S = 15;
const SAME_INSTANT_S = 2;
const DOUBLE_SCROBBLE_S = 60;
// con otro scrobble antes de esto, el tema se saltó (mismo mínimo que MIN_PLAY_MS)
const SKIPPED_S = 30;
const COVERED_RATIO = 0.6;
const DEFAULT_DURATION_S = 180;
const MAX_PLAY_S = 30 * 60;
// sin nada más sonando en este múltiplo de su duración, tras el scrobble hubo silencio
const SILENCE_RATIO = 2;
// last.fm cuenta una escucha a partir de medio tema, o de 4 minutos
const HEARD_RATIO = 0.5;
const HEARD_CAP_S = 4 * 60;
// radio en el que otro play de spotify prueba que spotify estaba registrando
const SPOTIFY_ACTIVE_S = 60 * 60;

const CREDIT_SUFFIX = /[([]\s*(?:feat|ft|featuring|with|prod)\b[^)\]]*[)\]]/gi;

export const scrobbleTitle = (name: string) =>
  normalizeTitle(withoutRemasterSuffix(name.replace(CREDIT_SUFFIX, ' ').trimEnd())) || name.toLowerCase();

const lowerBound = (sorted: KnownPlay[], start: number) => {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].start < start) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

function startingWithin(sorted: KnownPlay[] | undefined, from: number, to: number): KnownPlay[] {
  return sorted ? sorted.slice(lowerBound(sorted, from), lowerBound(sorted, to + 1)) : [];
}

const hasWithin = (sorted: number[], at: number, radius: number) => {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < at - radius) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length && sorted[lo] <= at + radius;
};

/**
 * índices (sobre `scrobbles`) de los que no corresponden a ningún play conocido.
 * `observedUntil` (s) descarta además los fantasmas de last.fm: spotify le manda el tema
 * que arranca al parar la música. Medido sobre prod: tras un play entero lo siguiente
 * empieza a su hora el 90% de las veces, tras uno de éstos el 5%. Sin él no se juzgan: un
 * cliente que empuja el scrobble al momento aún no sabe qué sonará después
 */
export function findNewScrobbles(scrobbles: ScrobbleEvent[], plays: KnownPlay[], observedUntil: number | null = null): Set<number> {
  const order = scrobbles.map((_, i) => i).sort((a, b) => scrobbles[a].ts - scrobbles[b].ts);
  const byStart = [...plays].sort((a, b) => a.start - b.start);
  const songs = new Map<string, KnownPlay[]>();
  const index = (key: string, play: KnownPlay) => {
    const group = songs.get(key);
    if (group) group.push(play);
    else songs.set(key, [play]);
  };
  for (const play of byStart) {
    index(`title:${play.title}`, play);
    index(`id:${play.trackId}`, play);
  }

  // el scrobble por el que responde cada play
  const claimed = new Map<KnownPlay, ScrobbleEvent>();
  const duration = (s: ScrobbleEvent) => s.durationS ?? DEFAULT_DURATION_S;
  const sameSong = (s: ScrobbleEvent, from: number, to: number) => [
    ...startingWithin(songs.get(`title:${s.title}`), from, to),
    ...startingWithin(songs.get(`id:${s.trackId}`), from, to),
  ];
  // se queda con el play libre más cercano que `distance` admita (null = no puede ser él)
  const claim = (s: ScrobbleEvent, distance: (play: KnownPlay) => number | null): boolean => {
    const reach = duration(s) + 2 * PAUSE_ALLOWANCE_S;
    let best: { play: KnownPlay; d: number } | null = null;
    for (const play of sameSong(s, s.ts - reach, s.ts + reach)) {
      if (claimed.has(play)) continue;
      const d = distance(play);
      if (d !== null && (!best || d < best.d)) best = { play, d };
    }
    if (best) claimed.set(best.play, s);
    return best !== null;
  };

  // primero los que arrancan a la vez, y sólo después los desplazados por una pausa: al
  // revés, una repetición sin registrar se quedaba con el play de la siguiente
  const unpaired = order
    .filter(i => {
      const s = scrobbles[i], tolerance = Math.min(START_TOLERANCE_S, duration(s) / 2);
      return !claim(s, p => {
        const d = Math.min(Math.abs(p.start - s.ts), p.ambiguous ? Math.abs(p.ts - s.ts) : Infinity);
        return d <= tolerance ? d : null;
      });
    })
    .filter(i => {
      const s = scrobbles[i], late = duration(s) + PAUSE_ALLOWANCE_S;
      return !claim(s, p => {
        if (p.start >= s.ts && p.start <= s.ts + late) return p.start - s.ts;
        return p.ambiguous && p.ts >= s.ts - PAUSE_ALLOWANCE_S && p.ts <= s.ts + late ? Math.abs(p.ts - s.ts) : null;
      });
    });

  // una marca ambigua que ya responde por un scrobble anterior era el fin de esa escucha
  const isEndOfAnother = (p: KnownPlay) => {
    const owner = claimed.get(p);
    return owner !== undefined && Math.abs(owner.ts - p.ts) > SAME_START_S;
  };

  const spotifyEnds = plays.filter(p => p.marksEnd).map(p => p.ts).sort((a, b) => a - b);
  const isPhantom = (s: ScrobbleEvent, gap: number) => {
    const quietUntil = s.ts + SILENCE_RATIO * duration(s);
    if (observedUntil === null || quietUntil > observedUntil || s.ts + gap <= quietUntil) return false;
    if (startingWithin(byStart, s.ts + SAME_START_S + 1, quietUntil).length > 0) return false;
    // un archivo local no sale en el historial de spotify: sólo lo delata arrancar justo
    // donde acabó otro tema
    return hasWithin(spotifyEnds, s.ts, isSyntheticId(s.trackId) ? SAME_START_S : SPOTIFY_ACTIVE_S);
  };

  // antes de medio tema ya sonaba otra cosa: no llegó a ser una escucha. sólo con la
  // duración conocida, que la de por defecto descartaría los temas cortos, y sólo contra
  // arranques registrados: el de un play sin medir se deduce del tema entero, y si se cortó
  // cae antes de tiempo. el de uno que ya responde por un scrobble es el del scrobble
  const clocked = byStart.filter(p => p.measured || (!p.marksEnd && !p.ambiguous));
  const isCutShort = (s: ScrobbleEvent, gap: number) => {
    if (observedUntil === null || s.durationS === null) return false;
    const needed = Math.min(HEARD_RATIO * s.durationS, HEARD_CAP_S);
    return gap < needed || startingWithin(clocked, s.ts + SAME_START_S + 1, s.ts + needed - 1)
      .some(p => (claimed.get(p)?.ts ?? p.start) < s.ts + needed);
  };

  const position = new Map(order.map((i, at) => [i, at]));
  return new Set(unpaired.filter(i => {
    const s = scrobbles[i], at = position.get(i)!;
    const next = scrobbles[order[at + 1]], previous = scrobbles[order[at - 1]];
    const gap = next ? next.ts - s.ts : Infinity;
    if (gap < SKIPPED_S || isCutShort(s, gap) || isPhantom(s, gap)) return false;

    const double = Math.min(DOUBLE_SCROBBLE_S, duration(s) / 2);
    if (previous?.title === s.title && s.ts - previous.ts < double) return false;
    if (sameSong(s, s.ts - double, s.ts + double).length > 0) return false;

    const end = s.ts + Math.min(duration(s), gap);
    return !startingWithin(byStart, s.ts - MAX_PLAY_S, end).some(p =>
      Math.abs(p.start - s.ts) <= SAME_START_S
      || (p.ambiguous && Math.abs(p.ts - s.ts) <= SAME_INSTANT_S && !isEndOfAnother(p))
      || (p.measured && Math.min(end, p.end) - Math.max(s.ts, p.start) >= COVERED_RATIO * (end - s.ts)));
  }));
}
