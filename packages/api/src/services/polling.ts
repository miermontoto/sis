import { eq, sql } from 'drizzle-orm';
import { runJob, type JobContext, type JobOptions } from '@platform/observability';
import { getDb } from '../db/connection.js';
import { pollingState } from '../db/schema.js';
import { spotifyFetch, SpotifyUnavailableError } from './spotify-client.js';
import { insertPlay, insertLocalPlay, upsertTrack, creditGuests, enrichArtistMetadata, enrichAlbumMetadata, fixVideoCovers, recoverSingleCovers, enrichLocalAlbumCovers, enrichImportTrackDurations, resolveLocalFileIds, resolveDuplicateTrackId, resolveImportArtists, resolveImportAlbums, fixTrackAlbumAssignments, fixTrackArtistAssociations, deduplicateTracks, deduplicateAlbums, deduplicateAlbumShells, deduplicateEmptyAlbumShells, deduplicateLocalAlbums, deduplicateSyntheticTracks, pruneOrphanSearchIndex, cleanOrphanImports, cleanDuplicatePlays, cleanBasicExtendedDuplicates, cleanCrossTrackDuplicates, cleanStartEndTwins, cleanStaleShortDurations, mergeImportTracks, cleanNonMusicImports, harvestTrackIsrcs, enrichImportTrackIdentity, mergeTracksByIdentity, mergeDuplicateTracksByIsrc } from './ingestion.js';
import { getStoredTokens } from './token-manager.js';
import { getAllActiveUsersWithTokens, getAllUsers, getUserById } from './user-manager.js';
import { checkPeriodClosings, checkDailyEvents } from './notification-events.js';
import {
  CURRENTLY_PLAYING_INTERVAL_MS,
  CURRENTLY_PLAYING_MIN_MS,
  CURRENTLY_PLAYING_MAX_MS,
  CURRENTLY_PLAYING_BUFFER_MS,
  CURRENTLY_PLAYING_PAUSED_MS,
  CURRENTLY_PLAYING_IDLE_MS,
  CURRENTLY_PLAYING_TRIGGER_MS,
  HISTORY_FLUSH_DELAYS_MS,
  HISTORY_FLUSH_GRACE_MS,
  REPLAY_TOLERANCE_MS,
  RECENTLY_PLAYED_INTERVAL_MS,
  RECENTLY_PLAYED_LIMIT,
  METADATA_REFRESH_INTERVAL_MS,
  RESOLVE_INTERVAL_MS,
  ARTIST_FIX_INTERVAL_MS,
  RECORDS_CACHE_INTERVAL_MS,
  REPORT_WARM_INTERVAL_MS,
  PLAYLIST_SYNC_INTERVAL_MS,
  LIKED_SYNC_INTERVAL_MS,
  AUTO_REGENERATE_CHECK_INTERVAL_MS,
  SESSION_GAP_MS,
  MIN_PLAY_MS,
} from '../constants.js';
import { syncAllUsersPlaylists } from './playlist-sync.js';
import { syncAllUsersLikedTracks } from './liked-sync.js';
import { runDueRegenerations } from './playlist-auto-regenerate.js';
import { bakeRecordsForAllUsers, invalidateRecordsCacheForUser } from './records-cache.js';
import { warmAllLatestReports } from './report-cache.js';
import { foldSinglesForAllUsers } from './single-fold.js';
import { sweepUpcoming } from './upcoming-albums.js';
import { resetDeferredState } from './deferred-startup.js';
import { isLastfmConfigured } from './lastfm-client.js';
import { syncAllLastfmAccounts } from './lastfm-sync.js';
import { enrichLastfmDurations, enrichLastfmGenres } from './lastfm-enrich.js';
import { LASTFM_POLL_INTERVAL_MS, SINGLE_FOLD_INTERVAL_MS, UPCOMING_SWEEP_INTERVAL_MS } from '../constants.js';
import type {
  SpotifyCurrentlyPlayingResponse,
  SpotifyRecentlyPlayedResponse,
} from '../types/spotify.js';
import { createLogger } from './logger.js';

// polling es el orquestador: dispara jobs de otros módulos y reporta por ellos, así
// que necesita el scope de cada uno. `log` a secas es el suyo propio; los ciclos por
// usuario usan log.child(userId) para escribir `[poll:12]`.
const log = createLogger('poll');
// fallo de una tarea dentro de un trabajo de fondo: se loguea como siempre y además cuenta como
// fallo del trabajo (su span en error, job.outcome=error en la métrica job.duration)
const failInto = (job: JobContext, logger: ReturnType<typeof createLogger>, msg: string) => (err: unknown) => {
  job.fail(err);
  logger.error(msg, err);
};
// polls de spotify: el proveedor va a la métrica, el usuario solo al span
const spotifyJob = (userId: number): JobOptions => ({ labels: { provider: 'spotify' }, attrs: { 'user.id': userId } });
const logMetadata = createLogger('metadata');
const logResolve = createLogger('resolve');
const logLastfm = createLogger('lastfm');
const logLastfmMeta = createLogger('lastfm-meta');
const logRecordsCache = createLogger('records-cache');
const logReportCache = createLogger('report-cache');
const logPlaylistSync = createLogger('playlist-sync');
const logLikedSync = createLogger('liked-sync');
const logAutoRegen = createLogger('auto-regen');
const logSingleFold = createLogger('single-fold');
const logUpcoming = createLogger('upcoming');

