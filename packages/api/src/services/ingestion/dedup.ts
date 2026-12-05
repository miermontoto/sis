import { sql } from 'drizzle-orm';
import { getDb } from '../../db/connection.js';
import { dbReadBackground } from '../../db/read-pool.js';
import { SEARCH_INDEX_ENTITIES, CATALOG_SWEEP_TAG, type MergePlan } from '../../db/queries/sweeps.js';
import { reassignTrackRefs, reassignAlbumRefs } from './upsert.js';
import { DEDUP_WINDOW_S, MIN_PLAY_MS, TRACK_DEDUP_DURATION_TOLERANCE_MS } from '../../constants.js';
import { syntheticIdPredicate } from '../ids.js';
import { createLogger } from '../logger.js';

const logDedup = createLogger('dedup');
const logCleanup = createLogger('cleanup');

// los barridos más caros deciden QUÉ borrar en el pool (db/queries/sweeps.ts, clase
// background) y aquí sólo se escribe: el main thread no se congela mientras buscan
const PLAY_DELETE_BATCH = 500;

function deletePlays(ids: number[]): number {
  const db = getDb();
  for (let i = 0; i < ids.length; i += PLAY_DELETE_BATCH) {
    const batch = ids.slice(i, i + PLAY_DELETE_BATCH);
    db.run(sql`DELETE FROM listening_history WHERE id IN (${sql.join(batch.map(id => sql`${id}`), sql`, `)})`);
  }
  return ids.length;
}

// el plan se leyó en otro hilo y entre medias otro barrido pudo borrar alguna fila:
// re-apuntar plays a un canónico que ya no existe los dejaría huérfanos sin error
const rowsExist = (table: 'tracks' | 'albums', ids: string[]) =>
  (getDb().get(sql`SELECT count(*) AS n FROM ${sql.raw(table)} WHERE spotify_id IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)})`) as { n: number }).n === ids.length;

function applyMerges(kind: 'track' | 'album', plans: MergePlan[]): number {
  const db = getDb();
  const reassign = kind === 'track' ? reassignTrackRefs : reassignAlbumRefs;
  return plans.filter(({ canonical, dupes, name }) => {
    try {
      // reassign*Refs re-apunta historial/créditos/playlists al canónico y hereda la
      // evidencia isrc/mbid del duplicado antes de borrarlo
      const live = dupes.filter(d => rowsExist(kind === 'track' ? 'tracks' : 'albums', [canonical, d]));
      for (const dupe of live) reassign(db, dupe, canonical);
      return live.length > 0;
    } catch (err) {
      logDedup.error(`error deduplicando ${kind === 'track' ? '' : 'álbum '}"${name}":`, err);
      return false;
    }
  }).length;
}

// deduplicar tracks: unificar versiones del mismo tema (single, álbum, remaster)
// en un solo track canónico, re-apuntando listening_history y track_artists. La regla
// (isSameRecording, beatsCanonical) vive con el plan, en db/queries/sweeps.ts
export async function deduplicateTracks() {
  const plans = await dbReadBackground(CATALOG_SWEEP_TAG, 'planTrackDedup');
  if (plans.length === 0) return;
  logDedup.info(`${plans.length} grupos de tracks duplicados`);
  const merged = applyMerges('track', plans);
  if (merged > 0) logDedup.info(`${merged} grupos de tracks unificados`);
}

// deduplicar albums: unificar albums con el mismo nombre y artista
export async function deduplicateAlbums() {
  const plans = await dbReadBackground(CATALOG_SWEEP_TAG, 'planAlbumDedup');
  if (plans.length === 0) return;
  logDedup.info(`${plans.length} grupos de álbumes duplicados`);
  const merged = applyMerges('album', plans);
  if (merged > 0) logDedup.info(`${merged} grupos de álbumes unificados`);
}

