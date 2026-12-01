import { sql, type SQL } from 'drizzle-orm';
import { getDb } from '../../db/connection.js';
import { DEDUP_WINDOW_S, reassignTrackRefs, reassignAlbumRefs } from './upsert.js';
import { MIN_PLAY_MS, TRACK_DEDUP_DURATION_TOLERANCE_MS, PLAY_OVERLAP_PROOF_S, CROSS_TRACK_TWIN_RADIUS_S, BASIC_EXTENDED_WINDOW_S } from '../../constants.js';
import { syntheticIdPredicate } from '../ids.js';
import { createLogger } from '../logger.js';

const logDedup = createLogger('dedup');
const logCleanup = createLogger('cleanup');

interface TrackCandidate {
  spotify_id: string;
  is_merge_target: number;
  type_score: number;
  play_count: number;
  duration_ms: number;
  isrc: string | null;
}

// nombre + artista de posición 0 es la señal de identidad MÁS FLOJA que maneja el
// proyecto, y aquí cuelga del merge más destructivo (borra la fila). Sin este guard
// cualquier otra versión del mismo título se comía a la del álbum: el single de
// "Runaway" (50HCj9kEXIonBwRLXFWCr8, 5:39, isrc USUM71024424) desapareció dentro del
// corte de MBDTF (3DK6m7It6Pw857FcQftMds, 9:07, isrc USUM71027402) con sus 73 plays,
// y lo mismo con TRON: Legacy vs TRON: Legacy Reconfigured, o los skits de Eminem en
// su versión limpia. Se pide lo mismo que mergeDuplicateTracksByIsrc, que ya era
// estricto con una señal MÁS fuerte: duración dentro de tolerancia contra el canónico
// (no en cadena, la tolerancia no es transitiva) y, si ambos tienen isrc y difieren,
// son dos grabaciones registradas distintas y no se tocan. Duración desconocida
// (<= 0, pendiente de enrichment) se aplaza al siguiente ciclo en vez de mergear a
// ciegas, que es justo como se colaban estos.
const isSameRecording = (dupe: TrackCandidate, canonical: TrackCandidate) => {
  if (dupe.duration_ms <= 0 || canonical.duration_ms <= 0) return false;
  if (Math.abs(dupe.duration_ms - canonical.duration_ms) > TRACK_DEDUP_DURATION_TOLERANCE_MS) return false;
  return !(dupe.isrc && canonical.isrc && dupe.isrc !== canonical.isrc);
};

// orden de preferencia del canónico entre duplicados de un mismo tema, igual que el
// canonicalFirst de la UI de admin. is_merge_target va primero porque las merge rules
// son un merge *lógico* y no mueven plays al canónico que eligió el usuario: desempatar
// por play_count elegía justo el otro lado y borraba ese canónico, dejando la regla
// apuntando a un id inexistente (invisible en la UI y bloqueando volver a mergear)
const beatsCanonical = (a: TrackCandidate, b: TrackCandidate) =>
  a.is_merge_target !== b.is_merge_target ? a.is_merge_target > b.is_merge_target
    : a.type_score !== b.type_score ? a.type_score < b.type_score
      : a.play_count > b.play_count;