// timers por usuario
interface UserTimers {
  currentlyPlaying: ReturnType<typeof setTimeout> | null;
  recentlyPlayed: ReturnType<typeof setInterval>;
}

const userTimers = new Map<number, UserTimers>();

// estado del track activo por usuario (todos los tracks, no solo locales)
interface ActiveTrackState {
  id: string;
  firstSeenAt: number;
  // inicio inferido del progreso; se pierde si el reloj deja de cuadrar (pausa, seek)
  continuousStart: number | null;
  durationMs: number;
  lastProgressMs: number;
  // instante (epoch ms) de la lectura que fijó lastProgressMs y si en ella el track
  // sonaba: lastProgressMs es una MUESTRA, no un acumulador. sin extrapolar hasta el
  // final, un track cubierto por un solo poll se registraba con el progreso que tenía
  // al detectarlo (a menudo <30s) aunque se hubiese escuchado entero
  lastSeenAt: number;
  isPlaying: boolean;
  isLocal: boolean;
}
const userActiveTrack = new Map<number, ActiveTrackState>();

// buffer de reproducciones completadas detectadas por currently-playing,
// pendientes de ser correlacionadas con recently-played
interface CompletedPlay {
  trackId: string;
  progressMs: number;
  endedAt: number;
  replayCandidate: boolean;
}
const completedPlays = new Map<number, CompletedPlay[]>();
const COMPLETED_PLAY_TTL_MS = 10 * 60_000;

function finishActiveTrack(userId: number, state: ActiveTrackState, nextProgressMs: number | null) {
  // última muestra + tiempo transcurrido, capado a la duración del track. si en la
  // última lectura estaba pausado no se extrapola (el reloj no avanzaba)
  const now = Date.now();
  const elapsed = state.isPlaying ? Math.max(0, now - state.lastSeenAt) : 0;
  const estimated = state.lastProgressMs + elapsed;
  const progressMs = state.durationMs > 0 ? Math.min(estimated, state.durationMs) : estimated;
  if (state.isLocal) {
    if (progressMs >= MIN_PLAY_MS) {
      insertLocalPlay(state.id, new Date(state.firstSeenAt).toISOString(), userId, progressMs);
      log.child(userId).info(`registrada reproducción local: ${state.id}`);
    }
    return;
  }

  // Para suplir un replay ausente no basta con extrapolar: vimos avanzar el reloj
  // desde el principio y el cambio llegó justo al final previsto. Un 204 no
  // prueba un reinicio: el dispositivo puede volver y terminar la misma escucha.
  const expectedEnd = state.lastSeenAt + state.durationMs - state.lastProgressMs;
  const margin = CURRENTLY_PLAYING_BUFFER_MS + REPLAY_TOLERANCE_MS;
  const naturalEnd = state.continuousStart !== null
    && state.lastSeenAt - state.firstSeenAt >= MIN_PLAY_MS
    && state.durationMs >= MIN_PLAY_MS
    && now >= expectedEnd && now - expectedEnd <= margin
    && nextProgressMs !== null && nextProgressMs <= margin;

  if (!completedPlays.has(userId)) completedPlays.set(userId, []);
  const list = completedPlays.get(userId)!;
  list.push({ trackId: state.id, progressMs, endedAt: naturalEnd ? expectedEnd : now, replayCandidate: naturalEnd });
  // expirar entradas antiguas
  const cutoff = now - COMPLETED_PLAY_TTL_MS;
  const firstValid = list.findIndex(p => p.endedAt >= cutoff);
  if (firstValid > 0) list.splice(0, firstValid);
  scheduleHistoryFlush(userId);
}

// volcado anticipado a historial: al detectar que un track terminó no se espera
// al tick de RECENTLY_PLAYED_INTERVAL_MS (5 min) para insertarlo. recently-played
// tarda unos segundos en reflejar el play, así que se reintenta en escalera
// mientras queden completados sin correlacionar. rearmar reinicia la escalera,
// así que una ráfaga de skips se agrupa en un solo volcado.
const historyFlushTimers = new Map<number, ReturnType<typeof setTimeout>>();

function scheduleHistoryFlush(userId: number, step = 0) {
  if (step >= HISTORY_FLUSH_DELAYS_MS.length) return;
  const pending = historyFlushTimers.get(userId);
  if (pending) clearTimeout(pending);
  historyFlushTimers.set(userId, setTimeout(() => void runJob('poll spotify-history', async (job) => {
    historyFlushTimers.delete(userId);
    const before = completedPlays.get(userId)?.length ?? 0;
    await pollRecentlyPlayed(userId, job);
    if (historyFlushTimers.has(userId)) return; // otro final ya rearmó la escalera
    const remaining = completedPlays.get(userId);
    // aunque haya llegado otro play del lote, darle al final observado todos los reintentos
    if (remaining?.length && (remaining.length === before || remaining.some(p => p.replayCandidate))) {
      scheduleHistoryFlush(userId, step + 1);
    }
  }, spotifyJob(userId)), HISTORY_FLUSH_DELAYS_MS[step]));
}