// deduplicar "shells" de lanzamientos: spotify sirve el mismo lanzamiento como varias
// entidades álbum (audio + vídeo + variantes de mercado) con idéntico nombre/fecha/
// tipo/artista. la mayoría no tienen tracks ingestados —los plays se atribuyen a una
// sola entidad— así que deduplicateAlbums, que exige JOIN a tracks, no ve las vacías y
// quedan duplicadas en secciones y marcadores de lanzamiento. aquí se agrupan por
// (nombre, fecha, tipo, artist_ids) —clave que no depende de tener tracks— y se
// colapsan a un canónico. album_type va en la clave: cubre singles Y álbumes sin
// fusionar un single con el álbum homónimo del mismo día (lanzamientos distintos).
export function deduplicateAlbumShells() {
  const db = getDb();

  const groups = db.all(sql`
    SELECT LOWER(COALESCE(original_name, name)) as lname, release_date, album_type, artist_ids,
           GROUP_CONCAT(spotify_id) as ids, count(*) as cnt
    FROM albums
    WHERE spotify_id NOT LIKE 'import:%'
      AND spotify_id NOT LIKE 'local:%'
      AND spotify_id NOT LIKE 'collection:%'
      AND artist_ids IS NOT NULL
      -- exigir nombre y fecha reales: nombre vacío o fecha placeholder ('0000') son
      -- metadata basura que agruparía lanzamientos DISTINTOS solo por compartir huecos
      AND name IS NOT NULL AND name != ''
      AND release_date IS NOT NULL AND (release_date LIKE '19%' OR release_date LIKE '20%')
    GROUP BY lname, release_date, album_type, artist_ids
    HAVING cnt > 1
  `) as { lname: string; release_date: string; album_type: string | null; artist_ids: string; ids: string }[];

  if (groups.length === 0) return;
  logDedup.info(`${groups.length} grupos de lanzamientos duplicados`);

  let merged = 0;

  for (const group of groups) {
    const ids = group.ids.split(',');

    // canónico: preferir con tracks ingestados, luego con portada, luego más
    // total_tracks, y finalmente id menor (determinista)
    let best: { id: string; ntracks: number; imgScore: number; totalTracks: number } | null = null;
    for (const id of ids) {
      const row = db.get(sql`
        SELECT a.spotify_id,
               (SELECT count(*) FROM tracks t WHERE t.album_id = a.spotify_id) AS ntracks,
               CASE WHEN (a.image_url IS NOT NULL AND a.image_url != '')
                         OR EXISTS (SELECT 1 FROM album_covers ac WHERE ac.album_id = a.spotify_id)
                    THEN 0 ELSE 1 END AS img_score,
               COALESCE(a.total_tracks, 0) AS total_tracks
        FROM albums a WHERE a.spotify_id = ${id}
      `) as { spotify_id: string; ntracks: number; img_score: number; total_tracks: number } | undefined;
      if (!row) continue;
      if (!best
        || row.ntracks > best.ntracks
        || (row.ntracks === best.ntracks && row.img_score < best.imgScore)
        || (row.ntracks === best.ntracks && row.img_score === best.imgScore && row.total_tracks > best.totalTracks)
        || (row.ntracks === best.ntracks && row.img_score === best.imgScore && row.total_tracks === best.totalTracks && row.spotify_id < best.id)) {
        best = { id: row.spotify_id, ntracks: row.ntracks, imgScore: row.img_score, totalTracks: row.total_tracks };
      }
    }

    if (!best) continue;
    const canonical = best.id;
    const dupes = ids.filter(id => id !== canonical);
    if (dupes.length === 0) continue;

    try {
      for (const dupe of dupes) {
        reassignAlbumRefs(db, dupe, canonical);
      }
      merged++;
    } catch (err) {
      logDedup.error(`error deduplicando lanzamiento "${group.lname}":`, err);
    }
  }

  if (merged > 0) logDedup.info(`${merged} grupos de lanzamientos unificados`);
}

