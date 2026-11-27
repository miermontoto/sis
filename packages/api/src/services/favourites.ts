// puesto "por defecto" de los favoritos (shared/favourites.ts): cuánto vale cada elección
// según la escucha del DUEÑO de la lista, con su métrica de ranking. Es un escaneo del
// periodo por lista, así que sólo se pide con ?ranks=1 (el ajuste favouritesDefaultRank
// del que mira) y cada lista va en su propia lectura, en paralelo en el pool
import { getDb } from '../db/connection.js';
import { dbRead } from '../db/read-pool.js';
import { storedSetting } from './user-settings.js';
import { favouriteItemId, type EntityType, type FavouriteList, type FavouritePick } from '@sis/shared';
import type { Sort } from '../db/queries/index.js';

const ownerSort = (userId: number): Sort => (storedSetting(getDb(), userId, 'rankingMetric') === 'plays' ? 'plays' : 'time');

export async function withDefaultRanks(lists: FavouriteList[], userId: number): Promise<FavouriteList[]> {
  const sort = ownerSort(userId);
  return Promise.all(lists.map(async list => ({
    ...list,
    defaultRanks: await dbRead('getFavouriteDefaultRanks', userId, list.type, list.basis, list.span, list.items.map(favouriteItemId), sort),
  })));
}

export async function picksWithDefaultRanks(picks: FavouritePick[], userId: number, type: EntityType, entityId: string): Promise<FavouritePick[]> {
  const sort = ownerSort(userId);
  return Promise.all(picks.map(async pick => ({
    ...pick,
    defaultRank: (await dbRead('getFavouriteDefaultRanks', userId, type, pick.basis, pick.span, [entityId], sort))[0],
  })));
}
