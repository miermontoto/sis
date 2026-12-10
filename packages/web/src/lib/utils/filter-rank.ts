// diferencia de puesto de una fila del top de artistas con el eje (sólo principal,
// grupos) contra el mismo top sin él: es lo que enseña la columna de puesto de /top
// mientras hay un filtro de artistas encendido
import type { TopArtistItem } from '@sis/shared';

export interface FilterRankChange {
  // puestos ganados (+) o perdidos (−) frente al ranking sin filtros
  change: number;
  // sin filtros la fila no llegaba a la lista (fuera del top pedido)
  outside: boolean;
}

// puesto (desde 1) de cada artista en el ranking sin filtros
export const baselineRanks = (plain: readonly TopArtistItem[]): ReadonlyMap<string, number> =>
  new Map(plain.map((a, i) => [a.artistId, i + 1]));

// un grupo se compara con el mejor puesto que tenía cualquiera de sus miembros
export function filterRankChange(item: TopArtistItem, rank: number, baseline: ReadonlyMap<string, number>): FilterRankChange {
  const ids = item.group?.members.map(m => m.id) ?? [item.artistId];
  const best = Math.min(...ids.map(id => baseline.get(id) ?? Infinity));
  return Number.isFinite(best) ? { change: best - rank, outside: false } : { change: 0, outside: true };
}
