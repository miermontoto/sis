// Catálogo resuelto por usuario, eje álbum. Para cada tema crudo que el usuario ve
// distinto del catálogo compartido guarda a qué tema cuenta (merge de track), en qué
// álbum está (movido, ver track_album_overrides), en cuál cuenta tras los merges de
// álbum y qué fila rankea (la colección que lo sustituye). Antes cada escaneo resolvía
// eso por play con cuatro sondeos (merge de track, de álbum y dos de colección); aquí se
// resuelve una vez por tema y el escaneo hace uno. Medido en prod (364k plays, 521
// merges de álbum, 358 de track): top albums all-time 800ms → 580ms, mismas filas.
//
// Es una tabla TEMP de cada conexión (cada worker la suya, en memoria por temp_store):
// una caché, no un dato. La fuente de verdad siguen siendo las reglas, y la frescura la
// decide catalog_versions, que suben triggers (legacy-ddl.ts) en cualquier escritura de
// esas reglas o del álbum de un tema, venga de una ruta o de un barrido. Los temas
// nuevos (cada play de algo nunca oído) no cambian el resto: se añaden por rowid.
// Dispersa: sólo los temas que difieren del catálogo (1.6k de 61k en prod), así que un
// tema sin fila es el del catálogo tal cual.
import { sql, type SQL } from 'drizzle-orm';
import { COLLECTION_ID_PREFIX } from '@sis/shared';
import { getDb } from '../connection.js';

type Db = ReturnType<typeof getDb>;

interface AxisState {
  user: number | null;
  catalog: number | null;
  maxRowid: number;
}

// por conexión: una WeakMap y no una variable de módulo, que los tests abren varias
const states = new WeakMap<Db, Map<number, AxisState>>();

function connectionStates(db: Db): Map<number, AxisState> {
  const existing = states.get(db);
  if (existing) return existing;
  // columnas con prefijo propio: un GROUP BY por alias (`eid`, `album_id`) resuelve antes
  // contra una columna de las tablas del FROM que contra el alias, y con `ax` en todos los
  // escaneos del eje álbum un nombre corriente agrupaba en silencio por la columna del mapa
  db.run(sql`CREATE TEMP TABLE IF NOT EXISTS user_track_axis (
    ax_user INTEGER NOT NULL,
    ax_track TEXT NOT NULL,
    ax_canon TEXT NOT NULL,
    ax_album TEXT,
    ax_merged TEXT,
    ax_eid TEXT,
    PRIMARY KEY (ax_user, ax_track)
  ) WITHOUT ROWID`);
  db.run(sql`CREATE INDEX IF NOT EXISTS temp.idx_user_track_axis_album ON user_track_axis(ax_user, ax_album)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS temp.idx_user_track_axis_eid ON user_track_axis(ax_user, ax_eid)`);
  const created = new Map<number, AxisState>();
  states.set(db, created);
  return created;
}

/** Filas del mapa para los temas de `source` (columnas `id`, `raw_album`). Una fila sólo
 *  si algo difiere del catálogo: el tema cuenta para otro, cambió de álbum (movido o
 *  mergeado) o lo sustituye una colección. Las precedencias son las de siempre: el tema
 *  suelto de una colección manda sobre la colección de su álbum, y las dos sobre el
 *  merge; el miembro álbum se busca por el id YA resuelto de merges. */
function insertRows(db: Db, userId: number, source: SQL): void {
  db.run(sql`
    INSERT OR REPLACE INTO user_track_axis (ax_user, ax_track, ax_canon, ax_album, ax_merged, ax_eid)
    SELECT ${userId}, r.id, r.canon, r.album, r.merged,
           COALESCE(${COLLECTION_ID_PREFIX} || acm_track.collection_id, ${COLLECTION_ID_PREFIX} || acm_album.collection_id, r.merged)
    FROM (
      SELECT b.id, b.raw_album, b.canon, b.album, COALESCE(mr_album.target_id, b.album) AS merged
      FROM (
        SELECT s.id, s.raw_album, COALESCE(mr_track.target_id, s.id) AS canon,
               COALESCE(tao.album_id, t.album_id) AS album
        FROM (${source}) s
        LEFT JOIN merge_rules mr_track ON mr_track.entity_type = 'track' AND mr_track.source_id = s.id AND mr_track.user_id = ${userId}
        LEFT JOIN tracks t ON t.spotify_id = COALESCE(mr_track.target_id, s.id)
        LEFT JOIN track_album_overrides tao ON tao.user_id = ${userId} AND tao.track_id = COALESCE(mr_track.target_id, s.id)
      ) b
      LEFT JOIN merge_rules mr_album ON mr_album.entity_type = 'album' AND mr_album.source_id = b.album AND mr_album.user_id = ${userId}
    ) r
    LEFT JOIN album_collection_members acm_track ON acm_track.user_id = ${userId}
      AND acm_track.member_type = 'track' AND acm_track.member_id = r.canon
    LEFT JOIN album_collection_members acm_album ON acm_album.user_id = ${userId}
      AND acm_album.member_type = 'album' AND acm_album.member_id = r.merged
    WHERE r.canon != r.id OR r.album IS NOT r.raw_album OR r.merged IS NOT r.raw_album
      OR acm_track.collection_id IS NOT NULL OR acm_album.collection_id IS NOT NULL`);
}

/** Deja al día el mapa de `userId` en la conexión de este hilo. Lo llaman los helpers del
 *  eje álbum al montar el SQL (helpers.ts), que corre en el mismo hilo que lo ejecuta.
 *  Coste: tres bajadas de índice si está fresco; si no, reconstruir al usuario (125ms
 *  para el de más reglas de prod, en el worker) o añadir los temas nuevos. */
export function ensureTrackAxis(userId: number): void {
  const db = getDb();
  const byUser = connectionStates(db);
  const now = db.get(sql`SELECT
    (SELECT version FROM catalog_versions WHERE user_id = ${userId}) AS user,
    (SELECT version FROM catalog_versions WHERE user_id = 0) AS catalog,
    (SELECT COALESCE(max(rowid), 0) FROM tracks) AS maxRowid`) as AxisState;
  const built = byUser.get(userId);

  if (built && built.user === now.user && built.catalog === now.catalog) {
    if (now.maxRowid > built.maxRowid) {
      insertRows(db, userId, sql`SELECT spotify_id AS id, album_id AS raw_album FROM tracks WHERE rowid > ${built.maxRowid}`);
      byUser.set(userId, now);
    }
    return;
  }

  // las versiones se leen ANTES de construir: una escritura a mitad sube la versión y
  // la siguiente llamada reconstruye, nunca al revés
  db.run(sql`DELETE FROM user_track_axis WHERE ax_user = ${userId}`);
  // los sources de merge que no están en tracks también cuentan: el eje los resolvía al
  // target aunque su fila ya no exista
  insertRows(db, userId, sql`
    SELECT spotify_id AS id, album_id AS raw_album FROM tracks
    UNION ALL
    SELECT source_id, NULL FROM merge_rules
    WHERE user_id = ${userId} AND entity_type = 'track' AND source_id NOT IN (SELECT spotify_id FROM tracks)`);
  byUser.set(userId, now);
}
