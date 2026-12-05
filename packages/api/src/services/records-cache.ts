import { getDb } from '../db/connection.js';
import { dbRead, dbReadBackground, promoteBackground } from '../db/read-pool.js';
import type { RecordsResponse, EntityRecords, Accolade, AccoladesResponse } from '@sis/shared';
import { ACCOLADE_RECORD_KEYS, topDistinctEntries } from '@sis/shared';
import { userSettings } from '../db/schema.js';
import { eq, sql } from 'drizzle-orm';
import { getAllActiveUsersWithTokens } from './user-manager.js';
import { emitRecordEvents } from './notification-events.js';
import { hasDeliverableChannel } from './push-dispatch.js';
import { RECORDS_LIMIT, VERSION } from '../constants.js';

import type { RankingMetric, WeekStartOption, EntityType, PeriodCalendar } from '@sis/shared';
import { resolveTimeZone } from '@sis/shared';
import { TIME_ZONE_SETTING } from './user-settings.js';
import { createLogger } from './logger.js';

const log = createLogger('records-cache');
type WeekStart = WeekStartOption;
type Sort = RankingMetric;
type EntityTypeFilter = EntityType;

// cache: "userId:weekStart:sort:unique:timeZone" → resultado completo (all types, limit 50)
const cache = new Map<string, RecordsResponse>();
// marca de agua: MAX(played_at) en el momento de la última computación por usuario
const lastDataTs = new Map<number, string>();
// baseline del diff de notificaciones 'record': último snapshot con el que se emitió.
// solo avanza cuando hay dispositivos activos, para que un instante transitorio sin tokens
// no consuma el edge (la entrada nueva se re-detecta cuando aparece un dispositivo).
const notifyBaseline = new Map<number, RecordsResponse>();
// generación por usuario: la sube cada invalidación para que un horneado en vuelo
// sepa que su resultado ya nació viejo (ver bakeForUser)
const generation = new Map<number, number>();
// usuarios cuya entrada está invalidada o la horneó otra versión del código: se sirve
// igual, marcada como provisional (`stale`), mientras se rehornea. Antes se borraba, y
// cada deploy y cada mutación de colección o de bolo dejaban al primer accolade
// esperando el horneado entero (p95 35s en prod)
const staleUsers = new Set<number>();
// usuarios cuya fila de records_cache ya se miró en este proceso
const loadedUsers = new Set<number>();

type PersistedRow = { cache_key: string; data_ts: string | null; version: string; stale: number; payload: string };

// el último horneado sobrevive al deploy en records_cache; se lee la primera vez que
// hace falta (~0.5MB, ~2ms de parse en el main thread, una vez por usuario y proceso)
function loadPersisted(userId: number) {
  if (loadedUsers.has(userId)) return;
  loadedUsers.add(userId);
  if (findUserEntry(userId)) return;
  const row = getDb().get(sql`SELECT cache_key, data_ts, version, stale, payload FROM records_cache WHERE user_id = ${userId}`) as PersistedRow | undefined;
  if (!row) return;
  try {
    cache.set(row.cache_key, JSON.parse(row.payload) as RecordsResponse);
  } catch (err) {
    log.warn(`records persistidos ilegibles para el usuario ${userId}:`, err);
    return;
  }
  // otra versión del código pudo calcularlos distinto: sin marca de agua, el siguiente
  // horneado (arranque diferido, tick o la propia lectura) no se los salta
  if (row.stale || row.version !== VERSION) staleUsers.add(userId);
  else if (row.data_ts) lastDataTs.set(userId, row.data_ts);
}

function persist(userId: number, key: string, result: RecordsResponse) {
  try {
    getDb().run(sql`
      INSERT INTO records_cache (user_id, cache_key, data_ts, version, stale, payload, baked_at)
      VALUES (${userId}, ${key}, ${lastDataTs.get(userId) ?? null}, ${VERSION}, 0, ${JSON.stringify(result)}, ${new Date().toISOString()})
      ON CONFLICT (user_id) DO UPDATE SET cache_key = excluded.cache_key, data_ts = excluded.data_ts,
        version = excluded.version, stale = 0, payload = excluded.payload, baked_at = excluded.baked_at
    `);
  } catch (err) {
    // sin la fila el próximo deploy vuelve a esperar al horneado, nada más
    log.warn(`no se pudo persistir los records del usuario ${userId}:`, err);
  }
}

/** Rehornea en background si lo que hay es provisional: lo llama quien acaba de servirlo. */
export function revalidateIfStale(userId: number, spotifyId: string) {
  if (!staleUsers.has(userId)) return;
  computeAndCacheForUserAsync(userId, spotifyId)
    .catch(err => log.error(`error rehorneando records usuario ${userId}:`, err));
}

