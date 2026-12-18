// Qué borran o funden los barridos de catálogo e historial (services/ingestion/dedup.ts e
// imports.ts). Sólo leen: corren en el pool (dbReadBackground) y devuelven ids o
// decisiones, y el main thread se queda con las escrituras. Antes el escaneo entero corría
// en el main thread y cada arranque lo congelaba ~7s (medido sobre prod, 2026-12-05).
import { sql, type SQL } from 'drizzle-orm';
import type { Db } from './helpers.js';
import { isSyntheticId } from '../../services/ids.js';
import { DEDUP_WINDOW_S, TRACK_DEDUP_DURATION_TOLERANCE_MS, PLAY_OVERLAP_PROOF_S, CROSS_TRACK_TWIN_RADIUS_S, BASIC_EXTENDED_WINDOW_S } from '../../constants.js';

// etiqueta de la clase background del pool (dbReadBackground) para todos los planes
export const CATALOG_SWEEP_TAG = 'catalog-sweep';

export interface MergePlan {
  canonical: string;
  dupes: string[];
  name: string;
}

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
const isSameRecording = (dupe: Pick<TrackCandidate, 'duration_ms' | 'isrc'>, canonical: Pick<TrackCandidate, 'duration_ms' | 'isrc'>) => {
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

const jsonIds = (ids: string[]) => JSON.stringify(ids);

// versiones del mismo tema (single, álbum, remaster) que unificar en un canónico. Los
// grupos por nombre + artista principal que sobreviven ciclo tras ciclo son grabaciones
// distintas (isSameRecording nunca casa), y antes se re-examinaban con una query por tema
// en cada pasada (410k queries a la semana en prod). Si ningún PAR del grupo es la misma
// grabación, ningún canónico tiene duplicados (la regla es simétrica), así que basta con
// duración e isrc en bloque para descartarlos; el resto sigue la elección de siempre.
export function planTrackDedup(db: Db): MergePlan[] {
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

  const withArtist = groups.filter(g => g.artist_id).map(g => ({ name: g.track_name, ids: g.ids.split(',') }));
  if (withArtist.length === 0) return [];

  const identity = new Map((db.all(sql`
    SELECT spotify_id, duration_ms, isrc FROM tracks
    WHERE spotify_id IN (SELECT value FROM json_each(${jsonIds(withArtist.flatMap(g => g.ids))}))
  `) as Pick<TrackCandidate, 'spotify_id' | 'duration_ms' | 'isrc'>[]).map(r => [r.spotify_id, r]));
  const mergeable = withArtist.filter(({ ids }) => {
    const rows = ids.flatMap(id => identity.get(id) ?? []);
    return rows.some((a, i) => rows.slice(i + 1).some(b => isSameRecording(a, b)));
  });

  return mergeable.flatMap(({ name, ids }) => {
    // `is_merge_target` NO filtra por usuario a propósito: el merge físico borra la fila
    // para todos, así que la pregunta es si el track es canónico para ALGUIEN. Filtrar
    // por el usuario del barrido escogería como víctima el canónico de otro.
    const candidates = db.all(sql`
      SELECT t.spotify_id, t.duration_ms, t.isrc,
             EXISTS(SELECT 1 FROM merge_rules
               WHERE entity_type = 'track' AND target_id = t.spotify_id) as is_merge_target,
             CASE WHEN a.album_type = 'album' THEN 0 WHEN a.album_type IS NULL THEN 1
                  WHEN a.album_type = 'compilation' THEN 2 ELSE 3 END as type_score,
             COALESCE((SELECT count(*) FROM listening_history WHERE track_id = t.spotify_id), 0) as play_count
      FROM tracks t
      LEFT JOIN albums a ON a.spotify_id = t.album_id
      WHERE t.spotify_id IN (SELECT value FROM json_each(${jsonIds(ids)}))
    `) as TrackCandidate[];
    // elegir canónico: preferir el que el usuario ya marcó como target, luego album >
    // single, luego más plays (ver beatsCanonical). En el orden del grupo, como antes:
    // un empate lo gana el primero
    const ordered = ids.flatMap(id => candidates.find(c => c.spotify_id === id) ?? []);
    const canonical = ordered.reduce((best, row) => beatsCanonical(row, best) ? row : best);
    // mismo título y mismo artista NO es la misma grabación: sólo se absorbe lo que
    // además cuadra en duración e isrc (ver isSameRecording)
    const dupes = ordered.filter(c => c.spotify_id !== canonical.spotify_id && isSameRecording(c, canonical));
    return dupes.length ? [{ canonical: canonical.spotify_id, dupes: dupes.map(d => d.spotify_id), name }] : [];
  });
}

// álbumes con el mismo nombre y artista. Siempre se funden, así que en régimen el grupo
// sale vacío: lo que pesa es la agrupación, que por eso corre aquí
export function planAlbumDedup(db: Db): MergePlan[] {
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

  return groups.flatMap(group => {
    const ids = group.ids.split(',');
    const rows = db.all(sql`
      SELECT al.spotify_id,
             CASE WHEN al.image_url IS NOT NULL AND al.image_url != '' THEN 0 ELSE 1 END as img_score,
             CASE WHEN al.album_type = 'album' THEN 0 WHEN al.album_type IS NULL THEN 1
                  WHEN al.album_type = 'compilation' THEN 2 ELSE 3 END as type_score,
             COALESCE(al.total_tracks, 0) as total_tracks
      FROM albums al WHERE al.spotify_id IN (SELECT value FROM json_each(${jsonIds(ids)}))
    `) as { spotify_id: string; img_score: number; type_score: number; total_tracks: number }[];
    // elegir canónico: preferir con imagen, album > single, más tracks (empate: el
    // primero del grupo)
    const ordered = ids.flatMap(id => rows.find(r => r.spotify_id === id) ?? []);
    if (ordered.length === 0) return [];
    const canonical = ordered.reduce((best, row) =>
      row.img_score < best.img_score
        || (row.img_score === best.img_score && row.type_score < best.type_score)
        || (row.img_score === best.img_score && row.type_score === best.type_score && row.total_tracks > best.total_tracks)
        ? row : best).spotify_id;
    const dupes = ids.filter(id => id !== canonical);
    return dupes.length ? [{ canonical, dupes, name: group.album_name }] : [];
  });
}

// tracks import: con su equivalente real de Spotify (mismo nombre + artista principal)
export function planImportTrackMerges(db: Db): { import_id: string; real_id: string; track_name: string }[] {
  return db.all(sql`
    SELECT i.spotify_id as import_id, r.spotify_id as real_id, i.name as track_name
    FROM tracks i
    JOIN track_artists tai ON tai.track_id = i.spotify_id AND tai.position = 0
    JOIN track_artists tar ON tar.artist_id = tai.artist_id AND tar.position = 0
    JOIN tracks r ON r.spotify_id = tar.track_id AND LOWER(TRIM(COALESCE(r.original_name, r.name))) = LOWER(TRIM(COALESCE(i.original_name, i.name)))
    WHERE i.spotify_id LIKE 'import:%'
      AND r.spotify_id NOT LIKE 'import:%'
      AND r.spotify_id NOT LIKE 'local:%'
  `) as { import_id: string; real_id: string; track_name: string }[];
}

// qué tabla respalda cada tipo del índice. las playlists van por su id numérico, y nadie más
// limpia las borradas: su sync sólo reescribe las que siguen existiendo
export const SEARCH_INDEX_ENTITIES = [
  { type: 'track', table: 'tracks', id: 'spotify_id' },
  { type: 'album', table: 'albums', id: 'spotify_id' },
  { type: 'artist', table: 'artists', id: 'spotify_id' },
  { type: 'playlist_library', table: 'spotify_playlists', id: 'CAST(id AS TEXT)' },
  { type: 'playlist_generated', table: 'generated_playlists', id: 'CAST(id AS TEXT)' },
] as const;

// entradas del índice FTS cuya entidad ya no existe, por rowid: entity_id es UNINDEXED en
// fts5, así que encontrarlas recorre el índice entero (~170ms por pasada sobre prod)
export function planOrphanSearchIndex(db: Db): number[] {
  return SEARCH_INDEX_ENTITIES.flatMap(({ type, table, id }) => (db.all(sql`
    SELECT rowid AS id FROM search_index WHERE entity_type = ${type}
      AND entity_id NOT IN (SELECT ${sql.raw(id)} FROM ${sql.raw(table)})
  `) as { id: number }[]).map(r => r.id));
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

// el ID a eliminar en cada par de duplicados (mismo track, ±DEDUP_WINDOW_S): se conserva
// el que tenga duración; si ambos iguales, el más antiguo (id menor). La banda sólo acota
// (contiene la ventana con margen): decide la condición exacta de siempre, y el resultado
// es el mismo fila a fila (20s → 0.9s sobre prod). Dos marcas pegadas de semántica opuesta
// no son un duplicado sino un bucle: el fin de una escucha y el arranque de la siguiente
export function planDuplicatePlays(db: Db): number[] {
  const band = DEDUP_WINDOW_S + PLAY_BAND_MARGIN_S;
  return (db.all(sql`
    SELECT CASE
      WHEN a.duration_played_ms IS NOT NULL AND b.duration_played_ms IS NULL THEN b.id
      WHEN b.duration_played_ms IS NOT NULL AND a.duration_played_ms IS NULL THEN a.id
      ELSE b.id
    END as id,
    a.track_id AS trackId, t.duration_ms AS trackMs,
    CAST(strftime('%s', a.played_at) AS INTEGER) AS aTs, a.source AS aSource, a.duration_played_ms AS aMs,
    CAST(strftime('%s', b.played_at) AS INTEGER) AS bTs, b.source AS bSource, b.duration_played_ms AS bMs
    FROM listening_history a
    JOIN listening_history b ON a.user_id = b.user_id AND a.track_id = b.track_id AND a.id < b.id
      AND b.played_at >= ${playBandFrom(sql`a.played_at`, sql`${`-${band} seconds`}`)}
      AND b.played_at <= ${playBandTo(sql`a.played_at`, sql`${`+${band} seconds`}`)}
    JOIN tracks t ON t.spotify_id = a.track_id
    WHERE abs(strftime('%s', a.played_at) - strftime('%s', b.played_at)) <= ${DEDUP_WINDOW_S}
  `) as DuplicatePair[]).filter(p => !isLoopSeam(p)).map(p => p.id);
}

interface DuplicatePair {
  id: number; trackId: string; trackMs: number | null;
  aTs: number; aSource: string | null; aMs: number | null;
  bTs: number; bSource: string | null; bMs: number | null;
}

interface PlayMark { trackId: string; source: string | null; ts: number; durationS: number }

// dos marcas pegadas, una de fin y otra de arranque: la segunda escucha empezó al acabar la
// primera. sin duración no hay ventana que comparar: se queda en duplicado, como siempre
function isSeam(a: PlayMark, b: PlayMark): boolean {
  const aStarts = marksStart(a.trackId, a.source);
  if (aStarts === marksStart(b.trackId, b.source)) return false;
  const [starting, ending] = aStarts ? [a, b] : [b, a];
  return Math.abs(starting.ts - (ending.ts - ending.durationS)) > DEDUP_WINDOW_S;
}

const isLoopSeam = ({ trackId, trackMs, ...p }: DuplicatePair): boolean => {
  const durationS = (ms: number | null) => Math.max(ms ?? trackMs ?? 0, 0) / 1000;
  return isSeam(
    { trackId, source: p.aSource, ts: p.aTs, durationS: durationS(p.aMs) },
    { trackId, source: p.bSource, ts: p.bTs, durationS: durationS(p.bMs) },
  );
};

// duplicados Basic/Extended: el mismo play aparece como entrada Basic (sin duración,
// timestamp = inicio) y Extended (con duración, timestamp = fin). Se detectan porque el
// inicio de la Extended (played_at − ms_played reproducidos) coincide (±15s) con el
// played_at de la Basic. Usar la duración REALMENTE reproducida (no la del track) captura
// también reproducciones parciales que el criterio antiguo (±duración del track) dejaba
// fuera. Dos filas de Spotify no son Basic/Extended: la primera puede haber llegado
// sin medición y su final coincidir con el inicio de la repetición.
// Se recorre desde la Extended (b, con duración) y la Basic se busca por índice en
// la banda alrededor de su inicio (b.played_at − duración); el CROSS JOIN fija ese orden.
// La condición exacta es la de siempre (3.7s → 1s sobre prod, mismas filas)
export function planBasicExtendedDuplicates(db: Db): number[] {
  const band = BASIC_EXTENDED_WINDOW_S + PLAY_BAND_MARGIN_S;
  const startOffset = (sign: 1 | -1) => sql`printf('%.3f seconds', -b.duration_played_ms / 1000.0 + ${sign * band})`;
  return [...new Set((db.all(sql`
    SELECT a.id
    FROM listening_history b
    CROSS JOIN listening_history a ON a.user_id = b.user_id AND a.track_id = b.track_id AND a.id != b.id
      AND a.played_at >= ${playBandFrom(sql`b.played_at`, startOffset(-1))}
      AND a.played_at <= ${playBandTo(sql`b.played_at`, startOffset(1))}
    WHERE a.duration_played_ms IS NULL
      AND b.duration_played_ms IS NOT NULL
      AND (a.source IS NOT 'spotify' OR b.source IS NOT 'spotify')
      AND abs(
        strftime('%s', a.played_at)
        - (strftime('%s', b.played_at) - b.duration_played_ms / 1000.0)
      ) <= ${BASIC_EXTENDED_WINDOW_S}
  `) as { id: number }[]).map(r => r.id))];
}

// nombre base sin los calificativos de edición que Spotify cuelga del título ("- Live",
// "(Remastered 2011)", "(feat. X)"). Mismo criterio que el matcher de setlists: sólo vale
// como señal de APOYO, nunca como prueba por sí solo.
const playBaseName = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s*[([][^)\]]*[)\]]\s*$/g, '').replace(/\s+-\s+.*$/, '').replace(/\s+/g, ' ').trim();

