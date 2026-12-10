import type { DateRangeParams, AsOfParams } from '@sis/shared';

// cache layer: L1 (memoria, ms) + L2 (IndexedDB, persistente) con SWR.
// se enchufa vía lookup()/fetchAndStore(); ttls por endpoint en cache/config.ts.
import * as cache from '../cache/cache';
import { isNoCache, HISTORY_BOUND_PREFIXES } from '../cache/config';

import { instanceOrigin } from '../instance';

// origen de la api en runtime: '' en web (same-origin), la instancia elegida
// en /connect en el apk. son funciones y no constantes a propósito: el apk
// cambia de instancia sin reinstalar
const apiOrigin = instanceOrigin;
export function apiBase(): string {
  return `${apiOrigin()}/api`;
}

const responseCache = new Map<string, cache.L1Entry>();
const inflightRequests = new Map<string, Promise<unknown>>();
const cacheDeps: cache.CacheDeps = { l1: responseCache, inflight: inflightRequests };

// construye una cache key canónica (path + query ordenado).
// independiente del origin para que sobreviva entre dominios.
function buildKey(path: string, params?: Record<string, string>): string {
  if (!params) return path;
  const keys = Object.keys(params).sort();
  const qs = keys.map(k => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join('&');
  return qs ? `${path}?${qs}` : path;
}

function buildUrl(path: string, params?: Record<string, string>): string {
  const url = new URL(`${apiBase()}${path}`, window.location.origin);
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  return url.toString();
}

// las portadas locales (álbumes sin spotify, subidas o sacadas de musicbrainz)
// se sirven como rutas relativas `/api/covers/...`. En web resuelven same-origin,
// pero en el apk el webview corre en https://localhost y resolverían contra ese
// origen → 404 → se ve el alt en vez de la imagen. Reescribimos esas rutas al
// dominio de la instancia (apiOrigin). En web es '' → no-op.
const COVERS_PREFIX = '/api/covers/';
function resolveAssets<T>(data: T): T {
  const origin = apiOrigin();
  if (origin) walkAssets(data, origin);
  return data;
}

// muta en sitio el JSON ya parseado (lo poseemos): prefija las rutas de portada.
function walkAssets(value: unknown, origin: string): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const v = value[i];
      if (typeof v === 'string') {
        if (v.startsWith(COVERS_PREFIX)) value[i] = origin + v;
      } else walkAssets(v, origin);
    }
  } else if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const k in obj) {
      const v = obj[k];
      if (typeof v === 'string') {
        if (v.startsWith(COVERS_PREFIX)) obj[k] = origin + v;
      } else walkAssets(v, origin);
    }
  }
}

const LOGIN_PATH = '/login';

// 401 → login conservando la vista actual. Desde el propio login no redirige:
// una petición sin sesión hecha ahí (el layout monta en todas las rutas) recargaba
// /login anidando su propia url en returnTo en cada vuelta, un bucle infinito
export function redirectToLogin(): void {
  if (window.location.pathname === LOGIN_PATH) return;
  window.location.href = `${LOGIN_PATH}?returnTo=` + encodeURIComponent(window.location.pathname + window.location.search);
}

// fetch crudo (sin cache). Maneja 401 → redirect a login.
async function rawFetch<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, signal ? { signal } : undefined);
  if (res.status === 401) {
    redirectToLogin();
    throw new Error('No autorizado');
  }
  if (!res.ok) throw new Error(`API error: ${res.status}`);
  return resolveAssets(await res.json());
}

// lee una respuesta NDJSON (un objeto JSON por línea) entregando cada item
// conforme llega. Fallback sin `res.body`: CapacitorHttp (apk) resuelve el fetch
// con la respuesta ya completa, así que ahí no hay progresivo pero sí resultado.
async function readNdjson<T>(url: string, onItem?: (item: T) => void, signal?: AbortSignal): Promise<T[]> {
  const res = await fetch(url, signal ? { signal } : undefined);
  if (res.status === 401) {
    redirectToLogin();
    throw new Error('No autorizado');
  }
  if (!res.ok) throw new Error(`API error: ${res.status}`);

  const items: T[] = [];
  const emit = (line: string) => {
    if (!line) return;
    const item = resolveAssets(JSON.parse(line) as T);
    items.push(item);
    onItem?.(item);
  };

  if (!res.body) {
    (await res.text()).split('\n').forEach(l => emit(l.trim()));
    return items;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // el último trozo puede quedar a medias: se deja en el buffer
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      emit(buffer.slice(0, nl).trim());
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
    }
  }
  emit(buffer.trim());
  return items;
}

