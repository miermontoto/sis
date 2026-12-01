// sube con cada rename de un tema o un álbum (utils/rename-entity.ts): el nombre va dentro
// de casi todo lo cacheado, así que las vistas releen con él vía attributionVersion()
let changeVersion = $state(0);

export const entityNames = {
  get changeVersion() { return changeVersion; },
  notifyChange() { changeVersion++; },
};