// deduplicar tracks: unificar versiones del mismo tema (single, álbum, remaster)
// en un solo track canónico, re-apuntando listening_history y track_artists
export function deduplicateTracks() {
  const db = getDb();

  const groups = db.all(sql`
    SELECT LOWER(COALESCE(t.original_name, t.name)) as track_name,
           (SELECT MIN(artist_id) FROM track_artists WHERE track_id = t.spotify_id AND position = 0) as artist_id,
           GROUP_CONCAT(t.spotify_id) as ids
    FROM tracks t
    WHERE t.spotify_id NOT LIKE 'import:%'
      AND t.spotify_id NOT LIKE 'local:%'
    GROUP BY track_name, artist_id
    HAVING count(*) > 1
  `) as { track_name: string; artist_id: string | null; ids: string }[];

  if (groups.length === 0) return;
  logDedup.info(`${groups.length} grupos de tracks duplicados`);

  let merged = 0;

  for (const group of groups) {
    if (!group.artist_id) continue;
    const ids = group.ids.split(',');

    // elegir canónico: preferir el que el usuario ya marcó como target, luego album >
    // single, luego más plays (ver beatsCanonical).
    // `is_merge_target` NO filtra por usuario a propósito: el merge físico borra la fila
    // para todos, así que la pregunta es si el track es canónico para ALGUIEN. Filtrar
    // por el usuario del barrido escogería como víctima el canónico de otro.
    const candidates: TrackCandidate[] = [];
    let best: TrackCandidate | null = null;
    for (const id of ids) {
      const row = db.get(sql`
        SELECT t.spotify_id, t.duration_ms, t.isrc,
               EXISTS(SELECT 1 FROM merge_rules
                 WHERE entity_type = 'track' AND target_id = t.spotify_id) as is_merge_target,
               CASE WHEN a.album_type = 'album' THEN 0 WHEN a.album_type IS NULL THEN 1
                    WHEN a.album_type = 'compilation' THEN 2 ELSE 3 END as type_score,
               COALESCE((SELECT count(*) FROM listening_history WHERE track_id = t.spotify_id), 0) as play_count
        FROM tracks t
        LEFT JOIN albums a ON a.spotify_id = t.album_id
        WHERE t.spotify_id = ${id}
      `) as TrackCandidate | undefined;
      if (!row) continue;
      candidates.push(row);
      if (!best || beatsCanonical(row, best)) best = row;
    }

    if (!best) continue;
    const canonical = best;
    // mismo título y mismo artista NO es la misma grabación: sólo se absorbe lo que
    // además cuadra en duración e isrc (ver isSameRecording)
    const dupes = candidates.filter(c => c.spotify_id !== canonical.spotify_id && isSameRecording(c, canonical));
    if (dupes.length === 0) continue;

    try {
      // reassignTrackRefs re-apunta historial/créditos/playlists al canónico y
      // hereda la evidencia isrc/mbid del duplicado antes de borrarlo
      for (const dupe of dupes) {
        reassignTrackRefs(db, dupe.spotify_id, canonical.spotify_id);
      }
      merged++;
    } catch (err) {
      logDedup.error(`error deduplicando "${group.track_name}":`, err);
    }
  }

  if (merged > 0) logDedup.info(`${merged} grupos de tracks unificados`);
}

