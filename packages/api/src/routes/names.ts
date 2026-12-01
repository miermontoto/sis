// Renombrar un tema o un álbum (ver services/entity-names.ts). `{ name: null }`, o el
// nombre de la fuente, deshace el rename. Es del catálogo, como la portada: lo ve toda
// la instancia.
import { Hono } from 'hono';
import type { AppVariables } from '../app.js';
import { isCollectionKey } from '@sis/shared';
import { ENTITY_NAME_MAX_LENGTH } from '../constants.js';
import { isRenameableType, renameEntity } from '../services/entity-names.js';
import { invalidateRecordsCacheForUser } from '../services/records-cache.js';
import { invalidateReportCacheForUser } from '../services/report-cache.js';

const names = new Hono<{ Variables: AppVariables }>();

names.put('/:type/:id', async (c) => {
  const type = c.req.param('type');
  const id = c.req.param('id');
  if (!isRenameableType(type)) return c.json({ error: 'invalid type' }, 400);
  // una colección tiene su propio nombre en album_collections: se renombra desde ella
  if (isCollectionKey(id)) return c.json({ error: 'rename the collection instead' }, 400);

  const body = await c.req.json<{ name?: unknown }>().catch(() => null);
  const raw = body?.name;
  if (raw !== null && typeof raw !== 'string') return c.json({ error: 'name must be a string or null' }, 400);
  const name = typeof raw === 'string' ? raw.trim() : null;
  if (name === '') return c.json({ error: 'name cannot be empty' }, 400);
  if (name && name.length > ENTITY_NAME_MAX_LENGTH) return c.json({ error: `at most ${ENTITY_NAME_MAX_LENGTH} characters` }, 400);

  const result = renameEntity(type, id, name);
  if (!result) return c.json({ error: `${type} not found` }, 404);
  // records y reports hornean los nombres: los de quien renombra se tiran para que los
  // vea ya; los del resto de la instancia se ponen al día en su siguiente horneado
  const userId = c.get('userId');
  invalidateRecordsCacheForUser(userId);
  invalidateReportCacheForUser(userId);
  return c.json(result);
});

export default names;
