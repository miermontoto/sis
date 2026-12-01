// Renombrar temas y álbumes (`PUT /api/names/:type/:id`). Es una edición del catálogo,
// como la portada o el color del álbum: la ve toda la instancia. Hace falta sobre todo
// para lo `local:`/`import:`, que llega con el título que traiga el fichero o el export.
//
// `name` pasa a ser el renombrado y `original_name` guarda el de la fuente, porque las
// fuentes siguen llegando con él y deciden por nombre: el upsert de spotify lo pisaría en
// el siguiente play (`upsertName`) y los resolvers de archivos locales e imports, que
// buscan la fila por nombre, acuñarían otra con el viejo (`sourceNameIs`). NULL = sin
// renombrar. Los barridos de dedup (dedup.ts, mergeImportTracks) comparan el nombre de
// la fuente: el rename lo puede hacer cualquier usuario y fusionar filas es físico y
// global, así que un rename no puede provocar un merge.
import { sql, type SQL } from 'drizzle-orm';
import { getDb } from '../db/connection.js';

export type RenameableType = 'album' | 'track';
type RenameableTable = 'albums' | 'tracks';

const TABLES: Record<RenameableType, RenameableTable> = { album: 'albums', track: 'tracks' };

export const isRenameableType = (s: unknown): s is RenameableType => s === 'album' || s === 'track';

/** "esta fila se llama así en la fuente": casa por el nombre visible y por el original. */
export const sourceNameIs = (alias: string, value: string): SQL =>
  sql`(LOWER(${sql.raw(alias)}.name) = LOWER(${value}) OR LOWER(${sql.raw(alias)}.original_name) = LOWER(${value}))`;

/** `name` del ON CONFLICT de una ingesta: el de la fuente, salvo que esté renombrado. */
export const upsertName = (table: RenameableTable, incoming: string): SQL =>
  sql`CASE WHEN ${sql.raw(table)}.original_name IS NULL THEN ${incoming} ELSE ${sql.raw(table)}.name END`;

/** `original_name` del mismo ON CONFLICT: la fuente también renombra (spotify lo hace al
 *  sacar el álbum de un single), y el original tiene que seguirla para que case. */
export const upsertOriginalName = (table: RenameableTable, incoming: string): SQL =>
  sql`CASE WHEN ${sql.raw(table)}.original_name IS NULL THEN NULL ELSE ${incoming} END`;

export interface EntityName {
  name: string;
  originalName: string | null;
}

/** Renombra; `null` (o el nombre de la fuente) deshace el rename. null = no existe. */
export function renameEntity(type: RenameableType, id: string, name: string | null): EntityName | null {
  const db = getDb();
  const table = sql.raw(TABLES[type]);
  const row = db.get(sql`SELECT name, original_name FROM ${table} WHERE spotify_id = ${id}`) as
    { name: string; original_name: string | null } | undefined;
  if (!row) return null;

  const source = row.original_name ?? row.name;
  // el SET de sqlite lee la fila de antes en todas sus expresiones, así que el original
  // se guarda antes de que `name` cambie sin depender del orden
  if (name === null || name === source) {
    db.run(sql`UPDATE ${table} SET name = ${source}, original_name = NULL WHERE spotify_id = ${id}`);
    return { name: source, originalName: null };
  }
  db.run(sql`UPDATE ${table} SET original_name = ${source}, name = ${name} WHERE spotify_id = ${id}`);
  return { name, originalName: source };
}