function getCompletedPlayDuration(userId: number, trackId: string, playedAt: string): number | null {
  const list = completedPlays.get(userId);
  if (!list) return null;
  // Un play tardío no debe llevarse la medición de la siguiente vuelta. Un skip se
  // detecta hasta un poll después del final real; en sentido contrario sólo hay deriva.
  const end = Date.parse(playedAt);
  let closest = -1;
  let distance = CURRENTLY_PLAYING_MAX_MS + REPLAY_TOLERANCE_MS;
  list.forEach((play, i) => {
    const delta = play.endedAt - end;
    if (play.trackId === trackId && delta >= -REPLAY_TOLERANCE_MS && Math.abs(delta) <= distance) {
      closest = i;
      distance = Math.abs(delta);
    }
  });
  return closest < 0 ? null : list.splice(closest, 1)[0].progressMs;
}

// Spotify a veces omite la segunda vuelta tras pulsar «anterior». Sólo la
// reconstruimos si el historial confirma el primer final justo antes del reinicio.
function recoverReplays(userId: number) {
  const list = completedPlays.get(userId);
  if (!list?.length) return;
  const now = Date.now();
  for (const play of list) {
    const age = now - play.endedAt;
    if (!play.replayCandidate || age < HISTORY_FLUSH_GRACE_MS) continue;
    play.replayCandidate = false;
    if (age > COMPLETED_PLAY_TTL_MS) continue;
    const playedAt = new Date(play.endedAt).toISOString();
    const previous = getDb().get(sql`
      SELECT track_id, played_at, source FROM listening_history
      WHERE user_id = ${userId} AND played_at <= ${playedAt}
      ORDER BY played_at DESC LIMIT 1
    `) as { track_id: string; played_at: string; source: string | null } | undefined;
    if (previous?.source !== 'spotify' || previous.track_id !== play.trackId) continue;
    const gap = play.endedAt - play.progressMs - Date.parse(previous.played_at);
    if (gap < -REPLAY_TOLERANCE_MS || gap >= MIN_PLAY_MS) continue;
    if (insertLocalPlay(play.trackId, playedAt, userId, play.progressMs)) {
      log.child(userId).info(`recuperada repetición ausente de recently-played: ${play.trackId}`);
    }
  }
}

// timers compartidos (catálogo global)
let metadataRefreshTimer: ReturnType<typeof setInterval> | null = null;
let resolveImportsTimer: ReturnType<typeof setInterval> | null = null;
let artistFixTimer: ReturnType<typeof setInterval> | null = null;
let recordsCacheTimer: ReturnType<typeof setInterval> | null = null;
let reportWarmTimer: ReturnType<typeof setInterval> | null = null;
let playlistSyncTimer: ReturnType<typeof setInterval> | null = null;
let likedSyncTimer: ReturnType<typeof setInterval> | null = null;
let autoRegenerateTimer: ReturnType<typeof setInterval> | null = null;
let singleFoldTimer: ReturnType<typeof setInterval> | null = null;
let upcomingTimer: ReturnType<typeof setInterval> | null = null;
let lastfmSyncTimer: ReturnType<typeof setInterval> | null = null;
let tokenlessEnrichTimer: ReturnType<typeof setInterval> | null = null;

// sync de scrobbles last.fm: loop global independiente del polling de spotify —
// las cuentas last.fm no requieren tokens de spotify (usuarios solo-last.fm)
function startLastfmPolling() {
  if (lastfmSyncTimer || !isLastfmConfigured()) return;
  const tick = () =>
    runJob('poll lastfm', (job) => syncAllLastfmAccounts().catch(failInto(job, logLastfm, 'error en sync:')), { labels: { provider: 'lastfm' } });
  lastfmSyncTimer = setInterval(tick, LASTFM_POLL_INTERVAL_MS);
  tick();
  log.info(`last.fm sync cada ${LASTFM_POLL_INTERVAL_MS / 1000}s`);
}

