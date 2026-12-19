import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import * as schema from '../../db/schema.js';

vi.hoisted(() => {
  process.env.DATABASE_PATH = `${process.env.TMPDIR ?? '/tmp'}/sis-guest-credits-test/sis.db`;
  process.env.LOG_LEVEL = 'silent';
});

let db: BetterSQLite3Database<typeof schema>;
vi.mock('../../db/connection.js', () => ({ getDb: () => db }));

import { BASE_TABLES } from '../../db/base-schema.js';
import { applyLegacyDdl } from '../../db/legacy-ddl.js';
import { creditGuests, joinedArtists, titleGuests } from './guest-credits.js';
import { upsertTrack } from './upsert.js';
import { cleanOrphanImports } from './imports.js';
import { importListenEvents } from '../history-import.js';
import type { SpotifyTrack } from '../../types/spotify.js';

const known = (...names: string[]) => (name: string) => names.find(n => n.toLowerCase() === name.toLowerCase());
const guests = (title: string, ...names: string[]) => titleGuests(title, known(...names)).map(g => g.name);

describe('titleGuests', () => {
  it('lee el crédito con cualquiera de sus grafías y para donde acaba', () => {
    expect(guests('La Misión (feat. Nach)')).toEqual(['Nach']);
    expect(guests('Finesse (Remix) [feat. Cardi B]')).toEqual(['Cardi B']);
    expect(guests("I'm In Control (feat. Popcaan) (Ricco Harver Remix)")).toEqual(['Popcaan']);
    expect(guests("Baby I'm Yours - feat. Irfane - Radio Edit")).toEqual(['Irfane']);
    expect(guests("Devil's Night Intro ft. Eminem (DatPiff Exclusive)")).toEqual(['Eminem']);
    expect(guests('Remix (feat.Parliament/Funkadelic)')).toEqual(['Parliament', 'Funkadelic']);
    expect(guests('¿De qué me culpas? (feat. Ms Nina y King Jedet)')).toEqual(['Ms Nina', 'King Jedet']);
  });

  it('no parte un artista conocido que lleva el separador en el nombre', () => {
    expect(guests('4:44 (feat. Tyler, The Creator)', 'Tyler, The Creator')).toEqual(['Tyler, The Creator']);
    expect(guests('X (feat. SZA, Earth, Wind & Fire & Nas)', 'Earth, Wind & Fire')).toEqual(['SZA', 'Earth, Wind & Fire', 'Nas']);
  });

  it('"with" sólo es un crédito si se conoce a todos', () => {
    expect(guests('All the Stars (with SZA)', 'SZA')).toEqual(['SZA']);
    expect(guests('Costa Rica (with Bas & JID feat. Mez)', 'Bas', 'JID')).toEqual(['Bas', 'JID', 'Mez']);
    expect(guests('Dance (With You)')).toEqual([]);
  });

  it('un título desmedido no se come el hilo principal', () => {
    expect(guests(`X (feat. A${' '.repeat(80_000)}B)`)).toEqual(['A B']);
    expect(guests(`X (feat. ${'a,'.repeat(40_000)}b)`)).toHaveLength(40_001);
  }, 2_000);

  it('no ve invitados donde no los hay', () => {
    expect(guests('6 ft. Under')).toEqual([]);
    expect(guests('Song 2 (ft. Nas)')).toEqual(['Nas']);
    expect(guests('Left Feature')).toEqual([]);
    expect(guests('Time To Say Goodbye (Con te partirò)')).toEqual([]);
  });
});

describe('joinedArtists', () => {
  it('parte sólo cuando cada parte es un artista conocido', () => {
    expect(joinedArtists('Daft Punk, Giorgio Moroder', known('Daft Punk', 'Giorgio Moroder'))).toEqual(['Daft Punk', 'Giorgio Moroder']);
    expect(joinedArtists('Eminem (Feat. Nas)', known('Eminem', 'Nas'))).toEqual(['Eminem', 'Nas']);
    expect(joinedArtists('Hall & Oates', known('Hall'))).toBeNull();
    expect(joinedArtists('Tyler, The Creator', known('Tyler, The Creator', 'Tyler', 'The Creator'))).toBeNull();
  });
});

