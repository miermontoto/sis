// invitados de un archivo local o importado. La fuente manda UN artista por tema, así que
// el resto sólo está en el título ("La Misión (feat. Nach)") o pegado al principal ("Daft
// Punk, Giorgio Moroder")
import { sql } from 'drizzle-orm';
import { CREDITS_MAX_ARTISTS, normalizeTitle } from '@sis/shared';
import { getDb } from '../../db/connection.js';
import { isSyntheticId, syntheticId, syntheticIdPredicate } from '../ids.js';
import { createLogger } from '../logger.js';

const log = createLogger('credits');

type ArtistLookup = (name: string) => string | undefined;
interface Guest { name: string; id?: string }

// el crédito acaba en un paréntesis, en " - " o con el título. un dígito delante
// de "ft" es la medida ("6 ft. Under")
const FEAT = /(?:^|[\s([])(?:feat|featuring|(?<!\d\s?)ft)\b\.?:?\s*([^()[\]]+?)(?=\s+[-–—]\s|\s*[()[\]]|\s*$)/gi;
// "with" también es título ("(With You)"): sólo entre paréntesis y con todos conocidos
const WITH = /[([]\s*(?:with|con)\s+([^()[\]]+?)\s*(?=[)\]]|\s(?:feat|ft|featuring)\b)/gi;
const SEPARATOR = /(\s*[,;&/+]\s*|\s+(?:and|y|x)\s+)/i;
const FEAT_IN_ARTIST = /\s*[([]?\b(?:feat|ft|featuring)\b\.?:?\s*/i;

// artistas con separadores en el nombre: "Crosby, Stills, Nash & Young" son cuatro partes
const MAX_NAME_PARTS = 4;

// los espacios se colapsan antes: una racha larga, que puede llegar por scrobble, haría
// cuadráticas las expresiones
const captures = (title: string, marker: RegExp) => [...title.replace(/\s+/g, ' ').matchAll(marker)].map(m => m[1].trim());

// sin puntuación ni diacríticos: los ficheros escriben "Jay Z", "Dr Dre" o "B.o.B."
const nameKey = (name: string) => normalizeTitle(name) || name.trim().toLowerCase();

/** Nombres de una lista de créditos. El separador puede ser parte del nombre ("Tyler, The
 *  Creator"), así que en cada posición gana el tramo más largo que ya sea un artista. */
function splitNames(text: string, lookup: ArtistLookup): Guest[] {
  const parts = text.split(SEPARATOR);
  const names: Guest[] = [];
  let start = 0;
  while (start < parts.length) {
    const count = Math.min((parts.length - start + 1) / 2, MAX_NAME_PARTS);
    const spans = Array.from({ length: count }, (_, i) => start + 2 * (count - i) - 1)
      .map(end => ({ end, name: parts.slice(start, end).join('').trim() }));
    const span = spans.find(s => s.name && lookup(s.name)) ?? spans[spans.length - 1];
    if (span.name) names.push({ name: span.name, id: lookup(span.name) });
    start = span.end + 1;
  }
  return names;
}

export function titleGuests(title: string, lookup: ArtistLookup): Guest[] {
  const withNames = captures(title, WITH).map(text => splitNames(text, lookup)).filter(names => names.every(n => n.id));
  return [...withNames, ...captures(title, FEAT).map(text => splitNames(text, lookup))].flat();
}

/** Los artistas de un nombre que en realidad son varios, o null si es uno solo. Sólo con
 *  todos conocidos: "Hall & Oates" o "Ray Parker, Jr." son un artista. */
export function joinedArtists(name: string, lookup: ArtistLookup): string[] | null {
  const names = splitNames(name.replace(/\s+/g, ' ').replace(FEAT_IN_ARTIST, ', ').replace(/[)\]]\s*$/, ''), lookup);
  const ids = [...new Set(names.flatMap(n => n.id ?? []))];
  return ids.length > 1 && names.every(n => n.id) ? ids : null;
}

const mentionsGuests = (title: string) => captures(title, FEAT).length > 0 || captures(title, WITH).length > 0;

// nombre → id, y entre homónimos el real con más temas
function artistIndex(db: ReturnType<typeof getDb>): Map<string, string> {
  const rows = db.all(sql`
    SELECT a.spotify_id AS id, a.name FROM artists a
    LEFT JOIN (SELECT artist_id, count(*) AS n FROM track_artists GROUP BY artist_id) c ON c.artist_id = a.spotify_id
    ORDER BY ${syntheticIdPredicate('a.spotify_id')}, c.n DESC
  `) as { id: string; name: string }[];
  const index = new Map<string, string>();
  for (const { id, name } of rows) if (!index.has(nameKey(name))) index.set(nameKey(name), id);
  return index;
}

export const hasGuests = (trackId: string): boolean =>
  !!getDb().get(sql`SELECT 1 FROM track_artists WHERE track_id = ${trackId} AND position > 0 LIMIT 1`);

/** Acredita a los invitados de los temas sintéticos que sólo tienen al principal (todos, o
 *  los de `trackIds`) y devuelve cuántos temas cambiaron. Un invitado sin fila se acuña `import:`,
 *  que es lo que resolveImportArtists busca luego en spotify. */
export function creditGuests(trackIds?: string[]): number {
  const ids = trackIds && [...new Set(trackIds.filter(isSyntheticId))];
  if (ids?.length === 0) return 0;
  const db = getDb();
  const pending = (db.all(sql`
    SELECT t.spotify_id AS id, COALESCE(t.original_name, t.name) AS title, a.spotify_id AS artistId, a.name AS artist
    FROM tracks t
    JOIN track_artists ta ON ta.track_id = t.spotify_id AND ta.position = 0
    JOIN artists a ON a.spotify_id = ta.artist_id
    WHERE ${ids ? sql`t.spotify_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))` : syntheticIdPredicate('t.spotify_id')}
      AND NOT EXISTS (SELECT 1 FROM track_artists g WHERE g.track_id = t.spotify_id AND g.position > 0)
  `) as { id: string; title: string; artistId: string; artist: string }[])
    // el nombre compuesto sólo se parte en archivos locales: en un import: suele ser el
    // título de un vídeo
    .map(t => ({ ...t, joined: t.id.startsWith('local:') && isSyntheticId(t.artistId) && (SEPARATOR.test(t.artist) || FEAT_IN_ARTIST.test(t.artist)) }))
    .filter(t => t.joined || mentionsGuests(t.title));
  if (pending.length === 0) return 0;

  const index = artistIndex(db);
  const lookup: ArtistLookup = name => index.get(nameKey(name));
  const lookupReal: ArtistLookup = name => {
    const id = lookup(name);
    return id && !isSyntheticId(id) ? id : undefined;
  };

  const credited = db.transaction((tx) => pending.filter(({ id, title, artistId, artist, joined }) => {
    const leads = (joined && joinedArtists(artist, lookupReal)) || [artistId];
    const guests = titleGuests(title, lookup).slice(0, CREDITS_MAX_ARTISTS - leads.length).map(({ name, id: known }) => {
      if (known) return known;
      const minted = syntheticId('import:', name, name);
      tx.run(sql`INSERT INTO artists (spotify_id, name, genres, updated_at)
        VALUES (${minted}, ${name}, '[]', ${new Date().toISOString()}) ON CONFLICT (spotify_id) DO NOTHING`);
      index.set(nameKey(name), minted);
      return minted;
    });
    const credits = [...new Set([...leads, ...guests])];
    if (credits.length < 2) return false;
    if (leads[0] !== artistId) tx.run(sql`DELETE FROM track_artists WHERE track_id = ${id} AND artist_id = ${artistId}`);
    credits.forEach((creditId, position) => tx.run(sql`INSERT INTO track_artists (track_id, artist_id, position)
      VALUES (${id}, ${creditId}, ${position}) ON CONFLICT (track_id, artist_id) DO NOTHING`));
    return true;
  }).length);

  if (credited > 0) log.info(`${credited} temas locales o importados con sus invitados acreditados`);
  return credited;
}