// enrichment que NO depende de un token de spotify: duraciones (last.fm →
// musicbrainz de fallback), portadas (musicbrainz) y géneros (last.fm). corre
// haya o no usuarios spotify, porque los tracks/artistas import: (scrobbles) se
// enriquecen desde estas fuentes. arranca una vez y se repite cada 24h.
function startTokenlessEnrichment() {
  if (tokenlessEnrichTimer) return;
  const run = async (job: JobContext) => {
    // duraciones secuenciadas: last.fm (rápido) primero rellena lo que puede, el
    // resto lo intenta musicbrainz. ambas leen la misma cola (tracksPendingDuration),
    // así que en paralelo competirían por los mismos tracks.
    try {
      if (isLastfmConfigured()) await enrichLastfmDurations();
      await enrichImportTrackDurations();
    } catch (err) {
      failInto(job, logMetadata, 'error duraciones:')(err);
    }
    // identidad musicbrainz (mbid/isrc de sintéticos) tras las duraciones (mismo
    // throttle de MB, secuencial para no solaparlo) y convergencia inmediata de
    // los sintéticos que ganaron un id compartido con una entidad real
    try {
      await enrichImportTrackIdentity();
      mergeTracksByIdentity();
      mergeDuplicateTracksByIsrc();
      await pruneOrphanSearchIndex();
    } catch (err) {
      failInto(job, logMetadata, 'error identidad:')(err);
    }
    // dedup de plays también en el ciclo diario (además del boot): los scrobbles
    // push (/1/submit-listens) y los de last.fm pueden duplicar un play que el
    // polling registró con timestamp de fin. ese gemelo inicio/fin, a una duración
    // de distancia, sólo lo alcanza cleanStartEndTwins (ver dedup.ts)
    try {
      await cleanDuplicatePlays();
      await cleanBasicExtendedDuplicates();
      cleanStartEndTwins();
      await cleanCrossTrackDuplicates();
    } catch (err) {
      failInto(job, logMetadata, 'error dedup de plays:')(err);
    }
    // portadas (musicbrainz) y géneros (last.fm) son independientes entre sí: en paralelo, dentro del trabajo
    await Promise.all([
      enrichLocalAlbumCovers().catch(failInto(job, logMetadata, 'error portadas:')),
      isLastfmConfigured() && enrichLastfmGenres().catch(failInto(job, logLastfmMeta, 'error géneros:')),
    ]);
  };
  // cada pasada es una traza propia: aquí viven las queries pesadas (dedup, merges)
  const traced = () => runJob('enrich tokenless', run);
  traced();
  tokenlessEnrichTimer = setInterval(traced, METADATA_REFRESH_INTERVAL_MS);
  log.info('enrichment sin-token activo (musicbrainz + last.fm)');
}

function getPollingStateForUser(userId: number) {
  const db = getDb();
  return db.select().from(pollingState).where(eq(pollingState.userId, userId)).get();
}

function updatePollingStateForUser(userId: number, data: Partial<typeof pollingState.$inferInsert>) {
  const db = getDb();
  const existing = getPollingStateForUser(userId);
  if (existing) {
    db.update(pollingState).set(data).where(eq(pollingState.userId, userId)).run();
  } else {
    db.insert(pollingState).values({ userId, ...data }).run();
  }
}

function computeNextPollDelay(data: SpotifyCurrentlyPlayingResponse | null): number {
  if (!data || !data.item) return CURRENTLY_PLAYING_IDLE_MS;
  if (!data.is_playing) return CURRENTLY_PLAYING_PAUSED_MS;

  const remaining = data.item.duration_ms - (data.progress_ms ?? 0);
  return Math.max(CURRENTLY_PLAYING_MIN_MS, Math.min(remaining + CURRENTLY_PLAYING_BUFFER_MS, CURRENTLY_PLAYING_MAX_MS));
}

