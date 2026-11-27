import type { TopTrackItem, TopArtistItem, TopAlbumItem, RankingMetric } from '@sis/shared';

export type ItemKind = 'artist' | 'album' | 'track';
export type EntityTab = 'artists' | 'tracks' | 'albums';

// una fila de /stats/top-*, sea cual sea la pestaña. Los generadores eligen el
// fetcher con un ternario, así que reciben la unión de los tres arrays y necesitan
// nombrarla para mapearla sin recurrir a `any`.
export type TopItem = TopTrackItem | TopArtistItem | TopAlbumItem;

// forma común a la que se normaliza cualquier cosa de la biblioteca (top,
// búsqueda o discografía) para que los generators la traten igual
export interface LibraryItem {
  // `${kind}:${id}` — los ids de Spotify no chocan entre tipos, pero el
  // prefijo lo deja explícito y sirve de clave de deduplicación
  key: string;
  kind: ItemKind;
  id: string;
  name: string;
  subtitle: string;
  imageUrl: string | null;
  playCount: number;
  totalMs: number;
  // solo para tracks: duración real, la usan los generators que necesitan
  // convertir tiempo a número de escuchas
  durationMs?: number;
}

export const itemKey = (kind: ItemKind, id: string) => `${kind}:${id}`;

// las dos cifras que trae cualquier fila con stats, sea o no de la biblioteca
type MetricCounts = Pick<LibraryItem, 'playCount' | 'totalMs'>;

export function metricValue(item: MetricCounts, metric: RankingMetric): number {
  return metric === 'plays' ? item.playCount : item.totalMs;
}

// orden descendente por la métrica elegida; la otra desempata
export function compareByMetric(metric: RankingMetric) {
  const other: RankingMetric = metric === 'plays' ? 'time' : 'plays';
  return (a: MetricCounts, b: MetricCounts) =>
    metricValue(b, metric) - metricValue(a, metric) || metricValue(b, other) - metricValue(a, other);
}

// normaliza una entrada de /stats/top-* según la pestaña que la pidió
export function fromTopItem(raw: TopItem, tab: EntityTab): LibraryItem | null {
  if (tab === 'tracks') {
    const t = raw as TopTrackItem;
    if (!t.track) return null;
    return {
      key: itemKey('track', t.trackId), kind: 'track', id: t.trackId, name: t.track.name,
      subtitle: t.track.artists.map((a) => a.name).join(', '),
      imageUrl: t.track.album?.imageUrl ?? null, playCount: t.playCount, totalMs: t.totalMs,
      durationMs: t.track.durationMs,
    };
  }
  if (tab === 'artists') {
    const a = raw as TopArtistItem;
    if (!a.artist) return null;
    return {
      key: itemKey('artist', a.artistId), kind: 'artist', id: a.artistId, name: a.artist.name,
      subtitle: a.artist.genres[0] ?? '', imageUrl: a.artist.imageUrl,
      playCount: a.playCount, totalMs: a.totalMs,
    };
  }
  const al = raw as TopAlbumItem;
  if (!al.album) return null;
  // álbum → sus artistas (la convención de las filas) y el año, que es lo que traía antes
  const year = al.album.releaseDate?.slice(0, 4);
  return {
    key: itemKey('album', al.albumId), kind: 'album', id: al.albumId, name: al.album.name,
    subtitle: [al.artists?.map((a) => a.name).join(', '), year].filter(Boolean).join(' · '), imageUrl: al.album.imageUrl,
    playCount: al.playCount, totalMs: al.totalMs,
  };
}
