<script lang="ts">
  // safe areas de ios como tokens (columna lateral del iPhone Duo + rail de pestañas nativo)
  import '@platform/ui/safe-area.css';
  // primitivas css compartidas de la plataforma: sin inflado de texto de ios, anti-zoom de ios
  // en inputs, utilidades safe-area lateral y reveal-en-táctil. ver platform/README → convenciones web
  import '@platform/ui/base.css';
  import '../app.css';
  import { nativeTabBar, NATIVE_TABRAIL_CLASS, type NativeTabAnchor } from '@platform/mobile/native-tab-bar';
  import { mobileLayout, MOBILE_QUERY } from '$lib/stores/mobile-layout.svelte';
  // el store del tema vive desde el arranque: es quien sigue al sistema (y a otras
  // pestañas) cuando la preferencia es 'system'
  import '$lib/stores/theme.svelte';
  import { page } from '$app/state';
  import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
  import { trackNavigations } from '@platform/observability/browser';
  import { restoreScrollOnPopstate } from '$lib/utils/scroll-restore';
  import type { Snippet } from 'svelte';
  import SearchModal from '$lib/components/SearchModal.svelte';
  import NowPlaying from '$lib/components/NowPlaying.svelte';
  import ContextMenu from '$lib/components/ContextMenu.svelte';
  import PlaylistPicker from '$lib/components/PlaylistPicker.svelte';
  import EntityHoverCard from '$lib/components/EntityHoverCard.svelte';
  import MergeEntityModal from '$lib/components/MergeEntityModal.svelte';
  import CollectionModal from '$lib/components/CollectionModal.svelte';
  import CollectionMembersModal from '$lib/components/CollectionMembersModal.svelte';
  import RelateArtistModal from '$lib/components/RelateArtistModal.svelte';
  import CreditsModal from '$lib/components/CreditsModal.svelte';
  import KeyboardShortcutsHelp from '$lib/components/KeyboardShortcutsHelp.svelte';
  import Toast from '$lib/components/Toast.svelte';
  import Wordmark from '$lib/components/Wordmark.svelte';
  import { NAV_GROUPS } from '$lib/nav';
  import { apiBase, api, invalidateHistoryBoundCache, loadSettings, getNowPlayingDisplay, onNowPlayingDisplayChange, getSessionTrackingDisplay, onSessionTrackingDisplayChange, getSidebarCollapsed, setSidebarCollapsed, onSidebarCollapsedChange, type MeResponse, type NowPlayingDisplay, type SessionTrackingDisplay } from '$lib/api';
  import { nowPlayingStore } from '$lib/stores/now-playing.svelte';
  import { creditsModal } from '$lib/stores/credits-modal.svelte';
  import { projectionsStore } from '$lib/stores/projections.svelte';
  import { playUpdatesStore } from '$lib/stores/play-updates.svelte';
  import { statFlashStore } from '$lib/stores/stat-flash.svelte';
  import { closedChartsStore } from '$lib/stores/closed-charts.svelte';
  import ProjectedChanges from '$lib/components/ProjectedChanges.svelte';
  import MobilePlayer from '$lib/components/MobilePlayer.svelte';
  import IconArtist from '$lib/icons/IconArtist.svelte';
  import FriendsActivity from '$lib/components/FriendsActivity.svelte';
  import UserMenu from '$lib/components/UserMenu.svelte';
  import IconMenuDots from '$lib/icons/IconMenuDots.svelte';
  import { mergeModal } from '$lib/stores/merge-modal.svelte';
  import { collectionModal } from '$lib/stores/collection-modal.svelte';
  import { artistCompare } from '$lib/stores/artist-compare.svelte';
  import { pickedVersusHref } from '$lib/utils/artist-versus';
  import { collectionsStore } from '$lib/stores/collections.svelte';
  import { hiddenStore } from '$lib/stores/hidden.svelte';
  import { trackMoves } from '$lib/stores/track-moves.svelte';
  import { relateModal } from '$lib/stores/relate-modal.svelte';
  import { shortcutStore } from '$lib/stores/keyboard-shortcuts.svelte';
  import { prewarmer, setUser, hydrateUser, bootCleanup } from '$lib/cache';
  import { hasInstance, instanceOrigin, APP_LINK_HOSTS } from '$lib/instance';

  // hidrata el namespace del cache antes de cualquier apiFetch para que
  // /me, /settings, /version hagan hit cuando vuelves al app.
  hydrateUser();
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { chooseFit, sameFit, type FitChoice, type FitSizes } from '$lib/utils/sidebar-fit';
  import { positionPopover } from '$lib/utils/popover';
  import { pwaInfo } from 'virtual:pwa-info';

  // estado del modal global de merge (abierto desde el menú contextual).
  // Sincroniza bidireccionalmente con el store: abre al set target, cierra al
  // dismissar el modal.
  let mergeModalShow = $state(false);
  $effect(() => {
    mergeModalShow = mergeModal.target !== null;
  });
  $effect(() => {
    if (!mergeModalShow && mergeModal.target) mergeModal.close();
  });

  // ídem para el modal de colecciones, que abre el menú contextual de un álbum o un
  // tema (la entrada sólo aparece si su artista tiene alguna: ver collectionsStore)
  let collectionModalShow = $state(false);
  $effect(() => {
    collectionModalShow = collectionModal.target !== null;
  });
  $effect(() => {
    if (!collectionModalShow && collectionModal.target) collectionModal.close();
  });

  // buscador de "comparar con…". `kept` se fija aquí y no con un {@const} en el template: el
  // {@const} es un derived que relee el store, y el buscador se cierra (target a null) antes
  // de llamar a onPick
  let comparePick = $derived.by(() => {
    const kept = artistCompare.target;
    return kept && {
      types: ['artist' as const],
      placeholder: `Compare ${kept.name} with…`,
      onPick: (entity: { id: string }) => goto(pickedVersusHref(kept, entity.id)),
    };
  });

  // buscador de "move to album…": mismo patrón, `kept` fijado antes de que cerrar lo vacíe.
  // Una colección no es destino (sus temas son de sus miembros): el servidor la rechaza
  let movePick = $derived.by(() => {
    const kept = trackMoves.target;
    return kept && {
      types: ['album' as const],
      placeholder: `Move ${kept.name} to…`,
      onPick: (album: { id: string; name: string }) => { void trackMoves.move(kept.id, album.name, album.id); },
    };
  });

  // ídem para el modal de relaciones soft entre artistas
  let relateModalShow = $state(false);
  $effect(() => {
    relateModalShow = relateModal.target !== null;
  });
  $effect(() => {
    if (!relateModalShow && relateModal.target) relateModal.close();
  });

  const CONNECT_ROUTE = '/connect';
  // vistas de contenido estático: no hablan con la api, así que en el apk tampoco
  // necesitan instancia (el picker enlaza a la guía antes de que haya servidor)
  const STATIC_ROUTES = new Set(['/guide', '/privacy', '/support']);

  // spans de carga y de cada navegación: los fetch de sus load cuelgan de ellos en la traza
  trackNavigations({ beforeNavigate, afterNavigate });
  // atrás/adelante: la posición guardada se aplica cuando la vista ya ha cargado
  restoreScrollOnPopstate({ beforeNavigate, afterNavigate });

  let { children }: { children: Snippet } = $props();
  let authChecked = $state(false);
  let authCheckDone = false;
  let showSearch = $state(false);
  let user = $state<MeResponse | null>(null);
  let appVersion = $state('');
  let showUserMenu = $state(false);
  // el menú de usuario lo abrió el hover (no un click): no hace falta que sea
  // reactivo, solo lo lee el click para no cerrar lo que el ratón acaba de abrir
  let userMenuFromHover = false;
  let expandedGroup = $state<string | null>(null);
  let userMenuRef = $state<HTMLElement | null>(null);
  let mobileUserMenuRef = $state<HTMLElement | null>(null);
  let railUserMenuRef = $state<HTMLElement | null>(null);
  let tabbarRef = $state<HTMLElement | null>(null);
  let nowPlayingDisplay = $state<NowPlayingDisplay>('auto');
  let sessionTrackingDisplay = $state<SessionTrackingDisplay>('all');
  // rail izquierdo colapsado (solo iconos): preferencia de escritorio persistida
  let sidebarCollapsed = $state<boolean>(getSidebarCollapsed());
  let sidebarEl = $state<HTMLElement | null>(null);
  let sidebarSpacerEl = $state<HTMLElement | null>(null);
  let navEl = $state<HTMLElement | null>(null);
  let npWrapEl = $state<HTMLElement | null>(null);
  // ajuste vertical (utils/sidebar-fit): qué partes plegables van compactas.
  // Se elige con las alturas medidas de cada parte en cada modo, no con un
  // "¿desborda?" booleano, para que la decisión no se realimente
  let fitChoice = $state<FitChoice>({ navCompact: false, npInline: false });
  const fitSizes: FitSizes = { base: 0 };
  let navCompact = $derived(fitChoice.navCompact);
  let npInline = $derived(nowPlayingDisplay === 'compact' || (nowPlayingDisplay === 'auto' && fitChoice.npInline));

  const unsubNpDisplay = onNowPlayingDisplayChange((v) => { nowPlayingDisplay = v; });
  const unsubSidebarCollapsed = onSidebarCollapsedChange((v) => { sidebarCollapsed = v; });
  const unsubSessionTracking = onSessionTrackingDisplayChange(() => {
    sessionTrackingDisplay = getSessionTrackingDisplay();
    if (sessionTrackingDisplay !== 'off') projectionsStore.startPolling();
    else projectionsStore.stopPolling();
  });
  onDestroy(() => { nowPlayingStore.stopPolling(); projectionsStore.stopPolling(); unsubNpDisplay(); unsubSessionTracking(); unsubSidebarCollapsed(); });

  // alterna el rail colapsado; el setter persiste (localStorage + PUT /settings)
  function toggleSidebar() { setSidebarCollapsed(!sidebarCollapsed); }

  // badge de usuario: en el rail solo se ve la foto y el menú no cabe (64px, con
  // overflow oculto), así que al pulsarla expandimos el rail y abrimos el menú
  // ya legible; expandido, simplemente lo alterna.
  function handleUserBadgeClick() {
    if (sidebarCollapsed) {
      setSidebarCollapsed(false);
      showUserMenu = true;
      return;
    }
    // si lo abrió el hover, el click no lo cierra: sería cerrarlo justo al ir a
    // pulsarlo. El segundo click ya sí alterna, y salirse con el ratón lo cierra
    if (userMenuFromHover) {
      userMenuFromHover = false;
      return;
    }
    showUserMenu = !showUserMenu;
  }

  // ...y también al pasar el ratón, como el resto de popovers de la app
  // (HoverPopover). Solo con puntero real: en táctil el primer tap dispara
  // pointerenter + click y el menú se abriría y cerraría de una. Con el rail
  // colapsado no se abre en hover: ahí el badge es un botón que expande.
  function handleUserBadgeEnter(e: PointerEvent) {
    if (e.pointerType === 'touch' || sidebarCollapsed) return;
    userMenuFromHover = !showUserMenu;
    showUserMenu = true;
  }
  function handleUserBadgeLeave(e: PointerEvent) {
    if (e.pointerType === 'touch') return;
    userMenuFromHover = false;
    showUserMenu = false;
  }

  onMount(async () => {
    if (pwaInfo) {
      const { registerSW } = await import('virtual:pwa-register');
      registerSW({ immediate: true });
    }
  });

  // oauth móvil (apk): el deep link info.mier.sis://auth/callback?code=... llega
  // tras el login en el browser del sistema; canjear el código por la cookie de
  // sesión (CapacitorHttp → cookie jar nativo) y recargar la spa autenticada.
  // el scheme replica MOBILE_SCHEME de la api (copia mínima, sin lib compartida);
  // es de la app, no de la instancia: cualquier instancia redirige a él y el
  // canje va contra la que esté elegida.
  onMount(async () => {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return;
    // tinta las system bars (status + navigation) con el fondo del tema (--bg)
    const { observeSystemBars } = await import('@platform/mobile/system-bars');
    observeSystemBars({ backgroundVar: '--bg' });
    const { onAppLink, onAuthDeepLink } = await import('@platform/mobile/deep-link');
    // app links https: navegar a la ruta del link (compartidos /s /u /artist...).
    // sólo los dominios propios (oficial + alias sis.mier.info): el host va en
    // el manifest y el assetlinks lleva la firma del apk, así que los links de
    // otra instancia abren en el browser
    for (const host of APP_LINK_HOSTS) await onAppLink(host, (path) => goto(path));
    await onAuthDeepLink('info.mier.sis', async (url) => {
      const code = url.searchParams.get('code');
      if (!code) return;
      const res = await fetch(`${instanceOrigin()}/auth/mobile/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      if (res.ok) window.location.href = '/';
      else console.error('[auth] canje del código móvil falló:', res.status);
    });
    // volver al apk: el resume nativo es el contrato; que el webview lo traduzca a
    // visibilitychange depende de la plataforma. Las dos vías llegan al mismo guard
    const { App } = await import('@capacitor/app');
    await App.addListener('resume', () => nowPlayingStore.refreshIfStale());
  });

  // volver a la pestaña o a la ventana (con spotify al lado, saltar de tema allí
  // y volver aquí no oculta la pestaña): el store decide si su lectura es vieja
  function refreshNowPlayingOnFocus() {
    if (document.visibilityState === 'visible') nowPlayingStore.refreshIfStale();
  }

  // la tarjeta vive en el layout y no remonta: corregir unos créditos tiene que releerla
  $effect(() => {
    if (creditsModal.changeVersion) untrack(() => nowPlayingStore.refreshAfterCreditChange());
  });

  $effect(() => {
    if (sessionTrackingDisplay === 'off') return;
    nowPlayingStore.trackId;
    projectionsStore.onTrackChange();
  });

  // el cambio de tema lee las proyecciones antes de que el play saliente aterrice
  // (el volcado va 8-75s detrás del corte), así que se releen cuando el servidor
  // lo confirma: es esa lectura la que mueve los puestos y suelta los momentos.
  // Con el play ya en el historial caduca también lo que vale hasta que éste
  // cambia (tarjeta de hover y ranks, ver HISTORY_BOUND_PREFIXES): ninguna vista
  // lo relee, así que sin esto la tarjeta seguía con las cifras de antes
  let lastConfirmedSeq = 0;

  $effect(() => {
    const batch = playUpdatesStore.confirmed;
    if (!batch || batch.seq <= lastConfirmedSeq) return;
    lastConfirmedSeq = batch.seq;
    void invalidateHistoryBoundCache();
    if (untrack(() => sessionTrackingDisplay) !== 'off') projectionsStore.refresh();
  });

  // alto del panel inferior móvil (mini player + pestañas web): el hueco que el
  // contenido deja al pie sale de aquí y no de una constante (7.5rem dejaba 36px
  // bajo la banda de sesión). Con la barra nativa de ios las pestañas web miden 0
  // y app.css suma --bottom-chrome, así que la barra no se cuenta dos veces.
  // border-box: con el rail del Duo el panel lleva la safe area como padding, y
  // entrar o salir de él (abrir o plegar) no cambia la caja de contenido
  $effect(() => {
    const el = sidebarEl;
    if (!el) return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty('--mobile-dock-h', `${el.offsetHeight}px`));
    ro.observe(el, { box: 'border-box' });
    return () => { ro.disconnect(); root.style.removeProperty('--mobile-dock-h'); };
  });

  // El parpadeo se dispara una sola vez, aquí, y no en cada vista que parchea:
  // el play toca al track, a su álbum y a sus artistas, y cualquiera de esos
  // ids puede estar pintado en varios sitios a la vez. Las vistas sólo
  // preguntan por id (statFlashStore.isFlashing)
  let lastFlashSeq = 0;

  $effect(() => {
    const update = playUpdatesStore.optimistic;
    if (!update || update.seq <= lastFlashSeq) return;
    lastFlashSeq = update.seq;
    statFlashStore.flash([update.trackId, ...update.albumIds, ...update.artistIds]);
  });

  $effect(() => {
    const el = sidebarEl;
    const spacer = sidebarSpacerEl;
    const nav = navEl;
    if (!el || !spacer || !nav) return;
    // alto real del contenido: el spacer (flex: 1) absorbe el hueco libre, así
    // que restándolo sale lo que ocupa la columna aunque quepa de sobra
    const contentHeight = () => el.scrollHeight - spacer.offsetHeight;
    let applying = false;
    const check = async () => {
      if (applying) return;
      // mide cada parte en el modo en que está pintada; el otro modo conserva
      // su última medida, o sigue desconocido hasta que se pinte
      const navH = nav.offsetHeight;
      fitSizes[navCompact ? 'navCompact' : 'navFull'] = navH;
      const npH = npWrapEl?.offsetHeight ?? 0;
      if (npWrapEl?.querySelector('.np')) fitSizes[npInline ? 'npInline' : 'npFull'] = npH;
      else { fitSizes.npFull = npH; fitSizes.npInline = npH; } // sin tarjeta, los dos modos miden lo mismo
      fitSizes.base = contentHeight() - navH - npH;
      const next = chooseFit(el.clientHeight, fitSizes, { navCompact, npInline });
      if (sameFit(next, fitChoice)) return;
      applying = true;
      fitChoice = next;
      await tick();
      applying = false;
      check(); // lo recién pintado ya tiene medida: quizá cabe otra combinación
    };
    untrack(check);
    const ro = new ResizeObserver(() => check());
    ro.observe(el);
    ro.observe(spacer);
    ro.observe(nav);
    const mo = new MutationObserver(() => check());
    mo.observe(el, { childList: true, subtree: true });
    return () => { ro.disconnect(); mo.disconnect(); };
  });

  // al cambiar el ancho del rail, o al entrar o salir de la columna del Duo (la tarjeta
  // entera suma su fila del siguiente tema), cambian las alturas: olvida las medidas de
  // los modos que no están pintados para que se vuelvan a sondear
  $effect(() => {
    sidebarCollapsed;
    playerColumn;
    untrack(() => {
      delete fitSizes[navCompact ? 'navFull' : 'navCompact'];
      delete fitSizes[npInline ? 'npFull' : 'npInline'];
    });
  });

  function handleClickOutside(e: MouseEvent) {
    if (showUserMenu && ![userMenuRef, mobileUserMenuRef, railUserMenuRef].some(el => el?.contains(e.target as Node))) {
      showUserMenu = false;
    }
    if (expandedGroup && !tabbarRef?.contains(e.target as Node) && !navEl?.contains(e.target as Node)) {
      expandedGroup = null;
    }
  }

  function handleEscape(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    expandedGroup = null;
    showUserMenu = false;
  }

  $effect(() => {
    if (showUserMenu || expandedGroup) {
      document.addEventListener('click', handleClickOutside, true);
      document.addEventListener('keydown', handleEscape);
      return () => {
        document.removeEventListener('click', handleClickOutside, true);
        document.removeEventListener('keydown', handleEscape);
      };
    }
  });

  // al recuperar sitio el nav vuelve a expandirse y su desplegable deja de existir
  $effect(() => {
    if (!navCompact) expandedGroup = null;
  });

  // rutas sin chrome ni auth gate: login + picker de instancia (apk) + vistas
  // públicas de share links + guía, privacidad y soporte (deben ser accesibles sin
  // sesión: las stores exigen las urls de soporte y privacidad, y la guía es su
  // marketing url)
  function isBareRoute(pathname: string): boolean {
    return pathname === '/login' || pathname === CONNECT_ROUTE || STATIC_ROUTES.has(pathname) || pathname.startsWith('/s/');
  }

  $effect(() => {
    // apk sin instancia elegida: nada tiene a quién preguntar, ni el login.
    // va antes que el gate de auth porque /login también es bare
    if (!hasInstance() && page.url.pathname !== CONNECT_ROUTE && !STATIC_ROUTES.has(page.url.pathname)) {
      goto(CONNECT_ROUTE);
      return;
    }
    if (isBareRoute(page.url.pathname)) {
      authChecked = true;
      return;
    }
    if (authCheckDone) return;
    authCheckDone = true;
    fetch(`${apiBase()}/health`)
      .then((res) => {
        if (res.status === 401) goto('/login?returnTo=' + encodeURIComponent(page.url.pathname + page.url.search));
        else {
          Promise.all([loadSettings(), api.me().then(m => { user = m; }), api.version().then(v => { appVersion = v.version; }).catch(() => {})]).finally(() => {
            authChecked = true;
            nowPlayingDisplay = getNowPlayingDisplay();
            sessionTrackingDisplay = getSessionTrackingDisplay();
            sidebarCollapsed = getSidebarCollapsed();
            closedChartsStore.refresh();
            // pulsar una push en el apk lleva a su ruta (en web lo hace el service worker)
            void import('$lib/push').then(({ listenPushTaps }) => listenPushTaps((route) => goto(route)));
            // el índice de colecciones se carga una vez: es lo que deja al menú contextual
            // decidir de forma síncrona si ofrece "add to collection". Sólo tras el gate:
            // pedido en onMount corría también en /login y su 401 lo recargaba en bucle
            collectionsStore.ensure();
            // lo oculto de los rankings, por lo mismo: el menú dice "Hide" o "Show" sin pedir nada
            hiddenStore.ensure();
            // los temas movidos de álbum: el menú ofrece deshacer sin pedir nada
            trackMoves.ensure();
            nowPlayingStore.startPolling();
            if (sessionTrackingDisplay !== 'off') projectionsStore.startPolling();
            // namespacing del cache por usuario + limpieza foreign/LRU + prewarming
            setUser(user?.userId ?? user?.spotifyId ?? null);
            bootCleanup();
            prewarmer.start();
          });
        }
      })
      .catch(() => {
        authChecked = true;
      });
  });

  $effect(() => {
    function handleKeydown(e: KeyboardEvent) {
      shortcutStore.handleKeydown(e, {
        openSearch: () => { showSearch = true; },
        isSearchOpen: () => showSearch,
      });
    }
    window.addEventListener('keydown', handleKeydown);
    return () => window.removeEventListener('keydown', handleKeydown);
  });

  // grupos del nav en $lib/nav (los comparte el buscador para saltar a una página)
  const navGroups = NAV_GROUPS;

  const nav = navGroups.flatMap(group => group.items);
  const desktopNavGroups = navGroups.filter(g => !('desktopHidden' in g));
  const mobileNavGroups = navGroups
    .map(g => ({ label: g.label, symbol: g.symbol, items: g.items.filter(i => !('mobileHidden' in i)) }))
    .filter(g => g.items.length > 0);

  // app de ios: las pestañas móviles las pinta la barra nativa con liquid glass (rail lateral en el
  // iPhone Duo, también con el layout de escritorio), una por grupo con su sf symbol (solo símbolos
  // de ios <= 15, el deployment target). id = label del grupo: el toque hace lo mismo que el de la
  // pestaña web (navegar o abrir el desplegable del grupo). la barra web queda oculta (app.css).
  // compactQuery es MOBILE_QUERY (stores/mobile-layout), la del @media del layout móvil de app.css
  const nativeTabs = mobileNavGroups.map(g => ({ id: g.label, title: g.label, symbol: g.symbol }));

  // rail del Duo (html.native-tabrail, lo pone y lo quita la acción nativeTabBar al
  // girar, abrir o plegar): con la nav en el rail, el sidebar de escritorio se queda
  // sin ella y la tarjeta del pie suma los extras de la columna (NowPlaying column).
  // Plegado (64px) sigue siendo el rail de siempre
  let tabRail = $state(false);
  $effect(() => {
    const root = document.documentElement;
    const sync = () => { tabRail = root.classList.contains(NATIVE_TABRAIL_CLASS); };
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => mo.disconnect();
  });
  let playerColumn = $derived(tabRail && !mobileLayout.current && !sidebarCollapsed);
  const activeGroupLabel = $derived(mobileNavGroups.find(g => isGroupActive(g))?.label ?? null);

  // cápsula de acciones de la columna del Duo, encima del rail: atrás (lo resuelve el nativo contra
  // el historial del webview) y buscar siempre, así que sobran la cabecera móvil y el buscador del
  // sidebar (app.css). la cuenta solo en la exterior (layout móvil), donde sin cabecera no queda
  // avatar; en la interior apaisada la lleva el badge del sidebar
  const NATIVE_BACK_TITLE = 'Back';
  const SEARCH_ACTION = { id: 'search', title: 'Search', symbol: 'magnifyingglass' };
  const ACCOUNT_ACTION = { id: 'account', title: 'Account', symbol: 'person.crop.circle' };
  // hueco entre el botón nativo y el menú que sale a su lado
  const RAIL_MENU_GAP_PX = 8;
  const nativeActions = $derived(mobileLayout.current && user?.authenticated ? [SEARCH_ACTION, ACCOUNT_ACTION] : [SEARCH_ACTION]);
  let railAccount = $derived(tabRail && mobileLayout.current);
  // dónde sale el menú de cuenta de la columna: hacia dentro de la pantalla y con su pie al del botón
  let railMenuAt = $state<{ left?: string; right?: string; bottom: string } | null>(null);

  function onNativeAction(id: string, anchor: NativeTabAnchor) {
    if (id === SEARCH_ACTION.id) {
      showSearch = true;
      return;
    }
    if (id !== ACCOUNT_ACTION.id) return;
    const onRight = anchor.x + anchor.width / 2 > window.innerWidth / 2;
    railMenuAt = {
      left: onRight ? undefined : `${anchor.x + anchor.width + RAIL_MENU_GAP_PX}px`,
      right: onRight ? `${window.innerWidth - anchor.x + RAIL_MENU_GAP_PX}px` : undefined,
      bottom: `${window.innerHeight - anchor.y - anchor.height}px`,
    };
    showUserMenu = !showUserMenu;
  }

  function onNativeTab(label: string) {
    const group = mobileNavGroups.find(g => g.label === label);
    if (group) handleGroupTap(group);
  }

  function isNavActive(href: string) {
    return page.url.pathname === href || (href !== '/' && page.url.pathname.startsWith(href));
  }

  function isGroupActive(group: typeof mobileNavGroups[number]) {
    return group.items.some(i => isNavActive(i.href));
  }

  // icono con el que se representa un grupo compactado (pestaña móvil, renglón
  // del nav compacto): el del item activo si estás dentro, si no el del primero
  function groupIcon(group: typeof mobileNavGroups[number]) {
    return (group.items.find(i => isNavActive(i.href)) ?? group.items[0]).icon;
  }

  // desplegable del nav compacto: se abre al pasar el ratón (puntero real; en
  // táctil manda el click, si no el primer tap abre y cierra), mismo contrato
  // que HoverPopover
  function hoverGroup(e: PointerEvent, label: string | null) {
    if (e.pointerType === 'touch') return;
    expandedGroup = label;
  }

  function handleGroupTap(group: typeof mobileNavGroups[number]) {
    if (group.items.length === 1) {
      goto(group.items[0].href);
      expandedGroup = null;
    } else {
      expandedGroup = expandedGroup === group.label ? null : group.label;
    }
  }

</script>

<svelte:window onfocus={refreshNowPlayingOnFocus} />
<svelte:document onvisibilitychange={refreshNowPlayingOnFocus} />

{#if isBareRoute(page.url.pathname)}
  {@render children()}
{:else if authChecked}
  <div class="app-layout" class:sidebar-collapsed={sidebarCollapsed}>
    <aside class="sidebar" bind:this={sidebarEl}>
      <div class="sidebar-top">
        <div class="sidebar-head">
          <div class="sidebar-logo">
            <a href="/" class="sidebar-logo-mark" class:active={isNavActive('/')} aria-current={isNavActive('/') ? 'page' : undefined} title="Dashboard"><Wordmark /></a>
          </div>
          <button
            type="button"
            class="sidebar-collapse-toggle"
            onclick={toggleSidebar}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-pressed={sidebarCollapsed}
          >
            <span aria-hidden="true">{sidebarCollapsed ? '»' : '«'}</span>
          </button>
        </div>
        <button class="sidebar-search" onclick={() => showSearch = true} title="Search">
          <span class="sidebar-search-icon">?</span>
          <span class="sidebar-search-label">Search</span>
          <kbd>⌘K</kbd>
        </button>
      </div>
      <nav class="sidebar-nav sidebar-nav--desktop" class:sidebar-nav--compact={navCompact} bind:this={navEl} aria-label="Primary navigation">
        {#each desktopNavGroups as group}
          {#if navCompact}
            <!-- el control accesible es el botón; el div sólo capta el hover del ratón -->
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div
              class="sidebar-nav-group"
              onpointerenter={(e) => hoverGroup(e, group.label)}
              onpointerleave={(e) => hoverGroup(e, null)}
            >
              <button
                type="button"
                class="sidebar-nav-group-btn"
                class:active={isGroupActive(group)}
                aria-haspopup="true"
                aria-expanded={expandedGroup === group.label}
                title={group.label}
                onclick={() => handleGroupTap(group)}
              >
                <span class="sidebar-nav-icon" aria-hidden="true">{groupIcon(group)}</span>
                <span class="sidebar-nav-label">{group.label}</span>
                <span class="sidebar-nav-chevron" aria-hidden="true">›</span>
              </button>
              {#if expandedGroup === group.label}
                <div class="sidebar-nav-flyout" use:positionPopover={'right'}>
                  <div class="sidebar-nav-flyout-panel">
                    <span class="sidebar-nav-heading">{group.label}</span>
                    {#each group.items as item}
                      <a href={item.href} class:active={isNavActive(item.href)} title={item.label} onclick={() => expandedGroup = null}>
                        <span class="sidebar-nav-icon" aria-hidden="true">{item.icon}</span>
                        <span>{item.label}</span>
                      </a>
                    {/each}
                  </div>
                </div>
              {/if}
            </div>
          {:else}
            <div class="sidebar-nav-section">
              <span class="sidebar-nav-heading">{group.label}</span>
              {#each group.items as item}
                <a href={item.href} class:active={isNavActive(item.href)} title={item.label}>
                  <span class="sidebar-nav-icon" aria-hidden="true">{item.icon}</span>
                  <span>{item.label}</span>
                </a>
              {/each}
            </div>
          {/if}
        {/each}
      </nav>
      <MobilePlayer sessionTracking={sessionTrackingDisplay} />
      <nav
        class="mobile-tabbar"
        bind:this={tabbarRef}
        aria-label="Primary navigation"
        use:nativeTabBar={{
          tabs: nativeTabs,
          selected: activeGroupLabel,
          onSelect: onNativeTab,
          backTitle: NATIVE_BACK_TITLE,
          actions: nativeActions,
          onAction: onNativeAction,
          compactQuery: MOBILE_QUERY,
        }}
      >
        {#each mobileNavGroups as group}
          <div class="mobile-tab-group">
            <button
              type="button"
              class="mobile-tab-btn"
              class:active={isGroupActive(group)}
              onclick={() => handleGroupTap(group)}
            >
              <span class="sidebar-nav-icon" aria-hidden="true">{groupIcon(group)}</span>
              <span>{group.label}</span>
            </button>
            {#if expandedGroup === group.label && group.items.length > 1}
              <div class="mobile-tab-popup">
                {#each group.items as item}
                  <a
                    href={item.href}
                    class:active={isNavActive(item.href)}
                    onclick={() => expandedGroup = null}
                  >
                    <span class="sidebar-nav-icon" aria-hidden="true">{item.icon}</span>
                    <span>{item.label}</span>
                  </a>
                {/each}
              </div>
            {/if}
          </div>
        {/each}
      </nav>
      <div class="sidebar-spacer" bind:this={sidebarSpacerEl}></div>
      <div class="sidebar-friends">
        <FriendsActivity />
      </div>
      {#if sessionTrackingDisplay !== 'off' && (projectionsStore.data?.sessionTrackCount ?? 0) > 0}
        <div class="sidebar-projections">
          <ProjectedChanges />
        </div>
      {/if}
      <!-- la tarjeta va al pie, también en la columna del Duo: arriba quedaba pegada al buscador y,
           entera a la fuerza, dejaba la sesión sin alto. ahí, con sitio, suma el siguiente tema y el
           último en reposo; sin él pasa a línea con el mismo ajuste que el escritorio -->
      {#if nowPlayingDisplay !== 'off'}
        <div class="sidebar-now-playing" bind:this={npWrapEl}>
          <NowPlaying compact rail={sidebarCollapsed} inline={npInline} column={playerColumn} />
        </div>
      {/if}
      {#if user?.authenticated}
        <!-- el control accesible es el botón; el div solo capta el hover del ratón -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="sidebar-user-wrap"
          bind:this={userMenuRef}
          onpointerenter={handleUserBadgeEnter}
          onpointerleave={handleUserBadgeLeave}
        >
          <!-- ancla del menú: el hueco lateral lo pone el wrap, así que el panel
               se posiciona contra esta caja (la del badge) y no contra el gutter -->
          <div class="sidebar-user-anchor">
            <button
              class="sidebar-user"
              class:sidebar-user--open={showUserMenu}
              aria-expanded={showUserMenu}
              aria-haspopup="true"
              onclick={handleUserBadgeClick}
            >
              {#if user.imageUrl}
                <img class="sidebar-user-avatar" src={user.imageUrl} alt="" />
              {:else}
                <div class="sidebar-user-avatar sidebar-user-avatar--empty"><IconArtist size={16} /></div>
              {/if}
              <div class="sidebar-user-info">
                <span class="sidebar-user-name">{user.displayName ?? user.spotifyId}</span>
                <span class="sidebar-user-id">{user.spotifyId}</span>
              </div>
              <span class="sidebar-user-dots"><IconMenuDots size={16} /></span>
              {#if user.isAdmin}<span class="sidebar-admin-badge">admin</span>{/if}
            </button>
            {#if showUserMenu}
              <UserMenu {user} onnavigate={() => showUserMenu = false} />
            {/if}
          </div>
        </div>
      {/if}
      <div class="sidebar-footer">{#if appVersion}<span class="sidebar-version">{appVersion}</span> · {/if}made by <a href="https://mier.info" target="_blank" rel="noopener">mier.info</a></div>
    </aside>
    <main class="main-content">
      <div class="mobile-header">
        <span class="mobile-header-logo"><Wordmark /></span>
        <div class="mobile-header-right">
          <button class="mobile-search-bar" onclick={() => showSearch = true}>
            Search...
          </button>
          {#if user?.authenticated}
            <div class="mobile-user-wrap" bind:this={mobileUserMenuRef}>
              <button class="mobile-user-btn" class:mobile-user-btn--open={showUserMenu} onclick={() => showUserMenu = !showUserMenu}>
                {#if user.imageUrl}
                  <img class="mobile-user-avatar" src={user.imageUrl} alt="" />
                {:else}
                  <div class="mobile-user-avatar mobile-user-avatar--empty"><IconArtist size={15} /></div>
                {/if}
              </button>
              {#if showUserMenu && !railAccount}
                <UserMenu {user} placement="down" header onnavigate={() => showUserMenu = false} />
              {/if}
            </div>
          {/if}
        </div>
      </div>
      <!-- exterior del Duo: sin cabecera, la cuenta es un botón de la columna y su menú sale a su lado -->
      {#if showUserMenu && railAccount && railMenuAt && user?.authenticated}
        <div
          class="rail-user-menu"
          bind:this={railUserMenuRef}
          style:left={railMenuAt.left}
          style:right={railMenuAt.right}
          style:bottom={railMenuAt.bottom}
        >
          <UserMenu {user} placement="side" header onnavigate={() => showUserMenu = false} />
        </div>
      {/if}
      {@render children()}
    </main>
  </div>
  <SearchModal bind:show={showSearch} />
  <!-- el buscador en modo pick elige con quién comparar; se monta sólo mientras está abierto -->
  {#if comparePick}
    <SearchModal bind:show={() => true, open => { if (!open) artistCompare.close(); }} pick={comparePick} />
  {/if}
  {#if movePick}
    <SearchModal bind:show={() => true, open => { if (!open) trackMoves.close(); }} pick={movePick} />
  {/if}
  <KeyboardShortcutsHelp />
  <ContextMenu />
  <PlaylistPicker />
  <EntityHoverCard />
  <Toast />
  {#if mergeModal.target}
    <MergeEntityModal
      bind:show={mergeModalShow}
      entityType={mergeModal.target.entityType}
      target={mergeModal.target.target}
      parentId={mergeModal.target.parentId}
      existingMerges={mergeModal.target.existingMerges}
      initialStep={mergeModal.target.initialStep}
      onMerged={() => mergeModal.refresh()}
      onRelate={mergeModal.target.entityType === 'artist'
        ? () => { const t = mergeModal.target!.target; mergeModal.close(); relateModal.open({ target: t }); }
        : undefined}
    />
  {/if}
  {#if collectionModal.target}
    <CollectionModal
      bind:show={collectionModalShow}
      artistId={collectionModal.target.artistId}
      artistName={collectionModal.target.artistName}
      entity={{ type: collectionModal.target.entityType, id: collectionModal.target.entity.id, name: collectionModal.target.entity.name, imageUrl: collectionModal.target.entity.imageUrl }}
    />
  {/if}
  <!-- se pinta solo con el target del store: sin bind:show que sincronizar -->
  <CreditsModal />
  <!-- "Relations" de una colección: lo que tiene dentro (también solo con su store) -->
  <CollectionMembersModal />
  {#if relateModal.target}
    <RelateArtistModal
      bind:show={relateModalShow}
      target={relateModal.target.target}
      existing={relateModal.target.existing}
      onChanged={() => relateModal.refresh()}
      onMerge={() => { const t = relateModal.target!.target; relateModal.close(); mergeModal.open({ entityType: 'artist', target: t }); }}
    />
  {/if}
{/if}