// deduplicar albums: unificar albums con el mismo nombre y artista
export function deduplicateAlbums() {
  const db = getDb();

  const groups = db.all(sql`
    SELECT LOWER(COALESCE(al.original_name, al.name)) as album_name,
           MIN(ta.artist_id) as artist_id,
           GROUP_CONCAT(DISTINCT al.spotify_id) as ids,
           count(DISTINCT al.spotify_id) as cnt
    FROM albums al
    JOIN tracks t ON t.album_id = al.spotify_id
    JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.position = 0
    WHERE al.spotify_id NOT LIKE 'import:%'
      AND al.spotify_id NOT LIKE 'local:%'
      -- un álbum lógico no es un lanzamiento que reconciliar (ver collections.ts):
      -- hoy además no tiene tracks, pero la guarda no depende de eso
      AND al.spotify_id NOT LIKE 'collection:%'
    GROUP BY album_name, ta.artist_id
    HAVING cnt > 1
  `) as { album_name: string; artist_id: string | null; ids: string }[];

  if (groups.length === 0) return;
  logDedup.info(`${groups.length} grupos de álbumes duplicados`);

  let merged = 0;

  for (const group of groups) {
    const ids = group.ids.split(',');

    // elegir canónico: preferir con imagen, album > single, más tracks
    let best: { id: string; imgScore: number; typeScore: number; tracks: number } | null = null;
    for (const id of ids) {
      const row = db.get(sql`
        SELECT al.spotify_id,
               CASE WHEN al.image_url IS NOT NULL AND al.image_url != '' THEN 0 ELSE 1 END as img_score,
               CASE WHEN al.album_type = 'album' THEN 0 WHEN al.album_type IS NULL THEN 1
                    WHEN al.album_type = 'compilation' THEN 2 ELSE 3 END as type_score,
               COALESCE(al.total_tracks, 0) as total_tracks
        FROM albums al WHERE al.spotify_id = ${id}
      `) as { spotify_id: string; img_score: number; type_score: number; total_tracks: number } | undefined;
      if (!row) continue;
      if (!best
        || row.img_score < best.imgScore
        || (row.img_score === best.imgScore && row.type_score < best.typeScore)
        || (row.img_score === best.imgScore && row.type_score === best.typeScore && row.total_tracks > best.tracks)) {
        best = { id: row.spotify_id, imgScore: row.img_score, typeScore: row.type_score, tracks: row.total_tracks };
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
      logDedup.error(`error deduplicando álbum "${group.album_name}":`, err);
    }
  }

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

// margen de la banda sargable de played_at sobre la ventana exacta: strftime('%s')
// trunca la fracción de segundo de cada lado, así que la diferencia real puede pasar la
// ventana en casi 1s y la banda debe contenerla siempre
const PLAY_BAND_MARGIN_S = 2;

// banda [desde, hasta] en el formato de played_at (ISO con Z, con o sin milisegundos) para
// comparar como texto: así el join va por idx (user_id, track_id, played_at) en vez de
// evaluar la condición exacta sobre cada par de plays del mismo tema (O(n²) por tema)
const playBandFrom = (col: SQL, offsetS: SQL) => sql`strftime('%Y-%m-%dT%H:%M:%S', ${col}, ${offsetS})`;
const playBandTo = (col: SQL, offsetS: SQL) => sql`strftime('%Y-%m-%dT%H:%M:%SZ', ${col}, ${offsetS})`;

export function cleanDuplicatePlays() {
  const db = getDb();
  // encontrar el ID a eliminar en cada par de duplicados (mismo track, ±DEDUP_WINDOW_S)
  // conservar el que tenga duración; si ambos iguales, conservar el más antiguo (id menor).
  // la banda sólo acota (contiene la ventana con margen): decide la condición exacta de
  // siempre, y el resultado es el mismo fila a fila (20s → 0.9s sobre prod)
  const band = DEDUP_WINDOW_S + PLAY_BAND_MARGIN_S;
  const toDelete = db.all(sql`
    SELECT CASE
      WHEN a.duration_played_ms IS NOT NULL AND b.duration_played_ms IS NULL THEN b.id
      WHEN b.duration_played_ms IS NOT NULL AND a.duration_played_ms IS NULL THEN a.id
      ELSE b.id
    END as id
    FROM listening_history a
    JOIN listening_history b ON a.user_id = b.user_id AND a.track_id = b.track_id AND a.id < b.id
      AND b.played_at >= ${playBandFrom(sql`a.played_at`, sql`${`-${band} seconds`}`)}
      AND b.played_at <= ${playBandTo(sql`a.played_at`, sql`${`+${band} seconds`}`)}
    WHERE abs(strftime('%s', a.played_at) - strftime('%s', b.played_at)) <= ${DEDUP_WINDOW_S}
  `) as { id: number }[];

  if (toDelete.length === 0) return;

  const ids = toDelete.map(r => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    db.run(sql`DELETE FROM listening_history WHERE id IN (${sql.join(batch.map(id => sql`${id}`), sql`, `)})`);
  }
  logCleanup.info(`eliminados ${ids.length} plays duplicados (±${DEDUP_WINDOW_S}s)`);
}

// eliminar duplicados Basic/Extended: el mismo play aparece como entrada Basic (sin
// duración, timestamp = inicio) y Extended (con duración, timestamp = fin). Se detectan
// porque el inicio de la Extended (played_at − ms_played reproducidos) coincide (±15s)
// con el played_at de la Basic. Usar la duración REALMENTE reproducida (no la del track)
// captura también reproducciones parciales que el criterio antiguo (±duración del track)
// dejaba fuera.
export function cleanBasicExtendedDuplicates() {
  const db = getDb();
  // se recorre desde la Extended (b, con duración) y la Basic se busca por índice en la
  // banda alrededor de su inicio (b.played_at − duración); el CROSS JOIN fija ese orden.
  // la condición exacta es la de siempre (3.7s → 1s sobre prod, mismas filas)
  const band = BASIC_EXTENDED_WINDOW_S + PLAY_BAND_MARGIN_S;
  const startOffset = (sign: 1 | -1) => sql`printf('%.3f seconds', -b.duration_played_ms / 1000.0 + ${sign * band})`;
  const toDelete = db.all(sql`
    SELECT a.id
    FROM listening_history b
    CROSS JOIN listening_history a ON a.user_id = b.user_id AND a.track_id = b.track_id AND a.id != b.id
      AND a.played_at >= ${playBandFrom(sql`b.played_at`, startOffset(-1))}
      AND a.played_at <= ${playBandTo(sql`b.played_at`, startOffset(1))}
    WHERE a.duration_played_ms IS NULL
      AND b.duration_played_ms IS NOT NULL
      AND abs(
        strftime('%s', a.played_at)
        - (strftime('%s', b.played_at) - b.duration_played_ms / 1000.0)
      ) <= ${BASIC_EXTENDED_WINDOW_S}
  `) as { id: number }[];

  if (toDelete.length === 0) return;

  const ids = [...new Set(toDelete.map(r => r.id))];
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    db.run(sql`DELETE FROM listening_history WHERE id IN (${sql.join(batch.map(id => sql`${id}`), sql`, `)})`);
  }
  logCleanup.info(`eliminados ${ids.length} duplicados Basic/Extended`);
}

// nombre base sin los calificativos de edición que Spotify cuelga del título ("- Live",
// "(Remastered 2011)", "(feat. X)"). Mismo criterio que el matcher de setlists: sólo vale
// como señal de APOYO, nunca como prueba por sí solo.
const playBaseName = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\s*[([][^)\]]*[)\]]\s*$/g, '').replace(/\s+-\s+.*$/, '').replace(/\s+/g, ' ').trim();