// fuentes cuyo `played_at` es el INICIO del play: 'import' (medido, 85 contra 6; es mixta:
// son sobre todo plays locales retroetiquetados, y un export de spotify subido por
// /api/import marca el fin), los scrobbles de last.fm (el `uts` de la api es el arranque:
// en prod, 8 de 8 gemelos con spotify caen justo una duración por detrás), los listens de
// listenbrainz (el spec y los clientes, web scrobbler y pano, mandan el arranque) y los
// scrobbles a mano ('manual'). 'spotify' marca el FIN en los plays de recently-played,
// pero insertLocalPlay (archivos locales) la escribe al arranque; el import antiguo,
// source NULL, marca el FIN
export const START_STAMPED_SOURCES = new Set(['import', 'lastfm', 'listenbrainz', 'manual']);

// un sintético también: insertLocalPlay escribe el archivo local al arranque
const marksStart = (trackId: string, source: string | null) =>
  isSyntheticId(trackId) || (source !== null && START_STAMPED_SOURCES.has(source));

// ventana [inicio, fin] que ocupó un play según la semántica de su fuente. Medido, no
// supuesto: ver el comentario de planCrossTrackDuplicates.
export function playWindow(ts: number, durationS: number, source: string | null): [number, number] {
  return source && START_STAMPED_SOURCES.has(source) ? [ts, ts + durationS] : [ts - durationS, ts];
}