// la zona va al final: getEntityAccolades lee el metric de la tercera posición
function cacheKey(userId: number, calendar: PeriodCalendar, sort: Sort, unique: boolean) {
  return `${userId}:${calendar.weekStart}:${sort}:${unique ? 'u' : 'a'}:${calendar.timeZone}`;
}

function getLatestPlayedAt(db: ReturnType<typeof getDb>, userId: number): string | null {
  const row = db.all(sql`SELECT MAX(played_at) as latest FROM listening_history WHERE user_id = ${userId}`);
  return (row[0] as any)?.latest ?? null;
}

function hasNewData(db: ReturnType<typeof getDb>, userId: number): boolean {
  const latest = getLatestPlayedAt(db, userId);
  if (!latest) return false;
  return latest !== lastDataTs.get(userId);
}

function updateDataTimestamp(db: ReturnType<typeof getDb>, userId: number) {
  const latest = getLatestPlayedAt(db, userId);
  if (latest) lastDataTs.set(userId, latest);
}

export function getUserSettingsForUser(db: ReturnType<typeof getDb>, spotifyId: string): { weekStart: WeekStart; timeZone: string; sort: Sort; unique: boolean } {
  const rows = db.select().from(userSettings)
    .where(eq(userSettings.userId, spotifyId))
    .all();

  const map = new Map(rows.map(r => [r.key, r.value]));
  return {
    weekStart: (map.get('weekStart') as WeekStart) || 'friday',
    timeZone: resolveTimeZone(map.get(TIME_ZONE_SETTING)),
    sort: ((map.get('rankingMetric') === 'plays' ? 'plays' : 'time') as Sort),
    // recordsUnique: por defecto true (un registro por entidad)
    unique: map.get('recordsUnique') !== 'false',
  };
}

// ejecuta el diff de 'record' contra el baseline de notificaciones. envuelto para que
// nunca lance hacia el path de la cache. sin canal entregable (sin dispositivo activo o
// sin credenciales) no emite ni avanza el baseline (edge preservado); la primera vez con
// canal entregable siembra sin emitir para evitar el spam de backfill.
function runRecordNotifications(userId: number, spotifyId: string, result: RecordsResponse) {
  if (!hasDeliverableChannel(userId)) return;

  const base = notifyBaseline.get(userId);
  if (base) {
    try { emitRecordEvents(userId, spotifyId, base, result); }
    catch (err) { log.error('error en emitRecordEvents:', err); }
  }
  notifyBaseline.set(userId, result);
}

/** Hornea records de todos los usuarios activos, de uno en uno y en la clase background
 *  del pool: es el tick de 6h y lo que sigue al sync de playlists, que nadie espera.
 *  Antes era un camino síncrono sobre getDb() que congelaba el servidor entero 25-38s
 *  cuatro veces al día (686s en 5.7 días en prod). */
export async function bakeRecordsForAllUsers(): Promise<void> {
  for (const { userId, spotifyId } of getAllActiveUsersWithTokens()) {
    await computeAndCacheForUserAsync(userId, spotifyId)
      .catch(err => log.error(`error horneando records usuario ${userId}:`, err));
  }
}

// horneados en vuelo, por usuario. Un detalle pide accolades de artista, álbum y tema
// casi a la vez, y el arranque diferido lanza el suyo: sin esto, cada uno arrancaría un
// escaneo completo del historial (~12s) para acabar escribiendo lo mismo.
const baking = new Map<number, Promise<void>>();
// horneados que un request está esperando (accolades o /records en frío): van en la
// clase heavy del pool, en paralelo. El resto va en background, de uno en uno, y tarda
// el doble (~30-40s) pero no le quita workers a nadie
const urgentBakes = new Set<number>();

const bakeTag = (userId: number) => `records:${userId}`;

/** Computa records en worker threads (prod) para no bloquear el event loop principal.
 *  Deduplicado por usuario: varias llamadas concurrentes comparten un solo horneado.
 *  `waiting` = hay un request esperando el resultado: el horneado (también uno ya en
 *  curso) pasa de background a heavy. */
export function computeAndCacheForUserAsync(userId: number, spotifyId: string, waiting = false): Promise<void> {
  if (waiting) {
    urgentBakes.add(userId);
    promoteBackground(bakeTag(userId));
  }
  const inFlight = baking.get(userId);
  if (inFlight) return inFlight;
  const p = bakeForUser(userId, spotifyId).finally(() => {
    baking.delete(userId);
    urgentBakes.delete(userId);
  });
  baking.set(userId, p);
  return p;
}