describe('créditos en el catálogo', () => {
  const localTrack = (name: string, artist: string) => ({
    id: '', name, is_local: true, duration_ms: 200_000, track_number: 1, disc_number: 1, explicit: false, popularity: 0,
    artists: [{ id: '', name: artist }],
    album: { id: '', name: 'Bootleg', images: [], artists: [], release_date: '', total_tracks: 0, album_type: 'album' },
  } as unknown as SpotifyTrack);
  const play = (name: string, artist: string) => {
    const track = localTrack(name, artist);
    upsertTrack(track);
    return track.id;
  };
  const artist = (id: string, name: string) => db.run(sql`INSERT INTO artists (spotify_id, name, updated_at) VALUES (${id}, ${name}, '')`);
  const credits = (id: string) => (db.all(sql`SELECT a.name FROM track_artists ta JOIN artists a ON a.spotify_id = ta.artist_id
    WHERE ta.track_id = ${id} ORDER BY ta.position, a.name`) as { name: string }[]).map(r => r.name);

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    sqlite.exec(BASE_TABLES);
    applyLegacyDdl(sqlite);
    db = drizzle(sqlite, { schema });
    artist('daft', 'Daft Punk');
    artist('moroder', 'Giorgio Moroder');
    artist('jay', 'JAŸ-Z');
  });

  it('un archivo local acredita a sus invitados, a los conocidos por su id', () => {
    const id = play('Computerized (feat. Jay-Z & Nobody Yet)', 'Daft Punk');
    expect(credits(id)).toEqual(['Daft Punk', 'JAŸ-Z', 'Nobody Yet']);
    expect(db.get(sql`SELECT artist_id FROM track_artists WHERE track_id = ${id} AND position = 1`)).toEqual({ artist_id: 'jay' });
  });

  it('el artista compuesto se reparte, y otra escucha ni lo devuelve ni acuña otra fila', () => {
    const id = play('The Chase', 'Daft Punk, Giorgio Moroder');
    expect(credits(id)).toEqual(['Daft Punk', 'Giorgio Moroder']);
    expect(play('The Chase', 'Daft Punk, Giorgio Moroder')).toBe(id);
    expect(credits(id)).toEqual(['Daft Punk', 'Giorgio Moroder']);
  });

  it('el artista compuesto que se queda sin temas se limpia', () => {
    play('The Chase', 'Daft Punk, Giorgio Moroder');
    cleanOrphanImports();
    expect(db.all(sql`SELECT name FROM artists ORDER BY name`)).toEqual([{ name: 'Daft Punk' }, { name: 'Giorgio Moroder' }, { name: 'JAŸ-Z' }]);
  });

  it('el principal nombrado en el título no es su propio invitado', () => {
    expect(credits(play('Drama Setter Feat. Daft Punk', 'Daft Punk'))).toEqual(['Daft Punk']);
  });

  it('el barrido repara los temas que ya estaban y la segunda pasada no toca nada', () => {
    db.run(sql`INSERT INTO tracks (spotify_id, name, duration_ms, updated_at) VALUES ('import:old', 'Get Lucky (feat. Jay-Z)', 1, ''), ('real', 'Song (feat. Jay-Z)', 1, '')`);
    db.run(sql`INSERT INTO track_artists (track_id, artist_id, position) VALUES ('import:old', 'daft', 0), ('real', 'daft', 0)`);
    expect(creditGuests()).toBe(1);
    expect(credits('import:old')).toEqual(['Daft Punk', 'JAŸ-Z']);
    expect(credits('real')).toEqual(['Daft Punk']);
    expect(creditGuests()).toBe(0);
  });

  it('un scrobble sin id de spotify también los acredita', () => {
    db.run(sql`INSERT INTO users (id, spotify_id) VALUES (1, 'u1')`);
    importListenEvents([{ playedAt: '2026-01-01T00:00:00.000Z', trackName: 'Leak (ft. Jay Z)', artistName: 'Daft Punk' }], 1, 'listenbrainz');
    const { id } = db.get(sql`SELECT spotify_id AS id FROM tracks`) as { id: string };
    expect(credits(id)).toEqual(['Daft Punk', 'JAŸ-Z']);
  });
});