// GET que responde NDJSON. Entrega cada item por `onItem` según llega y cachea
// la lista ensamblada: los hits posteriores se replayean de golpe, sin red.
export async function apiFetchStream<T>(
  path: string,
  params: Record<string, string>,
  onItem: (item: T) => void,
  signal?: AbortSignal,
): Promise<T[]> {
  const url = buildUrl(path, params);
  const cacheKey = buildKey(path, params);
  const hit = await cache.lookup<T[]>(path, cacheKey, () => readNdjson<T>(url), cacheDeps);
  if (hit) {
    hit.data.forEach(onItem);
    return hit.data;
  }

  const gen = cache.currentEpoch();
  const items = await readNdjson<T>(url, onItem, signal);
  cache.writeCache(cacheKey, items, cacheDeps, gen);
  return items;
}

// wrapper genérico para llamadas GET. SWR por defecto.
//
// el signal (AbortController) protege la espera de red (aborto al navegar),
// no exige red: un hit servible vuelve al caller antes de cualquier abort, y
// la revalidación background corre sin signal (es una escritura de cache
// compartida — no debe morir con la navegación del caller). La freshness tras
// mutaciones la garantiza applyMutationInvalidation, no el bypass del cache.
export async function apiFetch<T>(path: string, params?: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const url = buildUrl(path, params);

  if (isNoCache(path)) {
    return rawFetch<T>(url, signal);
  }

  const cacheKey = buildKey(path, params);
  const fetcher = () => rawFetch<unknown>(url);

  // 1) intenta servir desde cache (L1 → L2, con SWR).
  const hit = await cache.lookup<T>(path, cacheKey, fetcher, cacheDeps);
  if (hit) return hit.data;

  if (signal) {
    // miss con signal: bypass del dedup (la dedup compartiría signal entre
    // callers), pero la respuesta sí pobla el cache para hits futuros.
    const gen = cache.currentEpoch();
    const data = await rawFetch<T>(url, signal);
    cache.writeCache(cacheKey, data, cacheDeps, gen);
    return data;
  }

  // 2) miss sin signal: fetch bloqueante con dedup + escritura en ambas capas.
  return cache.fetchAndStore<T>(path, cacheKey, fetcher, cacheDeps);
}

// error tipado para rutas públicas: distingue 404 (no existe) de 410 (revocado)
export class PublicShareError extends Error {
  status: number;
  constructor(status: number) {
    super(`share link error: ${status}`);
    this.status = status;
  }
}

// fetch para rutas públicas (/public/*, sin sesión): nunca redirige a /login
// y no toca el cache namespaced por usuario. El HTTP cache del navegador basta.
export async function publicFetch<T>(path: string, params?: Record<string, string>): Promise<T> {
  const url = new URL(`${apiOrigin()}/public${path}`, window.location.origin);
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url.toString());
  if (res.status === 404 || res.status === 410) throw new PublicShareError(res.status);
  if (!res.ok) throw new Error(`API error: ${res.status}`);
  return resolveAssets(await res.json());
}

// crea un AbortController vinculado a un entity ID; aborta el anterior al cambiar
export function createFetchController() {
  let controller: AbortController | null = null;
  return {
    get signal() {
      return controller?.signal;
    },
    reset() {
      controller?.abort();
      controller = new AbortController();
      return controller.signal;
    },
    abort() {
      controller?.abort();
      controller = null;
    },
  };
}