// shells de lanzamiento VACÍOS: la misma entidad duplicada de deduplicateAlbumShells,
// pero cuando spotify además discrepa en la fecha. "Hurry Up Tomorrow" existe como
// 6iyZdO… (2025-01-30) y 3Oxfa… (2025-01-31), y release_date forma parte de la clave de
// agrupación de allí, así que ese par no colapsa nunca. la fecha no puede salir de
// aquella clave sin fusionar lanzamientos distintos, pero cuando uno de los dos no tiene
// NINGÚN track ingestado no hay nada que preservar: una deluxe y su estándar tienen
// tracks las dos, un shell vacío es solo la otra cara del mismo disco. se colapsa sobre
// la hermana poblada del mismo nombre/tipo/artista, ignorando la fecha.
export function deduplicateEmptyAlbumShells() {
  const db = getDb();

  // una sola pasada plana sobre albums y el agrupado en JS. la forma natural —un
  // subquery correlado que busca la hermana poblada de cada shell— es O(n²): no hay
  // índice sobre LOWER(name), así que cada uno de los 2.3k shells vacíos escaneaba los
  // 26k álbumes enteros. 13s de main thread bloqueado contra los 60ms de esto.
  const keyed = db.all(sql`
    SELECT a.spotify_id AS id, a.name, LOWER(COALESCE(a.original_name, a.name)) AS lname, a.album_type AS atype, a.artist_ids AS aids,
           (SELECT COUNT(*) FROM tracks t WHERE t.album_id = a.spotify_id) AS ntracks
    FROM albums a
    WHERE a.spotify_id NOT LIKE 'import:%'
      AND a.spotify_id NOT LIKE 'local:%'
      -- un álbum lógico no tiene tracks por definición, que es justo lo que este
      -- barrido busca para absorber: sin la guarda, una colección llamada como un
      -- disco real (una "Trilogy") desaparecería dentro de él
      AND a.spotify_id NOT LIKE 'collection:%'
      -- mismas guardas que deduplicateAlbumShells: nombre vacío o artist_ids ausente son
      -- metadata basura que agruparía lanzamientos distintos solo por compartir huecos
      AND a.name IS NOT NULL AND a.name != ''
      AND a.artist_ids IS NOT NULL
  `) as { id: string; name: string; lname: string; atype: string | null; aids: string; ntracks: number }[];

  const groups = new Map<string, typeof keyed>();
  for (const a of keyed) {
    const key = `${a.lname}\u0000${a.atype ?? ''}\u0000${a.aids}`;
    groups.set(key, [...(groups.get(key) ?? []), a]);
  }

  // dentro de cada grupo, la hermana poblada con más tracks absorbe a las vacías
  const pairs = [...groups.values()].flatMap(group => {
    const populated = group.filter(a => a.ntracks > 0)
      .sort((a, b) => b.ntracks - a.ntracks || a.id.localeCompare(b.id))[0];
    return populated ? group.filter(a => a.ntracks === 0).map(empty => ({ empty, populated })) : [];
  });

  if (pairs.length === 0) return;
  logDedup.info(`${pairs.length} shells de lanzamiento vacíos con hermana poblada`);

  let merged = 0;
  for (const { empty, populated } of pairs) {
    try {
      reassignAlbumRefs(db, empty.id, populated.id);
      merged++;
    } catch (err) {
      logDedup.error(`error absorbiendo shell vacío "${empty.name}":`, err);
    }
  }

  if (merged > 0) logDedup.info(`${merged} shells vacíos absorbidos`);
}