// El mismo play importado dos veces cuando cada entrada del export resolvió a una FILA
// DISTINTA: el export Basic trae el título pelado y el Extended el de la edición real,
// así que "Enter Sandman" (estudio) y "Enter Sandman - Live" (S&M2) se llevan una copia
// cada uno. cleanDuplicatePlays y cleanBasicExtendedDuplicates no los ven porque las dos
// cruzan por track_id idéntico, y por eso sobrevivían a todos los barridos.
//
// Borrar por parecido de nombre sería la operación más destructiva del proyecto (ver
// deduplicateTracks), así que el nombre NO decide: sólo acota. Quien decide es el reloj,
// por dos vías independientes, y basta con una:
//
//   1. MISMO INSTANTE. Dos filas del mismo tema a menos de 2s no pueden ser escuchas
//      distintas: no se arrancan dos reproducciones a la vez. No depende de ninguna
//      interpretación de la marca de tiempo, así que es la prueba más fuerte que hay.
//   2. SOLAPE. La fila sin medición, si fuese real, ocuparía su ventana; si ésta pisa
//      PLAY_OVERLAP_PROOF_S segundos la de un play MEDIDO, las dos no pudieron sonar a la vez.
//
// Ojo con la ventana: `played_at` NO significa lo mismo en todas las fuentes. Medido sobre
// el historial (pares consecutivos con duración en los dos), las filas `spotify` y las del
// import antiguo (source NULL) marcan el FIN —183.339 pares contra 1.314—, pero las
// etiquetadas `source='import'` marcan el INICIO —85 contra 6—. Asumir el fin para todas
// invalidaba la prueba en 24 filas del barrido de 2026-09-16 (que se sostenían igual por la
// vía 1). `playWindow` es quien lo resuelve: no vuelvas a asumir una única semántica.
// fuentes cuyo `played_at` es el INICIO del play: 'import' (medido, 85 contra 6; es mixta:
// son sobre todo plays locales retroetiquetados, y un export de spotify subido por
// /api/import marca el fin), los scrobbles de last.fm (el `uts` de la api es el arranque:
// en prod, 8 de 8 gemelos con spotify caen justo una duración por detrás), los listens de
// listenbrainz (el spec y los clientes, web scrobbler y pano, mandan el arranque) y los
// scrobbles a mano ('manual'). 'spotify' marca el FIN en los plays de recently-played,
// pero insertLocalPlay (archivos locales) la escribe al arranque; el import antiguo,
// source NULL, marca el FIN
const START_STAMPED_SOURCES = new Set(['import', 'lastfm', 'listenbrainz', 'manual']);
// las que marcan el arranque por PROTOCOLO (lo manda el cliente): las únicas que
// cleanStartEndTwins puede dar por gemelas de un play de spotify
const SCROBBLE_SOURCES = ['lastfm', 'listenbrainz'];

// ventana [inicio, fin] que ocupó un play según la semántica de su fuente. Medido, no
// supuesto: ver el comentario de cleanCrossTrackDuplicates.
function playWindow(ts: number, durationS: number, source: string | null): [number, number] {
  return source && START_STAMPED_SOURCES.has(source) ? [ts, ts + durationS] : [ts - durationS, ts];
}