// invalidar cache (tras mutaciones o cuando se necesite data fresca).
// limpia L1 + L2 por prefijo de path; sin prefijo → limpia todo L1 y dispara
// purga de L2 a un prefijo amplio.
export function invalidateCache(pathPrefix?: string): Promise<void> {
  if (!pathPrefix) {
    cache.clearL1(cacheDeps);
    return cache.invalidateByPath('/', cacheDeps);
  }
  return cache.invalidateByPath(pathPrefix, cacheDeps);
}

// lo que vale hasta que cambia el historial (ver HISTORY_BOUND_PREFIXES): una
// sola pasada (un epoch, un recorrido de L2) con cada play confirmado
export function invalidateHistoryBoundCache(): Promise<void> {
  return cache.invalidateByPaths(HISTORY_BOUND_PREFIXES, cacheDeps);
}

// historial de ranking (los ranking badges del detalle) de unas fichas concretas. No
// va con cada play como HISTORY_BOUND_PREFIXES porque releerlo es un escaneo del
// historial entero por ficha visitada: sólo para las que la sesión enseña movidas
// (projections.svelte.ts), que si no abrían con el puesto de antes. El `?` cierra el
// id para que `collection:1` no arrastre a `collection:12`
export function invalidateRankingHistory(entities: { entityType: string; entityId: string }[]): Promise<void> {
  return cache.invalidateByPaths(entities.map(e => `/stats/ranking-history/${e.entityType}/${encodeURIComponent(e.entityId)}?`), cacheDeps);
}