async function pollCurrentlyPlaying(userId: number, job?: JobContext): Promise<number> {
  try {
    // strict: un 5xx devolvía null como un 204 y caía en la rama idle, así que una caída
    // de spotify cerraba el play en curso, vaciaba la tarjeta y, pasado SESSION_GAP_MS, la sesión
    const data = await spotifyFetch<SpotifyCurrentlyPlayingResponse>('/me/player/currently-playing', { userId, strict: true });

    if (!data || !data.item || data.currently_playing_type !== 'track') {
      const lastActive = userActiveTrack.get(userId);
      if (lastActive) {
        finishActiveTrack(userId, lastActive, null);
        userActiveTrack.delete(userId);
      }
      const state = getPollingStateForUser(userId);
      const db = getDb();
      const lastPlayAt = state?.lastCurrentlyPlayingAt ? new Date(state.lastCurrentlyPlayingAt).getTime() : 0;
      const idleMs = lastPlayAt ? Date.now() - lastPlayAt : Infinity;

      if (idleMs >= SESSION_GAP_MS) {
        updatePollingStateForUser(userId, {
          lastCurrentlyPlayingTrackId: null,
          lastCurrentlyPlayingAlbumId: null,
          lastCurrentlyPlayingAt: null,
        });
        db.run(sql`UPDATE polling_state SET is_playing = 0, session_started_at = NULL, progress_ms = NULL WHERE user_id = ${userId}`);
      } else {
        updatePollingStateForUser(userId, {
          lastCurrentlyPlayingTrackId: null,
          lastCurrentlyPlayingAlbumId: null,
        });
        db.run(sql`UPDATE polling_state SET is_playing = 0, progress_ms = NULL WHERE user_id = ${userId}`);
      }
      return CURRENTLY_PLAYING_IDLE_MS;
    }

    // resolver IDs sintéticos para archivos locales antes de comparar
    resolveLocalFileIds(data.item);
    // y redirigir al gemelo exacto ya conocido (mismo isrc + duración) ANTES de comparar,
    // no dentro de upsertTrack: polling_state guardaría el id canónico y data.item.id
    // seguiría siendo el crudo, así que trackChanged saldría true en CADA poll y cerraría
    // el play anterior una y otra vez
    resolveDuplicateTrackId(data.item);

    const state = getPollingStateForUser(userId);
    const trackChanged = state?.lastCurrentlyPlayingTrackId !== data.item.id;

    // detectar loop: mismo track pero el progreso retrocedió (reinició)
    const progressMs = data.progress_ms ?? 0;
    const lastActive = userActiveTrack.get(userId);
    const loopDetected = !trackChanged
      && lastActive
      && lastActive.id === data.item.id
      && progressMs < lastActive.lastProgressMs;

    const now = Date.now();
    const start = data.is_playing && data.progress_ms != null ? now - progressMs : null;
    if (trackChanged || loopDetected || !lastActive) {
      if (lastActive) finishActiveTrack(userId, lastActive, data.progress_ms);

      if (trackChanged) {
        upsertTrack(data.item);
        const nextDelay = computeNextPollDelay(data);
        log.child(userId).info(`reproduciendo: ${data.item.artists[0]?.name} - ${data.item.name} (siguiente poll en ${Math.round(nextDelay / 1000)}s)`);
      }

      userActiveTrack.set(userId, {
        id: data.item.id, firstSeenAt: now, durationMs: data.item.duration_ms,
        continuousStart: progressMs <= CURRENTLY_PLAYING_MAX_MS + REPLAY_TOLERANCE_MS ? start : null,
        lastProgressMs: progressMs, lastSeenAt: now, isPlaying: data.is_playing, isLocal: !!data.item.is_local,
      });
    } else {
      if (start === null || (lastActive.continuousStart !== null && Math.abs(start - lastActive.continuousStart) > REPLAY_TOLERANCE_MS)) {
        lastActive.continuousStart = null;
      }
      lastActive.lastProgressMs = progressMs;
      lastActive.lastSeenAt = now;
      lastActive.isPlaying = data.is_playing;
    }

    updatePollingStateForUser(userId, {
      lastCurrentlyPlayingTrackId: data.item.id,
      lastCurrentlyPlayingAt: new Date().toISOString(),
      // el álbum del que suena, no el de la fila del tema: el gemelo isrc puede vivir en otro
      // shell (el single frente al disco). sólo al cambiar de tema, tras upsertTrack, que es
      // quien lo lleva al id con fila; en los polls siguientes el id crudo podría no tenerla
      ...(trackChanged && { lastCurrentlyPlayingAlbumId: data.item.album?.id ?? null }),
    });
    const db = getDb();
    db.run(sql`UPDATE polling_state SET is_playing = ${data.is_playing ? 1 : 0}, progress_ms = ${progressMs} WHERE user_id = ${userId}`);

    // nueva sesión sólo si la anterior se cerró (la rama idle la borra tras SESSION_GAP_MS).
    // "el track anterior era null" no vale: un hueco corto sin track (las locuciones del DJ
    // de spotify, un anuncio, un 204 suelto) también lo vacía y partía la sesión en cada tema
    if (trackChanged) {
      db.run(sql`UPDATE polling_state SET session_started_at = ${new Date().toISOString()} WHERE user_id = ${userId} AND session_started_at IS NULL`);
    }
    return computeNextPollDelay(data);
  } catch (err) {
    // sin respuesta el estado se queda como estaba; el castigo de rate limit ya lo anota el cliente
    if (err instanceof SpotifyUnavailableError && err.status === 429) return CURRENTLY_PLAYING_INTERVAL_MS;
    job?.fail(err);
    log.child(userId).error(`error en currently playing:`, err);
    return CURRENTLY_PLAYING_INTERVAL_MS;
  }
}

// generación del ciclo de currently-playing por usuario: un re-poll forzado
// invalida el ciclo en curso para que un poll que ya estaba en vuelo no pise
// con su propio delay el timer recién programado
const pollGeneration = new Map<number, number>();

function scheduleNextCurrentlyPlaying(userId: number, delayMs: number) {
  const timers = userTimers.get(userId);
  if (!timers) return;
  if (timers.currentlyPlaying) clearTimeout(timers.currentlyPlaying);
  const gen = (pollGeneration.get(userId) ?? 0) + 1;
  pollGeneration.set(userId, gen);
  timers.currentlyPlaying = setTimeout(async () => {
    const delay = (await runJob('poll spotify-current', (job) => pollCurrentlyPlaying(userId, job), spotifyJob(userId))) ?? CURRENTLY_PLAYING_INTERVAL_MS;
    if (pollGeneration.get(userId) !== gen) return; // reprogramado mientras leíamos
    scheduleNextCurrentlyPlaying(userId, delay);
  }, delayMs);
}

// fuerza una lectura de currently-playing adelantando el timer del ciclo. lo
// llaman las rutas de playback (next/prev/play/pause/transferencia de
// dispositivo): sin esto polling_state conserva el track anterior hasta
// CURRENTLY_PLAYING_MAX_MS y la tarjeta se queda (o vuelve) al track viejo.
export function triggerCurrentlyPlayingPoll(userId: number, delayMs = CURRENTLY_PLAYING_TRIGGER_MS) {
  if (!userTimers.has(userId)) return;
  scheduleNextCurrentlyPlaying(userId, delayMs);
}