export function cleanCrossTrackDuplicates() {
  const db = getDb();

  const trackMeta = new Map<string, { base: string; artist: string | null; durMs: number }>();
  for (const t of db.all(sql`
    SELECT t.spotify_id, COALESCE(t.original_name, t.name) AS name, t.duration_ms,
           (SELECT ta.artist_id FROM track_artists ta WHERE ta.track_id = t.spotify_id AND ta.position = 0 LIMIT 1) AS artist_id
    FROM tracks t
  `) as { spotify_id: string; name: string; duration_ms: number | null; artist_id: string | null }[]) {
    trackMeta.set(t.spotify_id, { base: playBaseName(t.name ?? ''), artist: t.artist_id, durMs: t.duration_ms ?? 0 });
  }

  const rows = db.all(sql`
    SELECT id, user_id, track_id, played_at, duration_played_ms, source,
           CAST(strftime('%s', played_at) AS INTEGER) AS ts
    FROM listening_history ORDER BY user_id, played_at
  `) as { id: number; user_id: number; track_id: string; played_at: string; duration_played_ms: number | null; source: string | null; ts: number }[];

  // ventana de vecinos: los plays van ordenados por tiempo, así que basta mirar hacia los
  // lados hasta salirse del radio. Sin este corte sería un self-join O(n²) sobre 370k filas
  const doomed: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const a = rows[i];
    if (a.duration_played_ms !== null) continue;
    const am = trackMeta.get(a.track_id);
    if (!am || !am.artist || am.durMs <= 0) continue;
    const aWin = playWindow(a.ts, am.durMs / 1000, a.source);

    let overlapped = false, twinInstant = false, twinOffset = false;
    for (let dir = -1; dir <= 1; dir += 2) {
      for (let j = i + dir; j >= 0 && j < rows.length; j += dir) {
        const b = rows[j];
        if (b.user_id !== a.user_id || Math.abs(b.ts - a.ts) > CROSS_TRACK_TWIN_RADIUS_S) break;
        if (b.duration_played_ms === null || b.id === a.id) continue;
        const bWin = playWindow(b.ts, b.duration_played_ms / 1000, b.source);
        if (Math.min(aWin[1], bWin[1]) - Math.max(aWin[0], bWin[0]) >= PLAY_OVERLAP_PROOF_S) overlapped = true;
        if (b.track_id !== a.track_id) {
          const bm = trackMeta.get(b.track_id);
          if (bm && bm.artist === am.artist && bm.base === am.base) {
            if (Math.abs(b.ts - a.ts) <= 2) twinInstant = true;
            // la fila Basic justo una duración del gemelo por delante
            else if (b.ts > a.ts && Math.abs((b.ts - a.ts) - b.duration_played_ms / 1000) <= 3) twinOffset = true;
          }
        }
        if (twinInstant && overlapped) break;
      }
      if (twinInstant && overlapped) break;
    }
    if (twinInstant || (twinOffset && overlapped)) doomed.push(a.id);
  }

  if (doomed.length === 0) return;

  for (let i = 0; i < doomed.length; i += 500) {
    const batch = doomed.slice(i, i + 500);
    db.run(sql`DELETE FROM listening_history WHERE id IN (${sql.join(batch.map(id => sql`${id}`), sql`, `)})`);
  }
  logCleanup.info(`eliminados ${doomed.length} plays duplicados entre filas de track distintas`);
}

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

  const ids = toDelete.map(r => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    db.run(sql`DELETE FROM listening_history WHERE id IN (${sql.join(batch.map(id => sql`${id}`), sql`, `)})`);
  }
  logCleanup.info(`eliminados ${ids.length} scrobbles gemelos de un play de spotify (inicio/fin)`);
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

// qué tabla respalda cada tipo del índice. las playlists van por su id numérico, y nadie más
// limpia las borradas: su sync sólo reescribe las que siguen existiendo
const SEARCH_INDEX_ENTITIES = [
  { type: 'track', table: 'tracks', id: 'spotify_id' },
  { type: 'album', table: 'albums', id: 'spotify_id' },
  { type: 'artist', table: 'artists', id: 'spotify_id' },
  { type: 'playlist_library', table: 'spotify_playlists', id: 'CAST(id AS TEXT)' },
  { type: 'playlist_generated', table: 'generated_playlists', id: 'CAST(id AS TEXT)' },
] as const;

// limpiar del índice FTS las entradas de entidades ya borradas. no se hace dentro de
// reassignTrackRefs/reassignAlbumRefs porque entity_id es UNINDEXED en la tabla fts5:
// un DELETE sin MATCH la recorre entera (24ms sobre 89k filas), y por merge eso convertía
// un barrido de 400 duplicados en 10s de main thread bloqueado. batched sale a una sola
// pasada por ciclo. la búsqueda parte de la tabla de la entidad, así que una entrada
// huérfana nunca se vio: esto es higiene, no un bug de cara al usuario.
export function pruneOrphanSearchIndex() {
  const db = getDb();
  const removed = SEARCH_INDEX_ENTITIES.reduce((n, { type, table, id }) => n + db.run(sql`
    DELETE FROM search_index WHERE entity_type = ${type}
      AND entity_id NOT IN (SELECT ${sql.raw(id)} FROM ${sql.raw(table)})
  `).changes, 0);

  if (removed > 0) logDedup.info(`${removed} entradas huérfanas purgadas del índice FTS`);
}