async function bakeForUser(userId: number, spotifyId: string) {
  const db = getDb();

  // el horneado dura ~12s y una mutación de colección o de bolo puede caer dentro:
  // su invalidación se perdería al escribir un resultado pre-mutación, que ya nadie
  // volvería a recomputar (la marca de agua es MAX(played_at) y no se ha movido).
  // Por eso se compara la generación al entrar y al escribir, y se repite si cambió.
  loadPersisted(userId);
  for (;;) {
    const gen = generation.get(userId) ?? 0;
    const { weekStart, timeZone, sort, unique } = getUserSettingsForUser(db, spotifyId);
    const calendar = { weekStart, timeZone };
    const k = cacheKey(userId, calendar, sort, unique);

    if (cache.has(k) && !staleUsers.has(userId) && !hasNewData(db, userId)) {
      log.info(`skip user ${userId} — no new data`);
      return;
    }

    log.info(`computing records for user ${userId} (${k}) [worker]...`);
    const start = performance.now();
    const readRecords = (type: EntityTypeFilter) => urgentBakes.has(userId)
      ? dbRead('getRecords', calendar, sort, 50, type, userId, unique)
      : dbReadBackground(bakeTag(userId), 'getRecords', calendar, sort, 50, type, userId, unique);
    const [trackResult, albumResult, artistResult] = await Promise.all([
      readRecords('track'),
      readRecords('album'),
      readRecords('artist'),
    ]);
    const result = { ...trackResult, ...albumResult, ...artistResult } as RecordsResponse;
    const ms = (performance.now() - start).toFixed(0);
    log.info(`done in ${ms}ms`);

    if ((generation.get(userId) ?? 0) !== gen) {
      log.info(`descartado user ${userId} — invalidado durante el horneado, recomputando`);
      continue;
    }

    updateDataTimestamp(db, userId);

    for (const [key] of cache) {
      if (key.startsWith(`${userId}:`)) cache.delete(key);
    }
    cache.set(k, result);
    staleUsers.delete(userId);
    persist(userId, k, result);

    // notificaciones: 'record' cuando una entidad entra por primera vez al top de una
    // categoría. el baseline del diff solo avanza si hay dispositivos activos.
    runRecordNotifications(userId, spotifyId, result);
    return;
  }
}

/** Devuelve records cacheados para un usuario, o null si no hay cache. Con `stale` si
 *  lo cacheado es provisional (ver staleUsers): quien lo sirve debe rehornear. */
export function getCachedRecords(userId: number, calendar: PeriodCalendar, sort: Sort, limit: number, type?: EntityTypeFilter, unique = true): (Partial<RecordsResponse> & { stale?: boolean }) | null {
  loadPersisted(userId);
  const cached = cache.get(cacheKey(userId, calendar, sort, unique));
  if (!cached) return null;

  // un horneado persistido por otra versión puede no traer una lista nueva: vacía hasta
  // que se rehornee, en vez de reventar la ruta
  const cut = <T>(list: T[] | undefined) => (list ?? []).slice(0, limit);

  const sliceBase = (e: EntityRecords) => ({
    peakWeekPlays: cut(e.peakWeekPlays),
    dominance: cut(e.dominance),
    biggestDebuts: cut(e.biggestDebuts),
    mostWeeksAtNo1: cut(e.mostWeeksAtNo1),
    bubblingUnder: cut(e.bubblingUnder),
    mostWeeksInTop5: cut(e.mostWeeksInTop5),
    longestChartRun: cut(e.longestChartRun),
    inMostPlaylists: cut(e.inMostPlaylists),
    // extensiones
    longestGap: cut(e.longestGap),
    goldenOldies: cut(e.goldenOldies),
    latestDiscoveries: cut(e.latestDiscoveries),
    mostUniquePerMonth: cut(e.mostUniquePerMonth),
    // year-end finishes no se recortan por `limit` — siempre son top-10 por año
    yearEndFinishes: e.yearEndFinishes ?? [],
    averageYearFinish: cut(e.averageYearFinish),
    mostAccolades: cut(e.mostAccolades),
  });

  const sliceTrack = (e: RecordsResponse['tracks']) => ({
    ...sliceBase(e),
    mostHeardLive: cut(e.mostHeardLive),
  });

  const sliceAlbum = (e: RecordsResponse['albums']) => ({
    ...sliceBase(e),
  });

  const sliceArtist = (e: RecordsResponse['artists']) => ({
    ...sliceBase(e),
    mostNo1Tracks: cut(e.mostNo1Tracks),
    mostNo1Albums: cut(e.mostNo1Albums),
    averageAlbumRank: cut(e.averageAlbumRank),
    mostDistinctTracks: cut(e.mostDistinctTracks),
    oneHitWonders: cut(e.oneHitWonders),
    mostConcerts: cut(e.mostConcerts),
  });

  const stale = staleUsers.has(userId) ? { stale: true } : {};
  if (type === 'track') return { tracks: sliceTrack(cached.tracks), ...stale };
  if (type === 'album') return { albums: sliceAlbum(cached.albums), ...stale };
  if (type === 'artist') return { artists: sliceArtist(cached.artists), ...stale };
  return {
    tracks: sliceTrack(cached.tracks),
    albums: sliceAlbum(cached.albums),
    artists: sliceArtist(cached.artists),
    ...stale,
  };
}