async function pollRecentlyPlayed(userId: number, job?: JobContext) {
  // cierre de periodo y eventos diarios (time-driven): deben correr cada ciclo aún sin
  // datos nuevos, por eso van antes del early-return de recently-played. guardados
  // para que nunca rompan el polling.
  try {
    const spotifyId = getUserById(userId)?.spotifyId;
    if (spotifyId) {
      checkPeriodClosings(userId, spotifyId);
      checkDailyEvents(userId, spotifyId);
    }
  } catch (err) {
    job?.fail(err);
    log.child(userId).error(`error en eventos de notificación:`, err);
  }

  try {
    const state = getPollingStateForUser(userId);
    const params: Record<string, string> = {
      limit: String(RECENTLY_PLAYED_LIMIT),
    };

    // usar cursor para obtener solo tracks nuevos
    if (state?.lastRecentlyPlayedCursor) {
      params.after = state.lastRecentlyPlayedCursor;
    }

    const data = await spotifyFetch<SpotifyRecentlyPlayedResponse>(
      '/me/player/recently-played',
      { userId, params },
    );

    if (!data?.items) return;

    let inserted = 0;
    let discarded = 0;
    for (const item of data.items) {
      // redirigir al gemelo canónico ANTES de correlacionar. pollCurrentlyPlaying ya
      // llamó a resolveDuplicateTrackId, así que la medición está guardada bajo el id
      // canónico; buscarla con el id crudo que devuelve recently-played (otra edición
      // del mismo máster: "Take My Breath" vive en Dawn FM y en Dawn FM (Alternate
      // World) con un id por shell) fallaba siempre y el play aterrizaba con
      // duration_played_ms NULL. playDuration() cae entonces a t.duration_ms, así que
      // una escucha parcial contaba como completa. La llamada es idempotente, de modo
      // que la de upsertTrack más abajo no deshace nada
      resolveDuplicateTrackId(item.track);
      const estimatedMs = getCompletedPlayDuration(userId, item.track.id, item.played_at);
      // solo se descarta con medición propia: sin correlacionar no sabemos cuánto
      // sonó y vale la regla de spotify (recently-played ya filtra por debajo de 30s)
      if (estimatedMs !== null && estimatedMs < MIN_PLAY_MS) {
        discarded++;
        continue;
      }
      if (insertPlay(item, userId, estimatedMs ?? undefined)) inserted++;
    }

    recoverReplays(userId);

    // sólo avanza por filas de Spotify, nunca por una repetición inferida
    if (data.items.length && data.cursors?.after) {
      updatePollingStateForUser(userId, {
        lastRecentlyPlayedCursor: data.cursors.after,
        lastPollAt: new Date().toISOString(),
      });
    }

    if (inserted > 0) {
      log.child(userId).info(`${inserted} nuevas reproducciones registradas`);
    }
    if (discarded > 0) {
      log.child(userId).debug(`${discarded} reproducciones descartadas por durar menos de ${MIN_PLAY_MS / 1000}s`);
    }
  } catch (err) {
    job?.fail(err);
    log.child(userId).error(`error en recently played:`, err);
  }
}

export function startPollingForUser(userId: number) {
  if (userTimers.has(userId)) return; // ya activo

  const tokens = getStoredTokens(userId);
  if (!tokens) {
    log.child(userId).info(`sin tokens, saltando`);
    return;
  }

  log.child(userId).info(`iniciando polling...`);

  const timers: UserTimers = {
    currentlyPlaying: null,
    recentlyPlayed: setInterval(
      () => void runJob('poll spotify-recent', (job) => pollRecentlyPlayed(userId, job), spotifyJob(userId)),
      RECENTLY_PLAYED_INTERVAL_MS,
    ),
  };
  userTimers.set(userId, timers);

  // ejecutar inmediatamente y encadenar con scheduling dinámico
  void runJob('poll spotify-recent', (job) => pollRecentlyPlayed(userId, job), spotifyJob(userId));
  void runJob('poll spotify-current', (job) => pollCurrentlyPlaying(userId, job), spotifyJob(userId)).then(delay => {
    // si un trigger externo ya reprogramó durante esta primera lectura (login
    // seguido de una acción de playback), respetar su timer
    if (pollGeneration.has(userId)) return;
    scheduleNextCurrentlyPlaying(userId, delay ?? CURRENTLY_PLAYING_INTERVAL_MS);
  });
}

function stopPollingForUser(userId: number) {
  const timers = userTimers.get(userId);
  if (!timers) return;
  if (timers.currentlyPlaying) clearTimeout(timers.currentlyPlaying);
  clearInterval(timers.recentlyPlayed);
  const flush = historyFlushTimers.get(userId);
  if (flush) clearTimeout(flush);
  historyFlushTimers.delete(userId);
  userTimers.delete(userId);
  userActiveTrack.delete(userId);
  completedPlays.delete(userId);
  pollGeneration.delete(userId);
}