// mapeo de mutaciones → prefijos a invalidar. Match por método+prefijo de path.
// orden importa: el primer match aplica. La lista es deliberadamente concisa;
// `/` (último fallback para POST/PUT/DELETE desconocidos) limpia todo.
const MUTATION_INVALIDATIONS: Array<{ method: string; prefix: string; clear: string[] }> = [
  { method: 'POST',   prefix: '/import',                    clear: ['/stats/', '/now-playing/friends'] },
  { method: 'POST',   prefix: '/stats/history',             clear: ['/stats/', '/now-playing/friends'] },
  { method: 'DELETE', prefix: '/stats/history',             clear: ['/stats/'] },
  // '/admin/merge' cubre las vistas de merges (lista, sugerencias y previews): sin ella
  // seguían sirviéndose del cache tras aplicar y el rescan parecía no hacer nada. Se
  // invalidan en vez de marcarlas no-cacheables: son consultas de 70-260 ms y quitarles
  // el cache dejaba el modal esperando a la red en cada apertura.
  { method: 'POST',   prefix: '/admin/merge-album',         clear: ['/stats/', '/playlists/', '/admin/merge', '/admin/album-', '/admin/bulk-'] },
  { method: 'POST',   prefix: '/admin/batch-merge-tracks',  clear: ['/stats/', '/playlists/', '/admin/merge', '/admin/album-', '/admin/bulk-'] },
  { method: 'POST',   prefix: '/admin/merge',               clear: ['/stats/', '/playlists/', '/admin/merge', '/admin/album-', '/admin/bulk-'] },
  { method: 'DELETE', prefix: '/admin/merge/',              clear: ['/stats/', '/playlists/', '/admin/merge', '/admin/album-', '/admin/bulk-'] },
  // las relaciones soft sólo cambian una agregación, el top de artistas por grupos (y las
  // series de su gráfica): eso, el detalle de artista (donde se pintan) y la lista de settings
  { method: 'POST',   prefix: '/admin/artist-relation',     clear: ['/stats/artist/', '/stats/top-artists', '/stats/series-batch', '/admin/artist-relations'] },
  { method: 'DELETE', prefix: '/admin/artist-relation/',    clear: ['/stats/artist/', '/stats/top-artists', '/stats/series-batch', '/admin/artist-relations'] },
  { method: 'PATCH',  prefix: '/admin/track/',              clear: ['/stats/'] },
  { method: 'POST',   prefix: '/admin/track/',              clear: ['/stats/'] },
  { method: 'POST',   prefix: '/admin/users',               clear: ['/admin/users'] },
  { method: 'PUT',    prefix: '/admin/users/',              clear: ['/admin/users'] },
  { method: 'DELETE', prefix: '/admin/users/',              clear: ['/admin/users'] },
  // los créditos viajan en casi todo lo que pinta un tema o un álbum (tops, detalles,
  // perfiles, playlists, setlists), deciden a qué artista cuenta cada play y de ellos
  // salen los candidatos de los modales de merge
  { method: 'PUT',    prefix: '/credits/',                  clear: ['/stats/', '/social/', '/playlists/', '/concerts', '/credits/', '/admin/merge'] },
  { method: 'DELETE', prefix: '/credits/',                  clear: ['/stats/', '/social/', '/playlists/', '/concerts', '/credits/', '/admin/merge'] },
  // las valoraciones se pintan en el detalle del álbum y en el escaparate del perfil
  { method: 'PUT',    prefix: '/ratings/album/',            clear: ['/stats/album/', '/social/profile/'] },
  { method: 'DELETE', prefix: '/ratings/album/',            clear: ['/stats/album/', '/social/profile/'] },
  // las listas de favoritos sólo se leen en el perfil (el generador no las cachea)
  { method: 'PUT',    prefix: '/favourites/',               clear: ['/social/profile/'] },
  // los conciertos se pintan en el detalle del artista (sección + marcadores),
  // en la página global y en el contador de la tarjeta de perfil. El import de
  // setlist.fm va antes que la regla genérica: applyMutationInvalidation para en
  // la primera que casa, y ambas limpian lo mismo de todas formas
  { method: 'POST',   prefix: '/concerts/setlistfm/',       clear: ['/concerts', '/stats/artist/', '/stats/track/', '/social/profile/'] },
  { method: 'POST',   prefix: '/concerts',                  clear: ['/concerts', '/stats/artist/', '/stats/track/', '/social/profile/'] },
  { method: 'PUT',    prefix: '/concerts/',                 clear: ['/concerts', '/stats/artist/', '/stats/track/', '/social/profile/'] },
  { method: 'DELETE', prefix: '/concerts/',                 clear: ['/concerts', '/stats/artist/', '/stats/track/', '/social/profile/'] },
  // portada y color de álbum viajan dentro de cada lista y detalle que pinta el álbum o
  // sus temas (tops, detalle de artista, detalle de track, tarjeta de hover): se limpian
  // todos. Es un pick manual y raro, así que perder esas caches sale barato; un hero con
  // el color viejo no
  { method: 'PUT',    prefix: '/covers/album/',             clear: ['/stats/album/', '/stats/top-albums', '/stats/top-tracks', '/stats/artist/', '/stats/track/', '/stats/card/', '/covers/'] },
  { method: 'PUT',    prefix: '/covers/artist/',            clear: ['/stats/artist/', '/stats/top-artists', '/stats/card/', '/covers/'] },
  // el genérico /covers/ es el de álbum (la ruta es /covers/:albumId): las de artista
  // van antes porque applyMutationInvalidation para en la primera regla que casa
  { method: 'POST',   prefix: '/covers/artist/',            clear: ['/stats/artist/', '/stats/top-artists', '/stats/card/', '/covers/'] },
  { method: 'POST',   prefix: '/covers/',                   clear: ['/stats/album/', '/stats/top-albums', '/stats/top-tracks', '/stats/artist/', '/stats/track/', '/stats/card/', '/covers/'] },
  // sin barra final: limpia tanto /like/<id> como el lote /liked?ids=
  { method: 'PUT',    prefix: '/now-playing/like/',         clear: ['/now-playing/like'] },
  { method: 'DELETE', prefix: '/now-playing/like/',         clear: ['/now-playing/like'] },
  { method: 'POST',   prefix: '/now-playing/queue',         clear: [] },
  { method: 'PUT',    prefix: '/now-playing/',              clear: [] },
  { method: 'POST',   prefix: '/now-playing/',              clear: [] },
  { method: 'POST',   prefix: '/playlists/library/sync',    clear: ['/playlists/library'] },
  { method: 'POST',   prefix: '/playlists/library/',        clear: ['/playlists/library', '/now-playing/playlists'] },
  { method: 'DELETE', prefix: '/playlists/library/',        clear: ['/playlists/library', '/now-playing/playlists'] },
  { method: 'POST',   prefix: '/playlists/generate',        clear: ['/playlists'] },
  { method: 'POST',   prefix: '/playlists/',                clear: ['/playlists'] },
  { method: 'DELETE', prefix: '/playlists/',                clear: ['/playlists'] },
  { method: 'POST',   prefix: '/social/follows/',           clear: ['/social/'] },
  { method: 'DELETE', prefix: '/social/follows/',           clear: ['/social/'] },
  { method: 'POST',   prefix: '/social/share-links',        clear: ['/social/share-links'] },
  { method: 'DELETE', prefix: '/social/share-links/',       clear: ['/social/share-links'] },
  // sync y backfill IMPORTAN plays: cambian todos los agregados, no sólo /me.
  // Van antes de la regla genérica '/lastfm' (que cubre el alta de la cuenta).
  // El backfill es asíncrono: esto limpia lo ya importado en el arranque, y la
  // pantalla de ajustes vuelve a invalidar cuando el progreso llega a done.
  { method: 'POST',   prefix: '/lastfm/sync',               clear: ['/stats/', '/now-playing/friends'] },
  { method: 'POST',   prefix: '/lastfm/backfill',           clear: ['/stats/', '/now-playing/friends'] },
  { method: 'POST',   prefix: '/lastfm',                    clear: ['/me'] },
  { method: 'DELETE', prefix: '/lastfm',                    clear: ['/me'] },
  // cerrar otras sesiones no cambia ningún dato del usuario: sin esta regla el
  // fallback conservador vaciaba todo el cache
  { method: 'POST',   prefix: '/settings/sessions',         clear: ['/settings/sessions'] },
  // /mierid es no-cache y no afecta a /me: nada que invalidar (sin esta regla
  // el fallback conservador limpiaría todo el cache al desvincular)
  { method: 'DELETE', prefix: '/mierid',                    clear: [] },
  // /listen-token es no-cache y no toca nada más: nada que invalidar
  { method: 'POST',   prefix: '/listen-token',              clear: [] },
  { method: 'DELETE', prefix: '/listen-token',              clear: [] },
];

