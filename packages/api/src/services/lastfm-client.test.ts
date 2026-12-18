import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LASTFM_READ_ATTEMPTS } from '../constants.js';
import { getArtistTopTags, getRecentTracks } from './lastfm-client.js';

const reply = (status: number, body: unknown) => () =>
  Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
const PAGE = { recenttracks: { track: [], '@attr': { page: '1', totalPages: '7', total: '1400' } } };
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubEnv('LASTFM_API_KEY', 'key');
  vi.stubEnv('LASTFM_API_SECRET', 'secret');
  vi.stubGlobal('fetch', fetchMock.mockReset());
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('reintentos de last.fm', () => {
  it('una página del backfill sobrevive a un corte de red, un 500 sin json y un error transitorio', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockImplementationOnce(reply(500, '<html>'))
      .mockImplementationOnce(reply(200, { error: 8, message: 'Operation failed' }))
      .mockImplementationOnce(reply(200, PAGE));
    const page = getRecentTracks('listener');
    await vi.runAllTimersAsync();
    expect(await page).toMatchObject({ totalPages: 7, total: 1400 });
    expect(fetchMock).toHaveBeenCalledTimes(LASTFM_READ_ATTEMPTS);
  });

  it('el error 33 (falta Pro) es definitivo: ni un reintento', async () => {
    fetchMock.mockImplementation(reply(403, { error: 33, message: 'Pro Required' }));
    const page = expect(getRecentTracks('listener')).rejects.toThrow('error 33: Pro Required');
    await vi.runAllTimersAsync();
    await page;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('agotados los intentos, falla con el error de last.fm', async () => {
    fetchMock.mockImplementation(reply(503, { error: 11, message: 'Service Offline' }));
    const page = expect(getRecentTracks('listener')).rejects.toThrow('error 11: Service Offline');
    await vi.runAllTimersAsync();
    await page;
    expect(fetchMock).toHaveBeenCalledTimes(LASTFM_READ_ATTEMPTS);
  });

  it('el enrichment no reintenta: una caída no multiplica las esperas por artista', async () => {
    fetchMock.mockImplementation(reply(503, { error: 11, message: 'Service Offline' }));
    const tags = getArtistTopTags('Artist');
    await vi.runAllTimersAsync();
    expect(await tags).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