// obtener el primer userId con tokens (para operaciones globales de catálogo)
function getAnyActiveUserId(): number | null {
  const users = getAllActiveUsersWithTokens();
  return users.length > 0 ? users[0].userId : null;
}

// pasadas de catálogo que comparten el arranque y su timer: tareas en paralelo, cada fallo se
// loguea y cuenta en el trabajo
const refreshMetadata = (job: JobContext, uid: number) =>
  Promise.all([
    // imágenes/géneros de artistas y artist_ids de álbumes con IDs reales vía spotify api (requiere token)
    enrichArtistMetadata(uid).catch(failInto(job, logMetadata, 'error:')),
    enrichAlbumMetadata(uid).catch(failInto(job, logMetadata, 'error:')),
    // portadas: quitar miniaturas de vídeo y recuperar el arte del hermano de audio
    fixVideoCovers(uid)
      .then(() => recoverSingleCovers(uid))
      .catch(failInto(job, logMetadata, 'error portadas de vídeo:')),
    // isrcs del catálogo real (evidencia de identidad) y convergencia de sintéticos
    harvestTrackIsrcs(uid)
      .then(() => { mergeTracksByIdentity(); mergeDuplicateTracksByIsrc(); return pruneOrphanSearchIndex(); })
      .catch(failInto(job, logMetadata, 'error isrcs:')),
  ]);

const resolveImports = (job: JobContext, uid: number) =>
  Promise.all([
    resolveImportArtists(uid).catch(failInto(job, logResolve, 'error artistas:')),
    resolveImportAlbums(uid).catch(failInto(job, logResolve, 'error álbumes:')),
    fixTrackAlbumAssignments(uid).catch(failInto(job, logResolve, 'error álbumes tracks:')),
  ]);

const fixArtists = (job: JobContext, uid: number) =>
  fixTrackArtistAssociations(uid)
    .then(async () => {
      await deduplicateTracks();
      await deduplicateAlbums();
      deduplicateAlbumShells(); deduplicateEmptyAlbumShells(); deduplicateLocalAlbums(); deduplicateSyntheticTracks();
      await pruneOrphanSearchIndex();
    })
    .catch(failInto(job, logResolve, 'error artistas:'));

// tick de un timer de catálogo con cualquier usuario activo (su token); sin ninguno, no hace nada
const withAnyUser = (name: string, pass: (job: JobContext, uid: number) => Promise<unknown>) => () =>
  void runJob(name, async (job) => {
    const uid = getAnyActiveUserId();
    if (uid) await pass(job, uid);
  });

// tick de un timer de una sola tarea
const task = (name: string, run: () => Promise<unknown>, logger: ReturnType<typeof createLogger>) => () =>
  void runJob(name, (job) => run().catch(failInto(job, logger, 'error:')));