// se ESPERA, no es fire-and-forget: el caller que refresca su vista justo
// después de mutar (el "unmerge" de los detalles, por ejemplo) tiene que
// encontrarse L2 ya purgado o volverá a leer el estado viejo. Ver el contrato
// en cache.invalidateByPaths.
export async function applyMutationInvalidation(method: string, path: string): Promise<void> {
  for (const rule of MUTATION_INVALIDATIONS) {
    if (rule.method !== method) continue;
    if (path === rule.prefix || path.startsWith(rule.prefix)) {
      await cache.invalidateByPaths(rule.clear, cacheDeps);
      return;
    }
  }
  // fallback: si no hay regla, conservador → limpia todo el cache.
  cache.clearL1(cacheDeps);
  await cache.invalidateByPath('/', cacheDeps);
}

// POST/PUT/DELETE/PATCH helper para mutaciones.
// `opts.invalidate: false` para endpoints POST que en realidad LEEN (el cuerpo es la
// consulta, no una mutación): sin esto invalidarían el cache de /stats/ en cada llamada
export async function apiMutate<T>(method: string, path: string, body?: unknown, opts?: { invalidate?: boolean }): Promise<T> {
  const res = await fetch(`${apiBase()}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    redirectToLogin();
    throw new Error('No autorizado');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(err.error || `API error: ${res.status}`);
  }
  if (opts?.invalidate !== false) await applyMutationInvalidation(method, path);
  // 204 No Content: sin cuerpo que parsear
  if (res.status === 204) return undefined as T;
  return res.json();
}

// formatea range/dates para query params: si hay rango personalizado usa startDate+endDate,
// si no usa el alias del rango (week/month/...), anclado en `asOf` si lo trae
export function rangeParams(range: string, dates?: DateRangeParams | AsOfParams): Record<string, string> {
  if (dates && 'startDate' in dates) return { startDate: dates.startDate, endDate: dates.endDate };
  return dates ? { range, asOf: dates.asOf } : { range };
}
