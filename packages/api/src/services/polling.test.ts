import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { applyLegacyDdl } from '../db/legacy-ddl.js';
import { planBasicExtendedDuplicates } from '../db/queries/sweeps.js';
import { spotifyFetch } from './spotify-client.js';
import { startPollingForUser, stopPolling, triggerCurrentlyPlayingPoll } from './polling.js';

vi.hoisted(() => {
  process.env.DATABASE_PATH = `${process.env.TMPDIR ?? '/tmp'}/sis-polling-test/sis.db`;
  process.env.LOG_LEVEL = 'silent';
});

let db: BetterSQLite3Database<typeof schema>;
vi.mock('../db/connection.js', () => ({ getDb: () => db }));
vi.mock('./token-manager.js', () => ({ getStoredTokens: () => ({}) }));
vi.mock('./user-manager.js', () => ({ getUserById: () => null }));
vi.mock('./spotify-client.js', async (original) => ({
  ...await original<typeof import('./spotify-client.js')>(), spotifyFetch: vi.fn(),
}));

const USER = 1;
const FIRST_END = Date.parse('2026-01-01T12:00:00.000Z');
const DURATION = 454_480;
const RESTART = FIRST_END + 5_000;
const SECOND_END = RESTART + DURATION;
const track = {
  id: 'song', name: 'Song', duration_ms: DURATION, artists: [],
  album: { id: 'album', name: 'Album', artists: [], images: [] },
};
const playing = (progress: number, id = track.id, active = true) => ({
  item: { ...track, id }, progress_ms: progress, is_playing: active, currently_playing_type: 'track',
});
const iso = (ms: number) => new Date(ms).toISOString();
const until = (ms: number) => vi.advanceTimersByTimeAsync(ms - Date.now());
const history = () => db.all(sql`SELECT played_at, duration_played_ms, source FROM listening_history ORDER BY played_at`);
const cursor = () => db.select().from(schema.pollingState).get()?.lastRecentlyPlayedCursor;
const play = (end: number) => ({ played_at: iso(end), duration_played_ms: DURATION, source: 'spotify' });

let live: (now: number) => ReturnType<typeof playing> | null;
let published: number[];

beforeEach(() => {
  const sqlite = new Database(':memory:');
  applyLegacyDdl(sqlite);
  db = drizzle(sqlite, { schema });
  db.run(sql`INSERT INTO users (id, spotify_id) VALUES (${USER}, 'listener')`);
  vi.useFakeTimers({ now: FIRST_END - 30_000 });
  published = [FIRST_END];
  // Spotify muestra unos segundos del tema siguiente antes de volver al anterior.
  live = now => now < SECOND_END ? playing(now - RESTART) : playing(0, track.id, false);
  vi.mocked(spotifyFetch).mockImplementation(async (endpoint, { params }) => {
    const now = Date.now();
    if (endpoint === '/me/player/currently-playing') {
      if (now < FIRST_END) return playing(DURATION - (FIRST_END - now));
      if (now < RESTART) return playing(now - FIRST_END, 'skipped');
      return live(now);
    }
    const ends = published.filter(t => t <= now && t > Number(params?.after ?? 0));
    return {
      items: ends.map(t => ({ track: { ...track }, played_at: iso(t), context: null })),
      cursors: ends.length ? { after: String(Math.max(...ends)) } : null,
    };
  });
  startPollingForUser(USER);
});

afterEach(() => {
  stopPolling();
  vi.useRealTimers();
});