// deduplicar albums y tracks sintéticos entre sí (no mezclar con Spotify)
export function deduplicateLocalAlbums() {
  const db = getDb();

  // agrupar álbumes SINTÉTICOS (local: e import:) con mismo nombre y artista. Antes
  // sólo miraba local:%, y como los dos caminos acuñan el álbum con el mismo hash y
  // distinto prefijo, el mismo disco vivía partido en dos (ver syntheticIdPredicate)
  const groups = db.all(sql`
    SELECT LOWER(COALESCE(al.original_name, al.name)) as album_name,
           MIN(ta.artist_id) as artist_id,
           GROUP_CONCAT(DISTINCT al.spotify_id) as ids,
           count(DISTINCT al.spotify_id) as cnt
    FROM albums al
    JOIN tracks t ON t.album_id = al.spotify_id
    JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.position = 0
    WHERE ${syntheticIdPredicate('al.spotify_id')}
    GROUP BY album_name, ta.artist_id
    HAVING cnt > 1
  `) as { album_name: string; artist_id: string | null; ids: string }[];

  if (groups.length === 0) return;
  logDedup.info(`${groups.length} grupos de álbumes sintéticos duplicados`);

  let merged = 0;
  for (const group of groups) {
    const ids = group.ids.split(',');
    // canónico: el que tenga más tracks; a igualdad, el import: (ver syntheticPreference)
    let best: { id: string; trackCount: number } | null = null;
    for (const id of ids) {
      const row = db.get(sql`
        SELECT count(*) as cnt FROM tracks WHERE album_id = ${id}
      `) as { cnt: number };
      const beats = !best || row.cnt > best.trackCount
        || (row.cnt === best.trackCount && id.startsWith('import:') && !best.id.startsWith('import:'));
      if (beats) best = { id, trackCount: row.cnt };
    }
    if (!best) continue;
    const canonical = best.id;
    const dupes = ids.filter(id => id !== canonical);
    if (dupes.length === 0) continue;

    try {
      for (const dupe of dupes) {
        // mover tracks al álbum canónico, deduplicando por nombre
        const dupeTracks = db.all(sql`
          SELECT spotify_id, LOWER(COALESCE(original_name, name)) as lname, duration_ms FROM tracks WHERE album_id = ${dupe}
        `) as { spotify_id: string; lname: string; duration_ms: number }[];

        for (const dt of dupeTracks) {
          // mismo título dentro del mismo álbum todavía puede ser otra grabación (una
          // reprise, un corte alternativo): sin el guard de duración, "Kitchen Sink" de
          // 334s se comía la de 331s. Si no cuadra, el track se mueve pero no se fusiona
          const existing = db.get(sql`
            SELECT spotify_id FROM tracks
            WHERE album_id = ${canonical} AND LOWER(COALESCE(original_name, name)) = ${dt.lname}
              AND (duration_ms <= 0 OR ${dt.duration_ms} <= 0
                   OR ABS(duration_ms - ${dt.duration_ms}) <= ${TRACK_DEDUP_DURATION_TOLERANCE_MS})
          `) as { spotify_id: string } | undefined;

          if (existing) {
            // track duplicado: mover history/créditos/playlists y eliminar
            reassignTrackRefs(db, dt.spotify_id, existing.spotify_id);
          } else {
            // track único: mover al álbum canónico
            db.run(sql`UPDATE tracks SET album_id = ${canonical} WHERE spotify_id = ${dt.spotify_id}`);
          }
        }
        reassignAlbumRefs(db, dupe, canonical);
      }
      merged++;
    } catch (err) {
      logDedup.error(`error deduplicando álbum local "${group.album_name}":`, err);
    }
  }

  if (merged > 0) logDedup.info(`${merged} grupos de álbumes sintéticos unificados`);
}