// El mismo play importado dos veces cuando cada entrada del export resolvió a una FILA
// DISTINTA: el export Basic trae el título pelado y el Extended el de la edición real,
// así que "Enter Sandman" (estudio) y "Enter Sandman - Live" (S&M2) se llevan una copia
// cada uno. planDuplicatePlays y planBasicExtendedDuplicates no los ven porque las dos
// cruzan por track_id idéntico, y por eso sobrevivían a todos los barridos.
//
// Borrar por parecido de nombre sería la operación más destructiva del proyecto (ver
// planTrackDedup), así que el nombre NO decide: sólo acota. Quien decide es el reloj,
// por dos vías independientes, y basta con una:
//
//   1. MISMO INSTANTE. Dos filas del mismo tema a menos de 2s no pueden ser escuchas
//      distintas: no se arrancan dos reproducciones a la vez. Es la prueba más fuerte que
//      hay, pero sólo entre marcas de la misma semántica: el fin de una versión y el
//      arranque de la otra son dos escuchas seguidas (isSeam).
//   2. SOLAPE. La fila sin medición, si fuese real, ocuparía su ventana; si ésta pisa
//      PLAY_OVERLAP_PROOF_S segundos la de un play MEDIDO, las dos no pudieron sonar a la vez.
//
// Ojo con la ventana: `played_at` NO significa lo mismo en todas las fuentes. Medido sobre
// el historial (pares consecutivos con duración en los dos), las filas `spotify` y las del
// import antiguo (source NULL) marcan el FIN —183.339 pares contra 1.314—, pero las
// etiquetadas `source='import'` marcan el INICIO —85 contra 6—. Asumir el fin para todas
// invalidaba la prueba en 24 filas del barrido de 2026-09-16 (que se sostenían igual por la
// vía 1). `playWindow` es quien lo resuelve: no vuelvas a asumir una única semántica.
export function planCrossTrackDuplicates(db: Db): number[] {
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
            if (Math.abs(b.ts - a.ts) <= 2) {
              twinInstant ||= !isSeam(
                { trackId: a.track_id, source: a.source, ts: a.ts, durationS: am.durMs / 1000 },
                { trackId: b.track_id, source: b.source, ts: b.ts, durationS: b.duration_played_ms / 1000 },
              );
            }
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
  return doomed;
}