/** Busca en la cache qué records tiene una entidad para un usuario */
function findUserEntry(userId: number): [string, RecordsResponse] | undefined {
  for (const [key, val] of cache) {
    if (key.startsWith(`${userId}:`)) return [key, val];
  }
  return undefined;
}

export async function getEntityAccolades(entityType: 'track' | 'album' | 'artist', entityId: string, userId: number, spotifyId: string): Promise<AccoladesResponse> {
  // la cache está fría al arrancar el proceso y cada vez que una mutación de
  // colección o de bolo la invalida. Devolver [] ahí sería MENTIR: una lista vacía
  // no se distingue de "esta entidad no tiene records", y el cliente la cachea una
  // hora, así que el badge desaparecía de todas las entidades visitadas hasta 6h
  // (el siguiente tick de polling). Se espera al horneado, deduplicado por usuario,
  // sólo si no hay NADA: un horneado anterior (persistido o invalidado) se sirve como
  // provisional mientras se rehornea.
  loadPersisted(userId);
  let cacheEntry = findUserEntry(userId);
  if (!cacheEntry) {
    await computeAndCacheForUserAsync(userId, spotifyId, true);
    cacheEntry = findUserEntry(userId);
  }
  if (!cacheEntry) return { metric: 'time', accolades: [] };
  const [key, cached] = cacheEntry;
  const metric = key.split(':')[2] as 'plays' | 'time';
  const stale = staleUsers.has(userId) ? { stale: true } : {};
  revalidateIfStale(userId, spotifyId);

  const accolades: Accolade[] = [];
  const plural = entityType === 'track' ? 'tracks' : entityType === 'album' ? 'albums' : 'artists';
  const data = cached[plural];
  if (!data) return { metric, accolades: [], ...stale };

  // una entrada por lista de la tabla compartida. Las que no existen en este
  // payload (mostConcerts en tracks, mostHeardLive en artistas…) se saltan solas.
  // mostNo1Tracks/Albums son ArtistRecordEntry: id en artistId y valor en count
  type Entry = { entityId?: string; artistId?: string; value?: number; count?: number; week?: string | null };
  const lists = data as unknown as Record<string, Entry[] | undefined>;
  const idOf = (e: Entry) => (e.entityId ?? e.artistId) as string;
  for (const [type, listKey] of Object.entries(ACCOLADE_RECORD_KEYS)) {
    const list = lists[listKey];
    if (!list) continue;
    // puesto entre entidades, no entre filas (ver topDistinctEntries)
    const top = topDistinctEntries(list, idOf, RECORDS_LIMIT);
    const idx = top.findIndex((e) => idOf(e) === entityId);
    if (idx === -1) continue;
    const entry = top[idx];
    accolades.push({ type, rank: idx + 1, value: entry.value ?? entry.count ?? 0, week: entry.week ?? null });
  }

  // year-end finishes (todos los años completos en los que la entidad entró en top-10)
  for (const f of data.yearEndFinishes ?? []) {
    if (f.entityId === entityId) {
      accolades.push({ type: 'yearEnd', rank: f.rank, value: f.value, week: null, year: f.year });
    }
  }

  return { metric, accolades, ...stale };
}

/** Invalida la cache de un usuario: lo horneado queda como provisional (se sigue
 *  sirviendo con `stale`) y la siguiente lectura lo rehornea. Necesario para los records
 *  de directo y de colecciones: no salen del historial, así que registrar un bolo no
 *  mueve la marca de agua (MAX(played_at)) y el siguiente ciclo vería "no hay datos
 *  nuevos" y no recomputaría. */
export function invalidateRecordsCacheForUser(userId: number) {
  staleUsers.add(userId);
  lastDataTs.delete(userId);
  generation.set(userId, (generation.get(userId) ?? 0) + 1);
  // la fila también: un reinicio antes del rehorneado la serviría como buena
  getDb().run(sql`UPDATE records_cache SET stale = 1 WHERE user_id = ${userId}`);
}

/** Olvida lo horneado de un usuario borrado: hardDeleteUser ya borró su fila. */
export function forgetRecordsCacheForUser(userId: number) {
  for (const [key] of cache) {
    if (key.startsWith(`${userId}:`)) cache.delete(key);
  }
  lastDataTs.delete(userId);
  staleUsers.delete(userId);
  notifyBaseline.delete(userId);
  generation.set(userId, (generation.get(userId) ?? 0) + 1);
}
