import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { toSessionInfos } from '@platform/auth';
import { deleteOtherSessions, listSessions } from '../services/session.js';
import { eq } from 'drizzle-orm';
import { getDb } from '../db/connection.js';
import { userSettings } from '../db/schema.js';
import { invalidateRecordsCacheForUser, computeAndCacheForUserAsync } from '../services/records-cache.js';
import { foldSinglesForUser } from '../services/single-fold.js';
import { createLogger } from '../services/logger.js';
import type { AppVariables } from '../app.js';

const log = createLogger('settings');
const settings = new Hono<{ Variables: AppVariables }>();

const VALID_KEYS = ['rankingMetric', 'rankChangeLookback', 'weekStart', 'timeZone', 'recordsUnique', 'locale', 'albumTrackDisplay', 'albumShowDuration', 'showAccolades', 'showGlobalRanks', 'albumShowAccolades', 'artistShowAlbumAccolades', 'artistShowTrackAccolades', 'artistShowGlobalRanks', 'albumShowGlobalRanks', 'showPlaylistBadges', 'showArtistRanks', 'favouritesDefaultRank', 'artistBackdrop', 'sessionRankDisplay', 'sessionRankLimitYear', 'sessionRankLimitAll', 'sessionTrackingDisplay', 'nowPlayingDisplay', 'nowPlayingUpNext', 'lastPeriodWeek', 'lastPeriodMonth', 'lastPeriodYear', 'socialVisibility', 'sidebarCollapsed', 'notificationsEnabled', 'notifyRecords', 'notifyNumberOne', 'notifyChartClosings', 'notifyAnniversaries', 'notifyMilestones', 'autoMergeSingles', 'detailLayoutArtist', 'detailLayoutAlbum', 'detailLayoutTrack', 'dashboardLayout', 'dashboardWidgets'] as const;
// toggle unificado -> claves legacy de las que hereda su valor en la primera lectura
const LEGACY_TOGGLE_SOURCES: [string, string[]][] = [
  ['showAccolades', ['albumShowAccolades', 'artistShowAlbumAccolades', 'artistShowTrackAccolades']],
  ['showGlobalRanks', ['artistShowGlobalRanks', 'albumShowGlobalRanks']],
];
const DEFAULTS: Record<string, string> = {
  rankingMetric: 'time',
  rankChangeLookback: 'disabled',
  weekStart: 'friday',
  // zona IANA del calendario de los periodos; '' = sin fijar (UTC hasta que el cliente
  // la rellena con la del dispositivo, ver services/user-settings.ts)
  timeZone: '',
  // records: un registro por entidad (true) vs permitir duplicados en peak week / longest run
  recordsUnique: 'true',
  locale: 'auto',
  albumTrackDisplay: 'fill',
  albumShowDuration: 'true',
  // showAccolades/showGlobalRanks sustituyen a los cinco toggles de abajo (2026-10-23);
  // los legacy siguen aceptados y servidos porque los apks publicados los leen y escriben
  showAccolades: 'true',
  showGlobalRanks: 'true',
  albumShowAccolades: 'true',
  artistShowAlbumAccolades: 'true',
  artistShowTrackAccolades: 'true',
  // chip de posición all-time en los listados de las vistas de detalle
  artistShowGlobalRanks: 'true',
  albumShowGlobalRanks: 'true',
  // badge de playlists en las filas de las listas de los detalles
  showPlaylistBadges: 'true',
  // "(#3)" junto a cada artista del hero de álbum y tema: su puesto dentro de ese artista
  showArtistRanks: 'true',
  // junto a cada favorito elegido, su puesto por escucha en el periodo de la lista
  favouritesDefaultRank: 'false',
  // fondo del detalle de artista: off | blur | photo
  artistBackdrop: 'blur',
  sessionRankDisplay: 'all+ytd',
  sessionRankLimitYear: '50',
  sessionRankLimitAll: '200',
  // tarjeta de sesión y resaltado de sus temas: off | desktop | all
  sessionTrackingDisplay: 'all',
  nowPlayingDisplay: 'auto',
  // fila del siguiente tema asomada sobre la carátula
  nowPlayingUpNext: 'true',
  socialVisibility: 'visible',
  // rail izquierdo colapsado (solo iconos): preferencia de escritorio, off por defecto
  sidebarCollapsed: 'false',
  // notificaciones push: master switch opt-in (default off) + toggles por tipo
  notificationsEnabled: 'false',
  notifyRecords: 'true',
  notifyNumberOne: 'true',
  notifyChartClosings: 'true',
  notifyAnniversaries: 'true',
  notifyMilestones: 'true',
  // plegar solo los singles de adelanto en su álbum (services/single-fold.ts): opt-out,
  // y cada merge que escribe se deshace a mano sin que la pasada siguiente lo repita
  autoMergeSingles: 'true',
  // disposición de vistas de detalle y del dashboard (JSON de DetailLayout; '' = default)
  detailLayoutArtist: '',
  detailLayoutAlbum: '',
  detailLayoutTrack: '',
  dashboardLayout: '',
  // widgets del dashboard (JSON de DashboardLayout, web/lib/widgets/layout.ts; '' = default).
  // dashboardLayout queda para los apks publicados, que pintan el dashboard de secciones
  dashboardWidgets: '',
};

