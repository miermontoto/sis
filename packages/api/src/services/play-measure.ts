// cuánto sonó cada tema según los polls de currently-playing, hasta que lo reclame su fila:
// la de recently-played (marca el fin) o, si spotify la omite, su scrobble (marca el arranque)
import { CURRENTLY_PLAYING_MAX_MS, FULL_PLAY_TOLERANCE_MS, LASTFM_POLL_INTERVAL_MS, LASTFM_SYNC_GRACE_MS, MIN_PLAY_MS, REPLAY_TOLERANCE_MS } from '../constants.js';

/** Última lectura de un tema: una muestra del progreso y cuándo se tomó, no un acumulador */
export interface PlaySample {
  durationMs: number;
  lastProgressMs: number;
  lastSeenAt: number;
  isPlaying: boolean;
}

export interface CompletedPlay extends PlaySample {
  trackId: string;
  progressMs: number;
  endedAt: number;
  replayCandidate: boolean;
}

// un scrobble tarda la gracia y hasta un tick en pedir su medición
const COMPLETED_PLAY_TTL_MS = LASTFM_SYNC_GRACE_MS + 2 * LASTFM_POLL_INTERVAL_MS;
// un cambio de tema se detecta como mucho un poll después del final real
const DETECTION_LAG_MS = CURRENTLY_PLAYING_MAX_MS + REPLAY_TOLERANCE_MS;

const completedPlays = new Map<number, CompletedPlay[]>();

export const getCompletedPlays = (userId: number): CompletedPlay[] => completedPlays.get(userId) ?? [];
export const clearCompletedPlays = (userId: number) => completedPlays.delete(userId);

export function addCompletedPlay(userId: number, play: CompletedPlay): void {
  const cutoff = Date.now() - COMPLETED_PLAY_TTL_MS;
  completedPlays.set(userId, [...getCompletedPlays(userId).filter(p => p.endedAt >= cutoff), play]);
}

/** Progreso en `at`: la muestra más lo transcurrido, capado al tema. En pausa el reloj no corre */
export function progressAt(sample: PlaySample, at: number): number {
  const progress = sample.lastProgressMs + (sample.isPlaying ? Math.max(0, at - sample.lastSeenAt) : 0);
  return sample.durationMs > 0 ? Math.min(progress, sample.durationMs) : progress;
}

// un final a menos del crossfade de lo máximo posible sonó hasta ahí
const upTo = (progress: number, max: number) => progress < max - FULL_PLAY_TOLERANCE_MS ? progress : max;

// saca de la lista la medición del tema más cercana según `distance` (null = no es ésa)
function claim(userId: number, trackId: string, distance: (play: CompletedPlay) => number | null): CompletedPlay | null {
  const list = getCompletedPlays(userId);
  const best = list.reduce<{ play: CompletedPlay; d: number } | null>((found, play) => {
    const d = play.trackId === trackId ? distance(play) : null;
    return d !== null && (!found || d <= found.d) ? { play, d } : found;
  }, null);
  if (!best) return null;
  completedPlays.set(userId, list.filter(p => p !== best.play));
  return best.play;
}

/** Lo que sonó el play que acabó en `playedAt`, o null si nadie lo midió. `active` es el tema
 *  que el poller cree sonando: la fila puede llegar antes de que un poll vea el cambio */
export function claimByEnd(userId: number, trackId: string, playedAt: string, active?: PlaySample & { id: string }): number | null {
  const end = Date.parse(playedAt);
  // Un play tardío no debe llevarse la medición de la siguiente vuelta. Un skip se
  // detecta hasta un poll después del final real; en sentido contrario sólo hay deriva.
  const play = claim(userId, trackId, p => {
    const delta = p.endedAt - end;
    return delta >= -REPLAY_TOLERANCE_MS && delta <= DETECTION_LAG_MS ? Math.abs(delta) : null;
  });
  // lo medido corre hasta el poll que vio el cambio: un skip se llevaba hasta un minuto de más
  if (play) return upTo(progressAt(play, end), play.progressMs);
  // sólo con la lectura anterior al final: una posterior ya es otra escucha del mismo tema
  if (active?.id !== trackId || !active.isPlaying || end < active.lastSeenAt || end - active.lastSeenAt > DETECTION_LAG_MS) return null;
  return upTo(progressAt(active, end), progressAt(active, Infinity));
}

/** Lo que sonó el play que arrancó en `startedAt`: spotify no lo publicó y entra por su scrobble */
export function claimByStart(userId: number, trackId: string, startedAt: string): number | null {
  const start = Date.parse(startedAt);
  return claim(userId, trackId, p => {
    const d = Math.abs(p.endedAt - p.progressMs - start);
    return d < MIN_PLAY_MS ? d : null;
  })?.progressMs ?? null;
}
