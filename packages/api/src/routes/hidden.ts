// Entidades ocultas: fuera de los rankings del usuario, con sus plays intactos (ver
// shared/hidden.ts). PUT oculta, DELETE vuelve a mostrar y GET lista todo, que es a la
// vez la lista de Settings y el índice con el que el cliente arma menús y badges.
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppVariables } from '../app.js';
import { getDb } from '../db/connection.js';
import { entityTableName } from '../db/queries/helpers.js';
import { hideEntity, unhideEntity, listHidden } from '../db/queries/hidden.js';
import { invalidateRecordsCacheForUser } from '../services/records-cache.js';
import { invalidateReportCacheForUser } from '../services/report-cache.js';
import { invalidateRecentRankChanges } from '../services/recent-changes-cache.js';
import { invalidateRankingCache } from './admin/impact.js';
import { isHiddenType } from '@sis/shared';

const hidden = new Hono<{ Variables: AppVariables }>();

// ocultar cambia qué entidades rankean, y ninguna cache horneada se entera: su marca de
// agua es MAX(played_at), que no se mueve. invalidateRankingCache tira además la base
// de las proyecciones de sesión
function invalidateDerived(userId: number): void {
  invalidateRecordsCacheForUser(userId);
  invalidateReportCacheForUser(userId);
  invalidateRecentRankChanges(userId);
  invalidateRankingCache(userId);
}

function entityExists(type: string, id: string): boolean {
  if (!isHiddenType(type)) return false;
  const table = sql.raw(entityTableName(type));
  return getDb().all(sql`SELECT 1 AS ok FROM ${table} WHERE spotify_id = ${id}`).length > 0;
}

hidden.get('/', (c) => c.json(listHidden(getDb(), c.get('userId'))));

hidden.put('/:type/:id', (c) => {
  const userId = c.get('userId');
  const { type, id } = c.req.param();
  if (!isHiddenType(type)) return c.json({ error: 'invalid type' }, 400);
  if (!entityExists(type, id)) return c.json({ error: `${type} not found` }, 404);
  hideEntity(getDb(), userId, type, id);
  invalidateDerived(userId);
  return c.json({ success: true });
});

hidden.delete('/:type/:id', (c) => {
  const userId = c.get('userId');
  const { type, id } = c.req.param();
  if (!isHiddenType(type)) return c.json({ error: 'invalid type' }, 400);
  unhideEntity(getDb(), userId, type, id);
  invalidateDerived(userId);
  return c.json({ success: true });
});

export default hidden;