settings.get('/', (c) => {
  const spotifyId = c.get('spotifyId') || 'default';
  const db = getDb();

  const rows = db.select().from(userSettings)
    .where(eq(userSettings.userId, spotifyId))
    .all();

  const result: Record<string, string> = { ...DEFAULTS };
  for (const row of rows) {
    result[row.key] = row.value;
  }
  // quien apagó alguno de los toggles legacy y aún no ha tocado el unificado lo
  // hereda apagado, en vez de volver al default y perder su elección
  const stored = new Set(rows.map(r => r.key));
  for (const [key, legacy] of LEGACY_TOGGLE_SOURCES) {
    if (!stored.has(key) && legacy.some(k => stored.has(k) && result[k] === 'false')) result[key] = 'false';
  }

  return c.json(result);
});

settings.put('/', async (c) => {
  const spotifyId = c.get('spotifyId') || 'default';
  const db = getDb();
  const body = await c.req.json<Record<string, string>>();

  const now = new Date().toISOString();
  for (const key of VALID_KEYS) {
    if (body[key] !== undefined) {
      db.insert(userSettings)
        .values({ userId: spotifyId, key, value: String(body[key]), updatedAt: now })
        .onConflictDoUpdate({
          target: [userSettings.userId, userSettings.key],
          set: { value: String(body[key]), updatedAt: now },
        })
        .run();
    }
  }

  // recomputar records cache si cambiaron settings relevantes. son ajustes de ESTE
  // usuario: antes se vaciaba la cache de todos y se recomputaban todos en el propio
  // handler, sobre el main thread (~28s congelado por usuario activo)
  if (body.weekStart !== undefined || body.timeZone !== undefined || body.rankingMetric !== undefined || body.recordsUnique !== undefined) {
    const userId = c.get('userId');
    invalidateRecordsCacheForUser(userId);
    computeAndCacheForUserAsync(userId, spotifyId)
      .catch(err => log.error(`error horneando records usuario ${userId}:`, err));
  }

  // activarlo pliega ya los pares que hay en la biblioteca, sin esperar al tick horario
  if (body.autoMergeSingles === 'true') {
    const userId = c.get('userId');
    foldSinglesForUser(userId)
      .catch(err => log.error(`error plegando singles usuario ${userId}:`, err));
  }

  return c.json({ ok: true });
});

// sesiones de login activas del usuario (token solo hasheado, ver @platform/auth)
settings.get('/sessions', (c) => {
  const currentToken = getCookie(c, 'sis_session') ?? '';
  return c.json({ sessions: toSessionInfos(listSessions(c.get('userId')), currentToken) });
});

// cierra las demás sesiones del usuario, preservando la actual
settings.post('/sessions/logout-others', (c) => {
  const currentToken = getCookie(c, 'sis_session');
  if (!currentToken) return c.json({ error: 'sin sesión activa' }, 401);
  const deleted = deleteOtherSessions(c.get('userId'), currentToken);
  return c.json({ ok: true, deleted });
});

export default settings;