describe('repeticiones que Spotify omite de recently-played', () => {
  it('recupera el segundo final tras los reintentos, sin adelantar el cursor ni duplicar si llega tarde', async () => {
    await until(SECOND_END + 40_000);
    expect(history()).toEqual([play(FIRST_END)]);
    await until(SECOND_END + 120_000);
    expect(history()).toEqual([play(FIRST_END), play(SECOND_END)]);
    expect(cursor()).toBe(String(FIRST_END));

    published.push(SECOND_END + 150);
    await until(SECOND_END + 450_000);
    expect(cursor()).toBe(String(SECOND_END + 150));
    expect(history()).toEqual([play(FIRST_END), play(SECOND_END)]);
  });

  it('conserva la marca de Spotify cuando el replay llega durante los reintentos', async () => {
    // Al quedarse idle se cierra también la vuelta pausada en cero. No es la
    // medición que corresponde a la fila que acaba de publicar Spotify.
    await until(SECOND_END + 40_000);
    live = () => null;
    await until(SECOND_END + 65_000);
    published.push(SECOND_END - 100);
    await until(SECOND_END + 120_000);
    expect(history()).toEqual([play(FIRST_END), play(SECOND_END - 100)]);
  });

  it('no duplica una escucha si el reproductor desaparece cerca del final y luego la reanuda', async () => {
    const resumedEnd = SECOND_END + 117_000;
    live = now => {
      if (now < SECOND_END) return playing(now - RESTART);
      if (now < SECOND_END + 90_000) return null;
      return now < resumedEnd ? playing(DURATION - (resumedEnd - now)) : playing(0, track.id, false);
    };
    published.push(resumedEnd);
    await until(resumedEnd + 120_000);
    expect(history()).toEqual([play(FIRST_END), play(resumedEnd)]);
  });

  it('el barrido conserva ambos finales aunque el primero llegase sin medición', async () => {
    live = now => now < SECOND_END ? playing(now - RESTART) : playing(now - SECOND_END, 'next');
    await until(SECOND_END);
    db.run(sql`UPDATE listening_history SET duration_played_ms = NULL`);
    await until(SECOND_END + 120_000);
    expect(history()).toHaveLength(2);
    expect(planBasicExtendedDuplicates(db)).toEqual([]);
    db.run(sql`UPDATE listening_history SET source = 'import' WHERE played_at = ${iso(FIRST_END)}`);
    expect(planBasicExtendedDuplicates(db)).toHaveLength(1);
  });

  it('no inventa un replay sin un final anterior del mismo tema', async () => {
    published = [];
    await until(SECOND_END + 120_000);
    expect(history()).toEqual([]);
  });

  it('un salto hacia atrás a mitad de la escucha no es un final', async () => {
    live = now => now < RESTART + 180_000 ? playing(now - RESTART) : playing(0, track.id, false);
    await until(SECOND_END + 120_000);
    expect(history()).toEqual([play(FIRST_END)]);
  });

  it('no cuenta un salto al final como otra escucha', async () => {
    live = now => now < RESTART + 60_000 ? playing(now - RESTART) : playing(DURATION - 2_000);
    await until(RESTART + 60_000);
    triggerCurrentlyPlayingPoll(USER);
    await until(RESTART + 62_000);
    live = () => null;
    await until(SECOND_END + 120_000);
    expect(history()).toEqual([play(FIRST_END)]);
  });
});

describe('escuchas parciales', () => {
  const NEXT = 'next', SHORT = 40_000;
  const rows = () => db.all(sql`SELECT track_id, duration_played_ms FROM listening_history ORDER BY played_at`);
  // `ends`: qué publica recently-played, de nuevo a viejo como spotify, y cuándo aparece
  const feed = (ends: { id: string; end: number; visible?: number }[]) => {
    const current = vi.mocked(spotifyFetch).getMockImplementation()!;
    vi.mocked(spotifyFetch).mockImplementation(async (endpoint, opts) => {
      if (endpoint === '/me/player/currently-playing') return current(endpoint, opts);
      const after = Number(opts.params?.after ?? 0);
      const items = ends.filter(e => (e.visible ?? e.end) <= Date.now() && e.end > after).sort((a, b) => b.end - a.end);
      return {
        items: items.map(e => ({ track: { ...track, id: e.id }, played_at: iso(e.end), context: null })),
        cursors: items.length ? { after: String(items[0].end) } : null,
      };
    });
  };

  it('mide el skip cuya fila llega antes de que un poll vea el cambio', async () => {
    const skippedAt = RESTART + SHORT;
    live = now => now < skippedAt ? playing(now - RESTART) : playing(now - skippedAt, NEXT);
    feed([{ id: track.id, end: FIRST_END }, { id: 'song', end: skippedAt }]);
    await until(RESTART);
    triggerCurrentlyPlayingPoll(USER);
    await until(skippedAt + 300_000);
    const last = rows().at(-1) as { duration_played_ms: number };
    expect(last.duration_played_ms).toBeGreaterThan(SHORT - 5_000);
    expect(last.duration_played_ms).toBeLessThanOrEqual(SHORT);
  });

  it('un tema que el reproductor nunca enseñó cuenta como mucho lo que cabe tras el anterior', async () => {
    live = () => playing(DURATION);
    feed([{ id: track.id, end: FIRST_END }, { id: 'unseen', end: FIRST_END + SHORT }, { id: 'crossfaded', end: FIRST_END + SHORT + DURATION - 6_000 }]);
    await until(FIRST_END + SHORT + DURATION + 300_000);
    expect(rows()).toEqual([
      { track_id: track.id, duration_played_ms: DURATION },
      { track_id: 'unseen', duration_played_ms: SHORT },
      { track_id: 'crossfaded', duration_played_ms: null },
    ]);
  });
});