export function startPolling() {
  // temas anteriores a que se leyesen los invitados del título. los records persistidos no
  // lo notan solos: cambiar créditos no mueve su marca de agua (MAX(played_at))
  try {
    if (creditGuests() > 0) getAllUsers().forEach(u => invalidateRecordsCacheForUser(u.id));
  } catch (err) {
    logResolve.error('error acreditando invitados:', err);
  }

  // arranca aunque no haya usuarios spotify: las cuentas last.fm van aparte
  startLastfmPolling();

  const activeUsers = getAllActiveUsersWithTokens();
  if (activeUsers.length === 0) {
    // sin usuarios spotify el catálogo aún se enriquece desde fuentes sin token
    // (scrobbles de usuarios solo-last.fm)
    log.info('sin usuarios spotify; solo enrichment sin-token');
    startTokenlessEnrichment();
    return;
  }

  log.info(`iniciando polling para ${activeUsers.length} usuario(s)...`);

  // polling per-user
  for (const { userId } of activeUsers) {
    startPollingForUser(userId);
  }

  // operaciones globales de catálogo (usan cualquier token activo)
  const globalUserId = activeUsers[0].userId;

  // limpieza y enriquecimiento de arranque como un trabajo con su traza: las limpiezas van en
  // orden (las caras buscan en el pool y sólo escriben aquí, ver db/queries/sweeps.ts) y
  // después las pasadas async en paralelo dentro del trabajo
  void runJob('catalog startup', async (job) => {
    cleanOrphanImports();
    // antes de cleanDuplicatePlays: su desempate conserva la fila CON duración, así que
    // una duración fantasma ganaría a la del scrobble equivalente (NULL = track completo)
    cleanStaleShortDurations();
    await cleanDuplicatePlays();
    await cleanBasicExtendedDuplicates();
    cleanStartEndTwins();
    await cleanCrossTrackDuplicates();
    await mergeImportTracks();
    cleanNonMusicImports();

    // duraciones/portadas/géneros sin token (musicbrainz + last.fm) — corre en su
    // propio timer, compartido con el escenario solo-last.fm
    startTokenlessEnrichment();

    await Promise.all([refreshMetadata(job, globalUserId), resolveImports(job, globalUserId), fixArtists(job, globalUserId)]);
  });

  metadataRefreshTimer = setInterval(withAnyUser('refresh metadata', refreshMetadata), METADATA_REFRESH_INTERVAL_MS);
  // resolución de entidades import:
  resolveImportsTimer = setInterval(withAnyUser('resolve imports', resolveImports), RESOLVE_INTERVAL_MS);
  artistFixTimer = setInterval(withAnyUser('fix artists', fixArtists), ARTIST_FIX_INTERVAL_MS);

  // records cache — la primera computación se delega al login/navegación del usuario
  recordsCacheTimer = setInterval(task('bake records', bakeRecordsForAllUsers, logRecordsCache), RECORDS_CACHE_INTERVAL_MS);

  // reports pre-horneados: la semana / mes / año recién cerrados existen antes de que
  // nadie los abra. el primer horneado se delega al arranque diferido del usuario
  reportWarmTimer = setInterval(task('warm reports', warmAllLatestReports, logReportCache), REPORT_WARM_INTERVAL_MS);

  // playlist sync (6h) — la primera sync se delega al login/navegación del usuario
  playlistSyncTimer = setInterval(
    task('sync playlists', () => syncAllUsersPlaylists().then(() => bakeRecordsForAllUsers()), logPlaylistSync),
    PLAYLIST_SYNC_INTERVAL_MS,
  );

  // espejo de liked songs (6h) — el primer sync se delega al login/navegación
  likedSyncTimer = setInterval(task('sync liked', syncAllUsersLikedTracks, logLikedSync), LIKED_SYNC_INTERVAL_MS);

  // auto-regeneración de playlists generadas (check horario; la cadencia real por
  // playlist la fija su regenerate_interval_ms). solo por intervalo, sin run inicial.
  autoRegenerateTimer = setInterval(task('regenerate playlists', runDueRegenerations, logAutoRegen), AUTO_REGENERATE_CHECK_INTERVAL_MS);

  // singles de adelanto plegados en su álbum (ajuste autoMergeSingles). la primera pasada
  // de cada usuario la lanza su arranque diferido, que un deploy reinicia este timer
  singleFoldTimer = setInterval(task('fold singles', foldSinglesForAllUsers, logSingleFold), SINGLE_FOLD_INTERVAL_MS);

  // álbumes que vienen: sus singles rankean como el álbum hasta que sale. la primera
  // pasada tras un deploy la lanza el arranque diferido
  upcomingTimer = setInterval(task('upcoming albums', sweepUpcoming, logUpcoming), UPCOMING_SWEEP_INTERVAL_MS);

  log.info(`currently playing con scheduling dinámico (${CURRENTLY_PLAYING_MIN_MS / 1000}s–${CURRENTLY_PLAYING_MAX_MS / 1000}s)`);
  log.info(`recently played cada ${RECENTLY_PLAYED_INTERVAL_MS / 1000}s`);
}

export function stopPolling() {
  // detener timers por usuario
  for (const [userId] of userTimers) {
    stopPollingForUser(userId);
  }

  // detener timers compartidos
  if (metadataRefreshTimer) clearInterval(metadataRefreshTimer);
  if (resolveImportsTimer) clearInterval(resolveImportsTimer);
  if (artistFixTimer) clearInterval(artistFixTimer);
  if (recordsCacheTimer) clearInterval(recordsCacheTimer);
  if (reportWarmTimer) clearInterval(reportWarmTimer);
  if (playlistSyncTimer) clearInterval(playlistSyncTimer);
  if (likedSyncTimer) clearInterval(likedSyncTimer);
  if (autoRegenerateTimer) clearInterval(autoRegenerateTimer);
  if (singleFoldTimer) clearInterval(singleFoldTimer);
  if (upcomingTimer) clearInterval(upcomingTimer);
  if (lastfmSyncTimer) clearInterval(lastfmSyncTimer);
  if (tokenlessEnrichTimer) clearInterval(tokenlessEnrichTimer);
  metadataRefreshTimer = null;
  resolveImportsTimer = null;
  artistFixTimer = null;
  recordsCacheTimer = null;
  reportWarmTimer = null;
  playlistSyncTimer = null;
  likedSyncTimer = null;
  autoRegenerateTimer = null;
  singleFoldTimer = null;
  upcomingTimer = null;
  lastfmSyncTimer = null;
  tokenlessEnrichTimer = null;
  log.info('polling detenido');
}

// re-iniciar polling (útil después de OAuth de nuevo usuario).
// solo asegura los timers por usuario: el mantenimiento global de catálogo
// (dedup, cleanup, enrichment) ya corre desde el arranque y es síncrono y
// costoso — re-ejecutarlo aquí bloqueaba el callback de OAuth ~20s por login.
export function restartPolling() {
  resetDeferredState();

  // cuentas last.fm recién vinculadas (no-op si el loop ya corre)
  startLastfmPolling();

  // bootstrap: si el server arrancó sin usuarios, el polling global nunca se
  // inició — arrancarlo completo (DB recién creada, los cleanups son baratos)
  if (!metadataRefreshTimer) {
    startPolling();
    return;
  }

  for (const { userId } of getAllActiveUsersWithTokens()) {
    startPollingForUser(userId); // no-op para usuarios ya activos
  }
}

