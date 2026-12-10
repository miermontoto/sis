// tope de body de /api: las rutas exentas del MiB de createPlatformApp (subidas, import) no leen nada sin sesión y
// con ella aceptan más del MiB hasta su propio tope; el resto sigue en el MiB
import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'sis-body-limit-'));
process.env.DATABASE_PATH = join(dir, 'sis.db');
process.env.LOG_LEVEL = 'silent';

const { default: app } = await import('./app.js');
const { initReadWorker, closeReadWorker } = await import('./db/read-pool.js');
const { findOrCreateUser } = await import('./services/user-manager.js');
const { createSession } = await import('./services/session.js');
const { IMPORT_MAX_BYTES, PAYLOAD_TOO_LARGE, UPLOAD_BODY_MAX_BYTES } = await import('./constants.js');

const MIB = 1024 * 1024;
const PROBE_CHUNK_BYTES = 1024;
const CAP_CHUNK_BYTES = 64 * 1024;
// lo que el Request puede adelantar del stream antes de que nadie lo lea
const PREFETCH_BYTES = 4 * PROBE_CHUNK_BYTES;
const UNAUTHORIZED = 401;
const OK = 200;

const UPLOADS: Array<[method: string, path: string, cap: number]> = [
  ['POST', '/api/covers/album-1', UPLOAD_BODY_MAX_BYTES],
  ['POST', '/api/covers/artist/artist-1', UPLOAD_BODY_MAX_BYTES],
  ['PUT', '/api/covers/artist/artist-1', UPLOAD_BODY_MAX_BYTES],
  ['POST', '/api/covers/artist/artist-1/background', UPLOAD_BODY_MAX_BYTES],
  ['PUT', '/api/covers/artist/artist-1/background', UPLOAD_BODY_MAX_BYTES],
  ['POST', '/api/import', IMPORT_MAX_BYTES],
];

// body chunked (sin content-length) sin fin que cuenta lo que se le lee
function endless(chunkBytes: number) {
  const chunk = new Uint8Array(chunkBytes).fill(0x20);
  const read = { bytes: 0 };
  const body = new ReadableStream<Uint8Array>({ pull: (ctrl) => ctrl.enqueue((read.bytes += chunk.length, chunk)) });
  return { body, read };
}

const send = (method: string, path: string, body: BodyInit, headers: Record<string, string> = {}) =>
  app.request(path, { method, body, headers, duplex: 'half' } as RequestInit);

// multipart real de más de un MiB, con su content-type
async function multipart(field: string, file: Blob, name: string) {
  const form = new FormData();
  form.append(field, file, name);
  const res = new Response(form);
  return { body: new Uint8Array(await res.arrayBuffer()), type: res.headers.get('content-type')! };
}

let cookie = '';
beforeAll(async () => {
  await initReadWorker();
  cookie = `sis_session=${createSession(findOrCreateUser('body-limit', 'body-limit', null).id)}`;
});
afterAll(() => {
  closeReadWorker();
  rmSync(dir, { recursive: true, force: true });
});

it('sin sesión, una ruta exenta responde 401 sin leer el body', async () => {
  for (const [method, path] of UPLOADS) {
    const { body, read } = endless(PROBE_CHUNK_BYTES);
    expect((await send(method, path, body)).status, `${method} ${path}`).toBe(UNAUTHORIZED);
    expect(read.bytes, `${method} ${path}`).toBeLessThanOrEqual(PREFETCH_BYTES);
  }
});

it('con sesión, una ruta exenta lee hasta su propio tope y corta ahí', async () => {
  for (const [method, path, cap] of UPLOADS) {
    const { body, read } = endless(CAP_CHUNK_BYTES);
    expect((await send(method, path, body, { cookie })).status, `${method} ${path}`).toBe(PAYLOAD_TOO_LARGE);
    expect(read.bytes, `${method} ${path}`).toBeGreaterThan(cap);
    expect(read.bytes, `${method} ${path}`).toBeLessThanOrEqual(cap + PREFETCH_BYTES + 2 * CAP_CHUNK_BYTES);
  }
});

it('con sesión, una portada y un import de más de un MiB entran', async () => {
  const cover = await multipart('file', new Blob([new Uint8Array(MIB + 1).fill(1)], { type: 'image/png' }), 'cover.png');
  expect((await send('POST', '/api/covers/album-1', cover.body, { cookie, 'content-type': cover.type })).status).toBe(OK);
  const plays = Array.from({ length: 15_000 }, (_, i) => ({ ts: '2020-01-01T00:00:00Z', ms_played: 0, master_metadata_track_name: `t${i}` }));
  const history = await multipart('files', new Blob([JSON.stringify(plays)], { type: 'application/json' }), 'Streaming_History_Audio_2020.json');
  expect(history.body.length).toBeGreaterThan(MIB);
  const res = await send('POST', '/api/import', history.body, { cookie, 'content-type': history.type });
  expect(res.status, await res.clone().text()).toBe(OK);
  expect(await res.json()).toMatchObject({ total: plays.length });
});

it('el resto de /api, rutas hermanas incluidas, sigue en el MiB', async () => {
  for (const [method, path] of [['POST', '/api/import/file'], ['PUT', '/api/covers/album/album-1'], ['PUT', '/api/settings']]) {
    const { body, read } = endless(CAP_CHUNK_BYTES);
    const res = await send(method, path, body, { cookie });
    expect(res.status, `${method} ${path}`).toBe(PAYLOAD_TOO_LARGE);
    expect(await res.json()).toEqual({ error: 'cuerpo demasiado grande' });
    expect(read.bytes).toBeLessThanOrEqual(MIB + PREFETCH_BYTES + 2 * CAP_CHUNK_BYTES);
  }
});