// deduplicar tracks SINTÉTICOS entre sí, cuando viven en álbumes distintos y por eso
// deduplicateLocalAlbums no los ve (el mismo tema en el álbum real y en su gemelo local).
// Nunca toca ids de spotify: fusionar un sintético dentro de un track real es lo que
// vació álbumes local: en agosto de 2026, y para import: → real ya está mergeImportTracks.
//
// La clave es nombre + artista de posición 0 + NOMBRE DEL ÁLBUM + duración ±tolerancia.
// El álbum no es opcional: sin él la clave se come grabaciones distintas que comparten
// título ("Kitchen Sink" de *Regional At Best* 334s contra la de *Vessel* 331s,
// "Shy Away / I'm Not Okay (Live)" de *Hometown Show* 247s contra la de 242s).
export function deduplicateSyntheticTracks() {
  const db = getDb();

  const rows = db.all(sql`
    SELECT t.spotify_id, t.name, t.duration_ms,
           LOWER(COALESCE(t.original_name, t.name)) as lname,
           LOWER(COALESCE(al.original_name, al.name, '')) as lalbum,
           (SELECT MIN(artist_id) FROM track_artists WHERE track_id = t.spotify_id AND position = 0) as artist_id,
           COALESCE((SELECT count(*) FROM listening_history WHERE track_id = t.spotify_id), 0) as play_count
    FROM tracks t
    LEFT JOIN albums al ON al.spotify_id = t.album_id
    WHERE ${syntheticIdPredicate('t.spotify_id')} AND t.duration_ms > 0
  `) as { spotify_id: string; name: string; duration_ms: number; lname: string; lalbum: string; artist_id: string | null; play_count: number }[];

  // agrupar en JS: el GROUP BY equivalente necesita el nombre del álbum unido, y son
  // ~1.5k filas sintéticas contra 46k tracks (un subquery correlado aquí sería O(n²))
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.artist_id) continue;
    const key = `${row.lname}\0${row.artist_id}\0${row.lalbum}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  let merged = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // canónico: import: antes que local:, luego más plays (ver syntheticPreference)
    const [canonical, ...rest] = [...group].sort((a, b) =>
      Number(b.spotify_id.startsWith('import:')) - Number(a.spotify_id.startsWith('import:'))
      || b.play_count - a.play_count
      || a.spotify_id.localeCompare(b.spotify_id));
    // la tolerancia no es transitiva: se compara contra el canónico, no en cadena
    const dupes = rest.filter(t => Math.abs(t.duration_ms - canonical.duration_ms) <= TRACK_DEDUP_DURATION_TOLERANCE_MS);
    if (dupes.length === 0) continue;

    try {
      for (const dupe of dupes) reassignTrackRefs(db, dupe.spotify_id, canonical.spotify_id);
      merged++;
    } catch (err) {
      logDedup.error(`error deduplicando sintético "${canonical.name}":`, err);
    }
  }

  if (merged > 0) logDedup.info(`${merged} grupos de tracks sintéticos unificados`);
}

// plays duplicados del mismo track (±DEDUP_WINDOW_S): ver planDuplicatePlays
export async function cleanDuplicatePlays() {
  const n = deletePlays(await dbReadBackground(CATALOG_SWEEP_TAG, 'planDuplicatePlays'));
  if (n > 0) logCleanup.info(`eliminados ${n} plays duplicados (±${DEDUP_WINDOW_S}s)`);
}

// el mismo play como entrada Basic y Extended del export: ver planBasicExtendedDuplicates
export async function cleanBasicExtendedDuplicates() {
  const n = deletePlays(await dbReadBackground(CATALOG_SWEEP_TAG, 'planBasicExtendedDuplicates'));
  if (n > 0) logCleanup.info(`eliminados ${n} duplicados Basic/Extended`);
}

// el mismo play importado dos veces en filas de track distintas: el nombre sólo acota y
// decide el reloj (ver planCrossTrackDuplicates, que carga el historial entero)
export async function cleanCrossTrackDuplicates() {
  const n = deletePlays(await dbReadBackground(CATALOG_SWEEP_TAG, 'planCrossTrackDuplicates'));
  if (n > 0) logCleanup.info(`eliminados ${n} plays duplicados entre filas de track distintas`);
}

// las que marcan el arranque por PROTOCOLO (lo manda el cliente): las únicas que
// cleanStartEndTwins puede dar por gemelas de un play de spotify
const SCROBBLE_SOURCES = ['lastfm', 'listenbrainz'];

// el mismo play registrado por dos fuentes de semántica OPUESTA: el scrobble (last.fm,
// listenbrainz) marca el arranque y spotify el final, así que las dos filas
// del MISMO track quedan a una duración de distancia. cleanDuplicatePlays mira
// ±DEDUP_WINDOW_S y no llega, cleanBasicExtendedDuplicates exige la duración medida del
// gemelo (el poll de recently-played no la trae) y cleanCrossTrackDuplicates sólo cruza
// tracks distintos. La prueba es el reloj: el arranque de la fila de spotify (su marca
// menos lo que sonó, o el track entero si no se midió) cae a START_END_TWIN_TOLERANCE_S
// del scrobble. Dos escuchas del mismo tema no arrancan a la vez, y un replay seguido
// queda una duración entera más allá. Se borra el scrobble: spotify trae el id real, la
// marca de fin y a veces la duración medida. Sólo se cruzan filas cuya marca se sabe: el
// scrobble por protocolo y, del otro lado, recently-played (id real de spotify) o el import
// antiguo (NULL). Una fila 'spotify' sobre un id sintético es un archivo local que
// insertLocalPlay marca al arranque, un scrobble a mano también, e 'import' mezcla las dos
// semánticas: con cualquiera de ellas un replay seguido parecería un gemelo y se borraría
// un play real. Los CROSS JOIN fijan el plan: arrancando por
// b el planner recorría el historial entero (40s medidos contra 48ms anclando en a y
// acotando b por played_at sobre idx_lh_user_track_played_at).
const START_END_TWIN_TOLERANCE_S = 15;

export function cleanStartEndTwins() {
  const db = getDb();
  const scrobbles = sql.join(SCROBBLE_SOURCES.map(s => sql`${s}`), sql`, `);
  const tolerance = sql.raw(String(START_END_TWIN_TOLERANCE_S));
  const toDelete = db.all(sql`
    SELECT DISTINCT a.id
    FROM listening_history a
    CROSS JOIN tracks t ON t.spotify_id = a.track_id
    CROSS JOIN listening_history b ON b.user_id = a.user_id AND b.track_id = a.track_id
      AND b.played_at > a.played_at
      AND b.played_at <= strftime('%Y-%m-%dT%H:%M:%fZ', a.played_at, '+' || (t.duration_ms / 1000 + ${tolerance}) || ' seconds')
    WHERE a.source IN (${scrobbles})
      AND (b.source IS NULL OR (b.source = 'spotify' AND NOT ${syntheticIdPredicate('b.track_id')}))
      AND COALESCE(b.duration_played_ms, t.duration_ms) > 0
      AND abs(
        strftime('%s', a.played_at)
        - (strftime('%s', b.played_at) - COALESCE(b.duration_played_ms, t.duration_ms) / 1000.0)
      ) <= ${tolerance}
  `) as { id: number }[];

  if (toDelete.length === 0) return;
  logCleanup.info(`eliminados ${deletePlays(toDelete.map(r => r.id))} scrobbles gemelos de un play de spotify (inicio/fin)`);
}

// ventana de tolerancia al comparar el hueco entre plays con la duración del track
const FULL_PLAY_TOLERANCE_S = 15;

// reparar duraciones fantasma: hasta el arreglo de la extrapolación en polling, un
// track cubierto por un solo poll de currently-playing se guardaba con el progreso
// que tenía al detectarlo, no con el final. se detectan porque el hueco respecto al
// play anterior del usuario coincide con la duración COMPLETA del track: sonó entero,
// así que la duración guardada (<MIN_PLAY_MS) es un artefacto de medición.
// se pone a NULL en vez de borrar la fila: playDuration() hace COALESCE a la duración
// del track, que es justo lo que se escuchó. idempotente (tras pasar ya no casan).
export function cleanStaleShortDurations() {
  const db = getDb();
  const toNull = db.all(sql`
    SELECT lh.id
    FROM listening_history lh
    JOIN tracks t ON t.spotify_id = lh.track_id
    WHERE lh.duration_played_ms IS NOT NULL
      AND lh.duration_played_ms < ${MIN_PLAY_MS}
      AND t.duration_ms > 0
      AND abs(
        (strftime('%s', lh.played_at) - (
          SELECT strftime('%s', p.played_at) FROM listening_history p
          WHERE p.user_id = lh.user_id AND p.played_at < lh.played_at
          ORDER BY p.played_at DESC LIMIT 1
        )) - t.duration_ms / 1000.0
      ) < ${FULL_PLAY_TOLERANCE_S}
  `) as { id: number }[];

  if (toNull.length === 0) return;

  const ids = toNull.map(r => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    db.run(sql`UPDATE listening_history SET duration_played_ms = NULL WHERE id IN (${sql.join(batch.map(id => sql`${id}`), sql`, `)})`);
  }
  logCleanup.info(`${ids.length} duraciones fantasma (<${MIN_PLAY_MS / 1000}s en plays completos) puestas a NULL`);
}

// limpiar del índice FTS las entradas de entidades ya borradas. no se hace dentro de
// reassignTrackRefs/reassignAlbumRefs porque entity_id es UNINDEXED en la tabla fts5:
// un DELETE sin MATCH la recorre entera (24ms sobre 89k filas), y por merge eso convertía
// un barrido de 400 duplicados en 10s de main thread bloqueado. batched sale a una sola
// pasada por ciclo, y encontrarlas corre en el pool: aquí se borra por rowid. la búsqueda
// parte de la tabla de la entidad, así que una entrada huérfana nunca se vio: esto es
// higiene, no un bug de cara al usuario.
export async function pruneOrphanSearchIndex() {
  const rowids = await dbReadBackground(CATALOG_SWEEP_TAG, 'planOrphanSearchIndex');
  if (rowids.length === 0) return;
  const db = getDb();
  // la condición se repite al borrar: un rowid liberado entre medias puede ser ya de otra entrada
  const ids = sql.join(rowids.map(id => sql`${id}`), sql`, `);
  const removed = SEARCH_INDEX_ENTITIES.reduce((n, { type, table, id }) => n + db.run(sql`
    DELETE FROM search_index WHERE rowid IN (${ids}) AND entity_type = ${type}
      AND entity_id NOT IN (SELECT ${sql.raw(id)} FROM ${sql.raw(table)})
  `).changes, 0);

  if (removed > 0) logDedup.info(`${removed} entradas huérfanas purgadas del índice FTS`);
}
