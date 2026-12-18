<script lang="ts">
  import { errorMessage } from '$lib/utils/errors';
  import { onMount, onDestroy } from 'svelte';
  import { page } from '$app/state';
  import IconLastfm from '$lib/icons/IconLastfm.svelte';
  import IconSpotify from '$lib/icons/IconSpotify.svelte';
  import IconMier from '$lib/icons/IconMier.svelte';
  import type { LastfmStatus, MieridStatus, ListenTokenStatus } from '$lib/api';
  import IconWifi from '$lib/icons/IconWifi.svelte';
  import { api, invalidateCache, getRankingMetric, setRankingMetric, getRankChangeLookback, setRankChangeLookback, getWeekStart, setWeekStart, getTimeZone, setTimeZone, deviceTimeZone, getRecordsUnique, setRecordsUnique, getRawLocale, setLocale, getLocale, getAlbumTrackDisplay, setAlbumTrackDisplay, getAlbumShowDuration, setAlbumShowDuration, getShowAccolades, setShowAccolades, getShowGlobalRanks, setShowGlobalRanks, getShowArtistRanks, setShowArtistRanks, getShowPlaylistBadges, setShowPlaylistBadges, getFavouritesDefaultRank, setFavouritesDefaultRank, getArtistBackdrop, setArtistBackdrop, getSessionRankDisplay, setSessionRankDisplay, getSessionRankLimitYear, setSessionRankLimitYear, getSessionRankLimitAll, setSessionRankLimitAll, getSessionTrackingDisplay, setSessionTrackingDisplay, getNowPlayingDisplay, setNowPlayingDisplay, getNowPlayingUpNext, setNowPlayingUpNext, getSocialVisibility, setSocialVisibility, getAutoMergeSingles, setAutoMergeSingles, getNotificationsEnabled, setNotificationsEnabled, getNotifyRecords, setNotifyRecords, getNotifyNumberOne, setNotifyNumberOne, getNotifyChartClosings, setNotifyChartClosings, getNotifyAnniversaries, setNotifyAnniversaries, getNotifyMilestones, setNotifyMilestones, LOCALE_OPTIONS, type HealthData, type ImportResult, type RankingMetric, type RankChangeLookback, type AlbumTrackDisplay, type SessionTrackingDisplay, type SessionRankDisplay, type NowPlayingDisplay, type SocialVisibility, type ArtistBackdrop, type WeekStartOption, type LocaleSetting, type MeResponse } from '$lib/api';
  import { formatNumber, formatDate, formatHistoryStamp, formatShortDate } from '$lib/utils/format';
  import IconClock from '$lib/icons/IconClock.svelte';
  import IconPlayOutline from '$lib/icons/IconPlayOutline.svelte';
  import IconCheck from '$lib/icons/IconCheck.svelte';
  import IconUpload from '$lib/icons/IconUpload.svelte';
  import IconDownload from '$lib/icons/IconDownload.svelte';
  import DetailLayoutEditor from '$lib/components/DetailLayoutEditor.svelte';
  import TrackItem from '$lib/components/TrackItem.svelte';
  import { hiddenStore } from '$lib/stores/hidden.svelte';
  import { themeStore, THEME_PREFERENCES, type ThemePreference } from '$lib/stores/theme.svelte';
  import { listLoginSessions, logoutOtherSessions, type SessionInfo, type UserRecord } from '$lib/api';
  import { isForeignInstance, isNativeApp, instanceLabel, instanceOrigin } from '$lib/instance';
  import { clearAll } from '$lib/cache';

  let health = $state<HealthData | null>(null);
  let me = $state<MeResponse | null>(null);
  let mergeCount = $state(0);
  let loading = $state(true);
  let error = $state<string | null>(null);

  // pestañas: el controlador sticky sustituye a las tarjetas apiladas, así que
  // solo se monta el panel activo (el editor de layouts, por ejemplo, no vive
  // en memoria mientras no se mira). "account" agrupa sesiones + admin, y el
  // bloque de admin dentro sigue gateado por me.isAdmin.
  const TABS = [
    { id: 'general', label: 'General' },
    { id: 'display', label: 'Display' },
    { id: 'notifications', label: 'Notifications' },
    { id: 'connections', label: 'Connections' },
    { id: 'data', label: 'Data' },
    { id: 'account', label: 'Account' },
  ] as const;
  type SettingsTab = (typeof TABS)[number]['id'];

  const THEME_LABELS: Record<ThemePreference, string> = { system: 'System', light: 'Light', dark: 'Dark' };

  // los callbacks de oauth (last.fm, mier.info) vuelven a /settings con un query
  // param: abrimos directamente el panel donde se ve el resultado del enlace
  const OAUTH_RETURN_PARAMS = ['lastfm', 'mierid'];
  // ?tab=<id> abre esa pestaña (enlaces del dashboard vacío, deep links)
  const isTab = (v: string | null): v is SettingsTab => TABS.some(t => t.id === v);
  const urlTab = page.url.searchParams.get('tab');
  let activeTab = $state<SettingsTab>(
    isTab(urlTab) ? urlTab : OAUTH_RETURN_PARAMS.some(k => page.url.searchParams.has(k)) ? 'connections' : 'general'
  );

  function selectTab(id: SettingsTab) {
    if (id === activeTab) return;
    activeTab = id;
    window.scrollTo({ top: 0 });
  }

  // sesiones de login: el panel vive dentro de "account", así que la lista se
  // pide la primera vez que se abre esa pestaña y no en cada visita a settings
  let sessions = $state<SessionInfo[]>([]);
  let sessionsLoaded = $state(false);
  let sessionsBusy = $state(false);
  let sessionsError = $state<string | null>(null);

  // createdAt/expiresAt llegan en epoch ms; los formatters de la app parten de ISO
  const sessionStarted = (ms: number) => formatHistoryStamp(new Date(ms).toISOString());
  const sessionExpires = (ms: number) => formatShortDate(new Date(ms).toISOString());

  // user-agent abreviado a navegador/os, sin librerías (mismo criterio que el
  // SessionsPanel de @platform/ui, que aquí no usamos por no traer su maquetación)
  function agentLabel(ua: string | null): string {
    if (!ua) return 'Unknown device';
    const browser = /firefox/i.test(ua) ? 'Firefox' : /edg/i.test(ua) ? 'Edge' : /chrome|crios/i.test(ua) ? 'Chrome' : /safari/i.test(ua) ? 'Safari' : ua.slice(0, 40);
    const os = /android/i.test(ua) ? 'Android' : /iphone|ipad|ios/i.test(ua) ? 'iOS' : /windows/i.test(ua) ? 'Windows' : /mac os/i.test(ua) ? 'macOS' : /linux/i.test(ua) ? 'Linux' : '';
    return os ? `${browser} · ${os}` : browser;
  }

  async function loadSessions() {
    sessionsLoaded = true;
    try {
      sessions = (await listLoginSessions()).sessions;
    } catch (err) {
      sessionsError = errorMessage(err, 'Could not load sessions');
    }
  }

  async function logoutOthers() {
    if (!confirm('Log out all other active sessions?')) return;
    sessionsBusy = true;
    sessionsError = null;
    try {
      await logoutOtherSessions();
      await loadSessions();
    } catch (err) {
      sessionsError = errorMessage(err, 'Could not log out other sessions');
    } finally {
      sessionsBusy = false;
    }
  }

  // administración: la whitelist de usuarios sólo se pide si eres admin y abres
  // la pestaña de cuenta; el estado de polling reutiliza el `health` de la página
  let users = $state<UserRecord[]>([]);
  let usersLoaded = $state(false);
  let newUserId = $state('');
  let newUserKind = $state<'spotify' | 'lastfm' | 'mierid'>('spotify');
  let addingUser = $state(false);
  let userError = $state<string | null>(null);

  async function loadUsers() {
    usersLoaded = true;
    try {
      users = await api.listUsers();
    } catch (err) {
      userError = errorMessage(err, 'Could not load users');
    }
  }

  async function handleAddUser() {
    if (!newUserId.trim()) return;
    addingUser = true;
    userError = null;
    try {
      await api.addUser(newUserId.trim(), newUserKind);
      newUserId = '';
      await loadUsers();
    } catch (err) {
      userError = errorMessage(err, 'Failed to add user');
    } finally {
      addingUser = false;
    }
  }

  // un update parcial cubre los tres toggles (admin, desactivar, reactivar);
  // el borrado definitivo es el único que sale por DELETE
  async function updateUser(user: UserRecord, fields: { isAdmin?: boolean; isActive?: boolean }) {
    userError = null;
    try {
      await api.updateUser(user.id, fields);
      await loadUsers();
    } catch (err) {
      userError = errorMessage(err, 'Could not update user');
    }
  }

  async function removeUser(user: UserRecord, permanent: boolean) {
    const name = user.displayName || user.spotifyId;
    const prompt = permanent
      ? `Permanently delete ${name} and all their data? This cannot be undone.`
      : `Deactivate ${name}? They won't be able to log in.`;
    if (!confirm(prompt)) return;
    userError = null;
    try {
      await api.deleteUser(user.id);
      await loadUsers();
    } catch (err) {
      userError = errorMessage(err, 'Could not remove user');
    }
  }

  // borrado de la cuenta propia: definitivo. la sesión muere con ella, así que se
  // vacía el cache entero del dispositivo (nadie va a invalidar ya esas claves) y se
  // vuelve al login, igual que el logout nativo
  let deletingAccount = $state(false);
  let deleteAccountError = $state<string | null>(null);

  async function deleteAccount() {
    if (!confirm('Permanently delete your account? Your listening history, ratings, concerts, collections, playlists and connected services will be erased. This cannot be undone.')) return;
    deletingAccount = true;
    deleteAccountError = null;
    try {
      await api.deleteAccount();
      await clearAll();
      window.location.href = '/login';
    } catch (err) {
      deleteAccountError = errorMessage(err, 'Could not delete your account');
      deletingAccount = false;
    }
  }

  $effect(() => {
    if (activeTab !== 'account') return;
    if (!sessionsLoaded) loadSessions();
    if (me?.isAdmin && !usersLoaded) loadUsers();
  });

  // preferencias
  let rankingMetric = $state<RankingMetric>('time');
  let lookbackPref = $state<RankChangeLookback>('disabled');
  let weekStartPref = $state<WeekStartOption>('monday');
  let timeZonePref = $state('UTC');
  // zonas IANA del motor, con la guardada y la del dispositivo aunque no salgan en la
  // lista (algunos motores no incluyen 'UTC')
  const deviceZone = deviceTimeZone();
  let timeZoneOptions = $derived([...new Set([timeZonePref, deviceZone, ...Intl.supportedValuesOf('timeZone')])].sort());
  let recordsUniquePref = $state(true);
  let localePref = $state<LocaleSetting>('auto');
  let albumTrackDisplayPref = $state<AlbumTrackDisplay>('fill');
  let albumShowDurationPref = $state(true);
  let showAccoladesPref = $state(true);
  let showPlaylistBadgesPref = $state(true);
  let autoMergeSinglesPref = $state(true);
  let showGlobalRanksPref = $state(true);
  let showArtistRanksPref = $state(true);
  let favouritesDefaultRankPref = $state(false);
  let artistBackdropPref = $state<ArtistBackdrop>('blur');
  let sessionRankDisplayPref = $state<SessionRankDisplay>('all+ytd');
  let sessionRankLimitYearPref = $state('50');
  let sessionRankLimitAllPref = $state('200');
  let sessionTrackingDisplayPref = $state<SessionTrackingDisplay>('all');
  let nowPlayingDisplayPref = $state<NowPlayingDisplay>('auto');
  let nowPlayingUpNextPref = $state(true);
  let socialVisibilityPref = $state<SocialVisibility>('visible');

  // notificaciones push: master switch + toggles por tipo
  let notifEnabledPref = $state(false);
  let notifRecordsPref = $state(true);
  let notifNumberOnePref = $state(true);
  let notifChartClosingsPref = $state(true);
  let notifAnniversariesPref = $state(true);
  let notifMilestonesPref = $state(true);
  // bloquea el master mientras se pide permiso al SO/navegador (evita doble click)
  let notifBusy = $state(false);
  // apk en una instancia que no es la oficial: los tokens fcm van atados al
  // proyecto firebase del apk y ese server no puede firmar envíos, así que el
  // master queda apagado con la explicación en vez de fallar en silencio
  const pushUnavailable = isForeignInstance();
  const native = isNativeApp();

  // master switch: al activar pide permiso + registra el token; si se deniega o
  // no hay soporte, revierte el toggle (no persiste true). al desactivar solo
  // persiste la preferencia (el server deja de enviar; el token sigue registrado).
  async function toggleNotificationsEnabled(next: boolean) {
    if (notifBusy || (next && pushUnavailable)) return;
    if (!next) {
      notifEnabledPref = false;
      setNotificationsEnabled(false);
      return;
    }
    notifBusy = true;
    try {
      const { initPush } = await import('$lib/push');
      const granted = await initPush();
      if (!granted) {
        notifEnabledPref = false;
        return;
      }
      notifEnabledPref = true;
      setNotificationsEnabled(true);
    } catch (e) {
      console.error('[push] fallo al activar notificaciones:', e);
      notifEnabledPref = false;
    } finally {
      notifBusy = false;
    }
  }

  // last.fm: estado de la conexión + backfill
  let lastfmStatus = $state<LastfmStatus | null>(null);
  let lastfmBusy = $state(false);
  let lastfmError = $state<string | null>(
    page.url.searchParams.get('lastfm') === 'already_linked'
      ? 'That Last.fm account is already linked to another user.'
      : null
  );
  let lastfmPollTimer: ReturnType<typeof setInterval> | null = null;

  async function refreshLastfm() {
    try {
      lastfmStatus = await api.lastfmStatus();
      const running = lastfmStatus?.account?.backfill?.running;
      if (running && !lastfmPollTimer) {
        lastfmPollTimer = setInterval(refreshLastfm, 3000);
      } else if (!running && lastfmPollTimer) {
        clearInterval(lastfmPollTimer);
        lastfmPollTimer = null;
        // el backfill acaba de terminar: importó plays, así que todo agregado
        // cacheado quedó obsoleto (la invalidación al lanzarlo era demasiado
        // pronto, el import corre en background)
        invalidateCache('/stats/');
      }
    } catch {}
  }

  async function startLastfmBackfill() {
    if (lastfmBusy) return;
    lastfmBusy = true;
    lastfmError = null;
    try {
      await api.lastfmBackfill();
      await refreshLastfm();
    } catch (err) {
      lastfmError = errorMessage(err, 'Backfill failed');
    } finally {
      lastfmBusy = false;
    }
  }

  async function disconnectLastfm() {
    if (!confirm('Disconnect Last.fm? Imported plays are kept, but scrobbles will stop syncing.')) return;
    lastfmBusy = true;
    lastfmError = null;
    try {
      await api.lastfmDisconnect();
      await refreshLastfm();
    } catch (err) {
      lastfmError = errorMessage(err, 'Disconnect failed');
    } finally {
      lastfmBusy = false;
    }
  }

  onDestroy(() => {
    if (lastfmPollTimer) clearInterval(lastfmPollTimer);
  });

  // id.mier.info (sso propio): solo identidad, sin sync de datos
  let mieridStatus = $state<MieridStatus | null>(null);
  let mieridBusy = $state(false);
  let mieridLinked = $state(page.url.searchParams.get('mierid') === 'linked');
  let mieridError = $state<string | null>(
    page.url.searchParams.get('mierid') === 'already_linked'
      ? 'That mier.info account is already linked to another user.'
      : null
  );

  async function refreshMierid() {
    try {
      mieridStatus = await api.mieridStatus();
    } catch {}
  }

  async function disconnectMierid() {
    if (!confirm('Disconnect mier.info? You will no longer be able to sign in with it.')) return;
    mieridBusy = true;
    mieridError = null;
    mieridLinked = false;
    try {
      await api.mieridDisconnect();
      await refreshMierid();
    } catch (err) {
      mieridError = errorMessage(err, 'Disconnect failed');
    } finally {
      mieridBusy = false;
    }
  }

  // url de scrobbling por cliente: cada uno compone la ruta a su manera (pano añade
  // 1/… al origen, navidrome espera <origen>/1/, web scrobbler postea a la url tal
  // cual). el origen es el de la instancia: en el apk page.url es https://localhost
  const SCROBBLER_URLS = [
    { client: 'Web Scrobbler', path: '/1/submit-listens' },
    { client: 'Pano Scrobbler', path: '' },
    { client: 'Navidrome', path: '/1/' },
  ];
  const scrobbleOrigin = $derived(instanceOrigin() || page.url.origin);
  // token de scrobbling (endpoint compatible listenbrainz) que mandan los clientes push
  // (pano scrobbler, web scrobbler, navidrome…) junto a su url de SCROBBLER_URLS
  let listenToken = $state<ListenTokenStatus | null>(null);
  let listenTokenVisible = $state(false);
  let listenTokenBusy = $state(false);
  let listenTokenCopied = $state(false);
  let listenTokenError = $state<string | null>(null);

  async function refreshListenToken() {
    try {
      listenToken = await api.listenTokenStatus();
    } catch {}
  }

  async function regenerateListenToken() {
    if (listenTokenBusy) return;
    if (listenToken?.token && !confirm('Generate a new token? Clients using the current one will stop working.')) return;
    listenTokenBusy = true;
    listenTokenError = null;
    try {
      listenToken = await api.listenTokenRegenerate();
      listenTokenVisible = true;
    } catch (err) {
      listenTokenError = errorMessage(err, 'Could not generate token');
    } finally {
      listenTokenBusy = false;
    }
  }

  async function revokeListenToken() {
    if (!confirm('Revoke the scrobble token? All connected scrobblers will stop working.')) return;
    listenTokenBusy = true;
    listenTokenError = null;
    try {
      await api.listenTokenRevoke();
      listenToken = { token: null, createdAt: null, lastUsedAt: null };
      listenTokenVisible = false;
    } catch (err) {
      listenTokenError = errorMessage(err, 'Could not revoke token');
    } finally {
      listenTokenBusy = false;
    }
  }

  async function copyListenToken() {
    if (!listenToken?.token) return;
    try {
      await navigator.clipboard.writeText(listenToken.token);
      listenTokenCopied = true;
      setTimeout(() => { listenTokenCopied = false; }, 2000);
    } catch {}
  }

  // estado del import
  let importFiles = $state<FileList | null>(null);
  let importing = $state(false);
  let importResult = $state<ImportResult | null>(null);
  let importError = $state<string | null>(null);

  async function handleImport() {
    if (!importFiles || importFiles.length === 0) return;
    importing = true;
    importResult = null;
    importError = null;
    try {
      importResult = await api.importHistory(importFiles);
      health = await api.health();
    } catch (err) {
      importError = errorMessage(err, 'Import failed');
    } finally {
      importing = false;
    }
  }

  function handleMetricChange(m: RankingMetric) {
    rankingMetric = m;
    setRankingMetric(m);
  }

  onMount(async () => {
    rankingMetric = getRankingMetric();
    lookbackPref = getRankChangeLookback();
    weekStartPref = getWeekStart();
    timeZonePref = getTimeZone();
    recordsUniquePref = getRecordsUnique();
    localePref = getRawLocale();
    albumTrackDisplayPref = getAlbumTrackDisplay();
    albumShowDurationPref = getAlbumShowDuration();
    showAccoladesPref = getShowAccolades();
    showPlaylistBadgesPref = getShowPlaylistBadges();
    showGlobalRanksPref = getShowGlobalRanks();
    showArtistRanksPref = getShowArtistRanks();
    favouritesDefaultRankPref = getFavouritesDefaultRank();
    artistBackdropPref = getArtistBackdrop();
    sessionRankDisplayPref = getSessionRankDisplay();
    sessionRankLimitYearPref = getSessionRankLimitYear();
    sessionRankLimitAllPref = getSessionRankLimitAll();
    sessionTrackingDisplayPref = getSessionTrackingDisplay();
    nowPlayingDisplayPref = getNowPlayingDisplay();
    nowPlayingUpNextPref = getNowPlayingUpNext();
    socialVisibilityPref = getSocialVisibility();
    autoMergeSinglesPref = getAutoMergeSingles();
    notifEnabledPref = getNotificationsEnabled();
    notifRecordsPref = getNotifyRecords();
    notifNumberOnePref = getNotifyNumberOne();
    notifChartClosingsPref = getNotifyChartClosings();
    notifAnniversariesPref = getNotifyAnniversaries();
    notifMilestonesPref = getNotifyMilestones();
    try {
      [health, me] = await Promise.all([
        api.health(),
        api.me(),
      ]);
      api.listMerges().then(m => { mergeCount = m.length; }).catch(() => {});
      refreshLastfm();
      refreshMierid();
      refreshListenToken();
    } catch (err) {
      error = errorMessage(err, 'Failed to load settings');
    } finally {
      loading = false;
    }
  });
</script>

{#if loading}
  <div class="loading">
    <div class="spinner"></div>
  </div>
{:else if error}
  <div class="card" style="border-color: var(--danger);">
    <p style="color: var(--danger);">Error: {error}</p>
  </div>
{:else}
  <div class="settings-tabs">
    <div class="tabs">
      {#each TABS as tab (tab.id)}
        <button class="tab" class:active={activeTab === tab.id} onclick={() => selectTab(tab.id)}>
          {tab.label}
        </button>
      {/each}
    </div>
  </div>

  {#if activeTab === 'general'}
    <div class="card prefs-card">
      <section class="prefs-group">
        <div class="prefs-subtitle">General</div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Theme</div>
              <div class="pref-desc">Saved on this device. System follows your OS setting</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                {#each THEME_PREFERENCES as pref (pref)}
                  <button class="segmented-btn" class:segmented-active={themeStore.preference === pref} onclick={() => { themeStore.preference = pref; }}>{THEME_LABELS[pref]}</button>
                {/each}
              </div>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Ranking metric</div>
              <div class="pref-desc">How tracks, artists and albums are ranked across the app</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button
                  class="segmented-btn"
                  class:segmented-active={rankingMetric === 'time'}
                  onclick={() => handleMetricChange('time')}
                >
                  <IconClock />
                  Minutes
                </button>
                <button
                  class="segmented-btn"
                  class:segmented-active={rankingMetric === 'plays'}
                  onclick={() => handleMetricChange('plays')}
                >
                  <IconPlayOutline />
                  Plays
                </button>
              </div>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Chart week start</div>
              <div class="pref-desc">Defines the day weekly charts, reports and records start on</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={weekStartPref === 'monday'} onclick={() => { weekStartPref = 'monday'; setWeekStart('monday'); }}>Mon</button>
                <button class="segmented-btn" class:segmented-active={weekStartPref === 'friday'} onclick={() => { weekStartPref = 'friday'; setWeekStart('friday'); }}>Fri</button>
                <button class="segmented-btn" class:segmented-active={weekStartPref === 'sunday'} onclick={() => { weekStartPref = 'sunday'; setWeekStart('sunday'); }}>Sun</button>
              </div>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Time zone</div>
              <div class="pref-desc">Where days, weeks, months and years start for charts, reports and records</div>
            </div>
            <div class="pref-control">
              <select
                class="locale-select"
                value={timeZonePref}
                onchange={(e) => { const v = (e.target as HTMLSelectElement).value; timeZonePref = v; setTimeZone(v); }}
              >
                {#each timeZoneOptions as zone (zone)}
                  <option value={zone}>{zone === deviceZone ? `${zone} (this device)` : zone}</option>
                {/each}
              </select>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Locale</div>
              <div class="pref-desc">Affects date and number formatting across the app</div>
            </div>
            <div class="pref-control">
              <select
                class="locale-select"
                value={localePref}
                onchange={(e) => { const v = (e.target as HTMLSelectElement).value; localePref = v; setLocale(v); }}
              >
                {#each LOCALE_OPTIONS as opt}
                  <option value={opt.value}>
                    {opt.value === 'auto' ? `${opt.label} (${getLocale()})` : opt.label}
                  </option>
                {/each}
              </select>
            </div>
          </div>
        </div>
      </section>
      <section class="prefs-group">
        <div class="prefs-subtitle">Now playing</div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Display</div>
              <div class="pref-desc">How the currently playing track is displayed in the sidebar</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={nowPlayingDisplayPref === 'off'} onclick={() => { nowPlayingDisplayPref = 'off'; setNowPlayingDisplay('off'); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={nowPlayingDisplayPref === 'compact'} onclick={() => { nowPlayingDisplayPref = 'compact'; setNowPlayingDisplay('compact'); }}>Compact</button>
                <button class="segmented-btn" class:segmented-active={nowPlayingDisplayPref === 'auto'} onclick={() => { nowPlayingDisplayPref = 'auto'; setNowPlayingDisplay('auto'); }}>Auto</button>
                <button class="segmented-btn" class:segmented-active={nowPlayingDisplayPref === 'normal'} onclick={() => { nowPlayingDisplayPref = 'normal'; setNowPlayingDisplay('normal'); }}>Normal</button>
              </div>
            </div>
          </div>
          <!-- la fila del siguiente tema depende de la tarjeta entera: apagada no
               hay dónde asomarla y la variante compacta no la pinta nunca -->
          {#if nowPlayingDisplayPref === 'auto' || nowPlayingDisplayPref === 'normal'}
            <div class="pref-children">
              <div class="pref-row row-border pref-row--child">
                <div class="pref-info">
                  <div class="pref-label">Up next</div>
                  <div class="pref-desc">Peek the next queued track over the cover while the current one ends</div>
                </div>
                <div class="pref-control">
                  <div class="segmented">
                    <button class="segmented-btn" class:segmented-active={!nowPlayingUpNextPref} onclick={() => { nowPlayingUpNextPref = false; setNowPlayingUpNext(false); }}>Off</button>
                    <button class="segmented-btn" class:segmented-active={nowPlayingUpNextPref} onclick={() => { nowPlayingUpNextPref = true; setNowPlayingUpNext(true); }}>On</button>
                  </div>
                </div>
              </div>
            </div>
          {/if}
        </div>
      </section>

      <section class="prefs-group">
        <div class="prefs-subtitle">Session</div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Session tracking</div>
              <div class="pref-desc">Show session card in sidebar and highlight session tracks in recent plays and history</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={sessionTrackingDisplayPref === 'off'} onclick={() => { sessionTrackingDisplayPref = 'off'; setSessionTrackingDisplay('off'); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={sessionTrackingDisplayPref === 'desktop'} onclick={() => { sessionTrackingDisplayPref = 'desktop'; setSessionTrackingDisplay('desktop'); }}>Desktop</button>
                <button class="segmented-btn" class:segmented-active={sessionTrackingDisplayPref === 'all'} onclick={() => { sessionTrackingDisplayPref = 'all'; setSessionTrackingDisplay('all'); }}>Mobile+Desktop</button>
              </div>
            </div>
          </div>
          <div class="pref-row row-border" class:pref-row--disabled={sessionTrackingDisplayPref === 'off'}>
            <div class="pref-info">
              <div class="pref-label">Rankings</div>
              <div class="pref-desc">Which projected ranking changes to show during a listening session</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={sessionRankDisplayPref === 'none'} onclick={() => { sessionRankDisplayPref = 'none'; setSessionRankDisplay('none'); }} disabled={sessionTrackingDisplayPref === 'off'}>Off</button>
                <button class="segmented-btn" class:segmented-active={sessionRankDisplayPref === 'all'} onclick={() => { sessionRankDisplayPref = 'all'; setSessionRankDisplay('all'); }} disabled={sessionTrackingDisplayPref === 'off'}>ALL</button>
                <button class="segmented-btn" class:segmented-active={sessionRankDisplayPref === 'all+ytd'} onclick={() => { sessionRankDisplayPref = 'all+ytd'; setSessionRankDisplay('all+ytd'); }} disabled={sessionTrackingDisplayPref === 'off'}>ALL+YTD</button>
              </div>
            </div>
          </div>
          <!-- los límites dependen del valor de rankings: sin rankings no hay límite que ajustar,
               y el de YTD sólo existe cuando se muestran también los cambios del año -->
          {#if sessionRankDisplayPref !== 'none'}
            <div class="pref-children">
              <div class="pref-row row-border pref-row--child" class:pref-row--disabled={sessionTrackingDisplayPref === 'off'}>
                <div class="pref-info">
                  <div class="pref-label">Rank limit (ALL)</div>
                  <div class="pref-desc">Only show all-time ranking changes for entities within this rank</div>
                </div>
                <div class="pref-control">
                  <div class="segmented">
                    {#each ['25', '50', '100', '200'] as v}
                      <button class="segmented-btn" class:segmented-active={sessionRankLimitAllPref === v} onclick={() => { sessionRankLimitAllPref = v; setSessionRankLimitAll(v); }} disabled={sessionTrackingDisplayPref === 'off'}>#{v}</button>
                    {/each}
                  </div>
                </div>
              </div>
            {#if sessionRankDisplayPref === 'all+ytd'}
              <div class="pref-row row-border pref-row--child" class:pref-row--disabled={sessionTrackingDisplayPref === 'off'}>
                <div class="pref-info">
                  <div class="pref-label">Rank limit (YTD)</div>
                  <div class="pref-desc">Only show year-to-date ranking changes for entities within this rank</div>
                </div>
                <div class="pref-control">
                  <div class="segmented">
                    {#each ['25', '50', '100', '200'] as v}
                      <button class="segmented-btn" class:segmented-active={sessionRankLimitYearPref === v} onclick={() => { sessionRankLimitYearPref = v; setSessionRankLimitYear(v); }} disabled={sessionTrackingDisplayPref === 'off'}>#{v}</button>
                    {/each}
                  </div>
                </div>
              </div>
            {/if}
            </div>
          {/if}
        </div>
      </section>

      <section class="prefs-group">
        <div class="prefs-subtitle">Social</div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Activity visibility</div>
              <div class="pref-desc">Show your currently playing track to other users in the sidebar</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={socialVisibilityPref === 'hidden'} onclick={() => { socialVisibilityPref = 'hidden'; setSocialVisibility('hidden'); }}>Hidden</button>
                <button class="segmented-btn" class:segmented-active={socialVisibilityPref === 'visible'} onclick={() => { socialVisibilityPref = 'visible'; setSocialVisibility('visible'); }}>Visible</button>
              </div>
            </div>
          </div>
        </div>
      </section>

    </div>
  {:else if activeTab === 'display'}
    <!-- preferencias de presentación de las vistas: rankings, records y los detalles -->
    <div class="card prefs-card">
      <section class="prefs-group">
        <div class="prefs-subtitle">Rankings</div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Ranking changes</div>
              <div class="pref-desc">Compare rankings to a previous snapshot (3M+ ranges only)</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={lookbackPref === 'disabled'} onclick={() => { lookbackPref = 'disabled'; setRankChangeLookback('disabled'); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={lookbackPref === '7d'} onclick={() => { lookbackPref = '7d'; setRankChangeLookback('7d'); }}>7 days</button>
                <button class="segmented-btn" class:segmented-active={lookbackPref === '30d'} onclick={() => { lookbackPref = '30d'; setRankChangeLookback('30d'); }}>30 days</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="prefs-group">
        <div class="prefs-subtitle">Records</div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Record entries</div>
              <div class="pref-desc">Unique keeps one entry per song, album or artist; All lets the same one appear several times (e.g. its biggest weeks in Peak week and each run in Longest chart run)</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={recordsUniquePref} onclick={() => { recordsUniquePref = true; setRecordsUnique(true); }}>Unique</button>
                <button class="segmented-btn" class:segmented-active={!recordsUniquePref} onclick={() => { recordsUniquePref = false; setRecordsUnique(false); }}>All</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="prefs-group">
        <div class="prefs-subtitle">Detail lists</div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Playlist &amp; liked badges</div>
              <div class="pref-desc">Mark tracks that are in your Liked Songs or in one of your playlists, in the artist and album track lists</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={!showPlaylistBadgesPref} onclick={() => { showPlaylistBadgesPref = false; setShowPlaylistBadges(false); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={showPlaylistBadgesPref} onclick={() => { showPlaylistBadgesPref = true; setShowPlaylistBadges(true); }}>On</button>
              </div>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Accolades</div>
              <div class="pref-desc">Show record badges next to tracks and albums in the artist and album lists</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={!showAccoladesPref} onclick={() => { showAccoladesPref = false; setShowAccolades(false); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={showAccoladesPref} onclick={() => { showAccoladesPref = true; setShowAccolades(true); }}>On</button>
              </div>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">All-time ranks</div>
              <div class="pref-desc">Show each track's and album's all-time position next to its stats (top 200)</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={!showGlobalRanksPref} onclick={() => { showGlobalRanksPref = false; setShowGlobalRanks(false); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={showGlobalRanksPref} onclick={() => { showGlobalRanksPref = true; setShowGlobalRanks(true); }}>On</button>
              </div>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Rank within artist</div>
              <div class="pref-desc">Next to each artist in album and track headers, show where that album or track ranks among the artist's, all time (e.g. Eminem (#3))</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={!showArtistRanksPref} onclick={() => { showArtistRanksPref = false; setShowArtistRanks(false); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={showArtistRanksPref} onclick={() => { showArtistRanksPref = true; setShowArtistRanks(true); }}>On</button>
              </div>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Favourites default rank</div>
              <div class="pref-desc">Next to each picked favourite (profiles, record badges and the Favourites generator), show where listening alone ranks it in that list's period</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={!favouritesDefaultRankPref} onclick={() => { favouritesDefaultRankPref = false; setFavouritesDefaultRank(false); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={favouritesDefaultRankPref} onclick={() => { favouritesDefaultRankPref = true; setFavouritesDefaultRank(true); }}>On</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="prefs-group">
        <div class="prefs-subtitle">Artist details</div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Background picture</div>
              <div class="pref-desc">Show the artist's picture behind the header. Blur softens it; Photo keeps it sharp. Pick a different image per artist from the picture menu</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={artistBackdropPref === 'off'} onclick={() => { artistBackdropPref = 'off'; setArtistBackdrop('off'); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={artistBackdropPref === 'blur'} onclick={() => { artistBackdropPref = 'blur'; setArtistBackdrop('blur'); }}>Blur</button>
                <button class="segmented-btn" class:segmented-active={artistBackdropPref === 'photo'} onclick={() => { artistBackdropPref = 'photo'; setArtistBackdrop('photo'); }}>Photo</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="prefs-group">
        <div class="prefs-subtitle">Album details</div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Track share</div>
              <div class="pref-desc">Show each track's share of total album plays</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={albumTrackDisplayPref === 'off'} onclick={() => { albumTrackDisplayPref = 'off'; setAlbumTrackDisplay('off'); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={albumTrackDisplayPref === 'fill'} onclick={() => { albumTrackDisplayPref = 'fill'; setAlbumTrackDisplay('fill'); }}>Fill</button>
                <button class="segmented-btn" class:segmented-active={albumTrackDisplayPref === 'percent'} onclick={() => { albumTrackDisplayPref = 'percent'; setAlbumTrackDisplay('percent'); }}>%</button>
              </div>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Track duration</div>
              <div class="pref-desc">Show individual track length in the track list</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={!albumShowDurationPref} onclick={() => { albumShowDurationPref = false; setAlbumShowDuration(false); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={albumShowDurationPref} onclick={() => { albumShowDurationPref = true; setAlbumShowDuration(true); }}>On</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="prefs-group">
        <div class="prefs-subtitle">Layouts</div>
        <div class="prefs-list">
          <div class="pref-row pref-row--stack">
            <div class="pref-info">
              <div class="pref-label">Sections layout</div>
              <div class="pref-desc">Dashboard: your widgets, their size and settings (also editable in place with Edit widgets, or W, on the dashboard). Artist, album and track pages: drag to reorder or move sections between columns; the eye hides a section.</div>
            </div>
            <DetailLayoutEditor />
          </div>
        </div>
      </section>
    </div>
  {:else if activeTab === 'notifications'}
    <div class="card prefs-card">
      <div class="prefs-list">
        <div class="pref-row">
          <div class="pref-info">
            <div class="pref-label">Push notifications</div>
            <div class="pref-desc">
              {#if pushUnavailable}
                Not available on self-hosted instances from the store app — push tokens are tied to the official instance
              {:else}
                Get notified about new records, chart-toppers, weekly recaps and big debuts
              {/if}
            </div>
          </div>
          <div class="pref-control">
            <div class="segmented">
              <button class="segmented-btn" class:segmented-active={!notifEnabledPref} onclick={() => toggleNotificationsEnabled(false)} disabled={notifBusy || pushUnavailable}>Off</button>
              <button class="segmented-btn" class:segmented-active={notifEnabledPref} onclick={() => toggleNotificationsEnabled(true)} disabled={notifBusy || pushUnavailable}>On</button>
            </div>
          </div>
        </div>
        <div class="pref-row row-border" class:pref-row--disabled={!notifEnabledPref}>
          <div class="pref-info">
            <div class="pref-label">Records</div>
            <div class="pref-desc">When a track, album or artist enters an all-time record top-10</div>
          </div>
          <div class="pref-control">
            <div class="segmented">
              <button class="segmented-btn" class:segmented-active={!notifRecordsPref} onclick={() => { notifRecordsPref = false; setNotifyRecords(false); }} disabled={!notifEnabledPref}>Off</button>
              <button class="segmented-btn" class:segmented-active={notifRecordsPref} onclick={() => { notifRecordsPref = true; setNotifyRecords(true); }} disabled={!notifEnabledPref}>On</button>
            </div>
          </div>
        </div>
        <div class="pref-row row-border" class:pref-row--disabled={!notifEnabledPref}>
          <div class="pref-info">
            <div class="pref-label">New #1</div>
            <div class="pref-desc">When a new track tops your weekly chart. Only sent with new reports off, since the weekly report already names it</div>
          </div>
          <div class="pref-control">
            <div class="segmented">
              <button class="segmented-btn" class:segmented-active={!notifNumberOnePref} onclick={() => { notifNumberOnePref = false; setNotifyNumberOne(false); }} disabled={!notifEnabledPref}>Off</button>
              <button class="segmented-btn" class:segmented-active={notifNumberOnePref} onclick={() => { notifNumberOnePref = true; setNotifyNumberOne(true); }} disabled={!notifEnabledPref}>On</button>
            </div>
          </div>
        </div>
        <div class="pref-row row-border" class:pref-row--disabled={!notifEnabledPref}>
          <div class="pref-info">
            <div class="pref-label">New reports</div>
            <div class="pref-desc">When your weekly, monthly or yearly report is ready: listening time and your #1 artist and track</div>
          </div>
          <div class="pref-control">
            <div class="segmented">
              <button class="segmented-btn" class:segmented-active={!notifChartClosingsPref} onclick={() => { notifChartClosingsPref = false; setNotifyChartClosings(false); }} disabled={!notifEnabledPref}>Off</button>
              <button class="segmented-btn" class:segmented-active={notifChartClosingsPref} onclick={() => { notifChartClosingsPref = true; setNotifyChartClosings(true); }} disabled={!notifEnabledPref}>On</button>
            </div>
          </div>
        </div>
        <div class="pref-row row-border" class:pref-row--disabled={!notifEnabledPref}>
          <div class="pref-info">
            <div class="pref-label">Anniversaries</div>
            <div class="pref-desc">Release anniversaries of albums you love and first-listen anniversaries of your artists</div>
          </div>
          <div class="pref-control">
            <div class="segmented">
              <button class="segmented-btn" class:segmented-active={!notifAnniversariesPref} onclick={() => { notifAnniversariesPref = false; setNotifyAnniversaries(false); }} disabled={!notifEnabledPref}>Off</button>
              <button class="segmented-btn" class:segmented-active={notifAnniversariesPref} onclick={() => { notifAnniversariesPref = true; setNotifyAnniversaries(true); }} disabled={!notifEnabledPref}>On</button>
            </div>
          </div>
        </div>
        <div class="pref-row row-border" class:pref-row--disabled={!notifEnabledPref}>
          <div class="pref-info">
            <div class="pref-label">Milestones</div>
            <div class="pref-desc">When an artist, album or track crosses a play-count milestone (100, 500, 1,000…)</div>
          </div>
          <div class="pref-control">
            <div class="segmented">
              <button class="segmented-btn" class:segmented-active={!notifMilestonesPref} onclick={() => { notifMilestonesPref = false; setNotifyMilestones(false); }} disabled={!notifEnabledPref}>Off</button>
              <button class="segmented-btn" class:segmented-active={notifMilestonesPref} onclick={() => { notifMilestonesPref = true; setNotifyMilestones(true); }} disabled={!notifEnabledPref}>On</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  {:else if activeTab === 'connections'}
    <div class="card prefs-card">
      <section class="prefs-group">
        <div class="prefs-subtitle">Connections</div>
        <div class="section-list">
          <!-- sis es autoalojado: la fila dice a qué servidor hablas también en web, donde no se cambia -->
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label lastfm-label"><IconWifi size={16} /> Instance</div>
              <div class="pref-desc">Connected to <strong>{instanceLabel()}</strong> — the self-hosted sis server that stores your data</div>
            </div>
            <div class="pref-control lastfm-control">
              <a href="/guide" class="action-btn action-btn--secondary">Guide</a>
              {#if native}<a href="/connect" class="action-btn">Change</a>{/if}
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label lastfm-label"><IconSpotify size={16} /> Spotify</div>
              <div class="pref-desc">
                {#if me?.displayName || me?.spotifyId}
                  Connected as <strong>{me.displayName ?? me.spotifyId}</strong> — your primary listening source, polled continuously
                {:else}
                  Your primary listening source, polled continuously
                {/if}
              </div>
            </div>
            <div class="pref-control lastfm-control">
              {#if health && !health.authenticated}
                <a href="/auth/login?returnTo=%2Fsettings" class="action-btn">Reconnect</a>
              {/if}
            </div>
          </div>
          {#if lastfmStatus && (lastfmStatus.configured || lastfmStatus.account)}
            <div class="pref-row row-border">
              <div class="pref-info">
                <div class="pref-label lastfm-label"><IconLastfm size={16} /> Last.fm</div>
                <div class="pref-desc">
                  {#if lastfmStatus.account}
                    Connected as <strong>{lastfmStatus.account.username}</strong> — {lastfmStatus.account.lastSyncError
                      ? 'but scrobbles are not syncing'
                      : 'scrobbles sync every few minutes and fill gaps Spotify polling misses'}
                  {:else}
                    Sync your scrobbles as a second source — fills gaps Spotify polling misses
                  {/if}
                </div>
              </div>
              <div class="pref-control lastfm-control">
                {#if lastfmStatus.account}
                  {@const backfill = lastfmStatus.account.backfill}
                  {#if backfill?.running}
                    <span class="lastfm-progress">
                      {backfill.phase === 'fetching'
                        ? `Fetching scrobbles… page ${backfill.page}/${backfill.totalPages || '?'}`
                        : 'Importing…'}
                    </span>
                  {:else}
                    <button class="action-btn action-btn--secondary" disabled={lastfmBusy} onclick={startLastfmBackfill}>
                      {lastfmStatus.account.backfillDone ? 'Re-import history' : 'Import full history'}
                    </button>
                  {/if}
                  <button class="action-btn action-btn--danger" disabled={lastfmBusy || backfill?.running} onclick={disconnectLastfm}>Disconnect</button>
                {:else}
                  <a href="/auth/lastfm/login?returnTo=%2Fsettings&link=1" class="action-btn">Connect</a>
                {/if}
              </div>
            </div>
            {#if lastfmStatus.account?.lastSyncError}
              <div class="import-error">
                Sync failed: {lastfmStatus.account.lastSyncError}{#if lastfmStatus.account.lastSyncAt}. Last successful sync: {formatDate(lastfmStatus.account.lastSyncAt)}{/if}
              </div>
            {/if}
            {#if lastfmStatus.account?.backfill?.phase === 'done'}
              <div class="lastfm-note">Backfill complete: {formatNumber(lastfmStatus.account.backfill.imported)} plays imported.</div>
            {/if}
            {#if lastfmStatus.account?.backfill?.error}
              <div class="import-error">Backfill failed: {lastfmStatus.account.backfill.error}</div>
            {/if}
            {#if lastfmError}
              <div class="import-error">{lastfmError}</div>
            {/if}
          {/if}
          {#if mieridStatus && (mieridStatus.configured || mieridStatus.account)}
            <div class="pref-row row-border">
              <div class="pref-info">
                <div class="pref-label lastfm-label"><IconMier size={16} /> mier.info</div>
                <div class="pref-desc">
                  {#if mieridStatus.account}
                    Connected as <strong>{mieridStatus.account.username ?? mieridStatus.account.sub}</strong> — sign in to sis with your mier.info account
                  {:else}
                    Link your mier.info account to sign in without Spotify or Last.fm
                  {/if}
                </div>
              </div>
              <div class="pref-control lastfm-control">
                {#if mieridStatus.account}
                  <button class="action-btn action-btn--danger" disabled={mieridBusy} onclick={disconnectMierid}>Disconnect</button>
                {:else}
                  <a href="/auth/mierid/login?returnTo=%2Fsettings&link=1" class="action-btn">Connect</a>
                {/if}
              </div>
            </div>
            {#if mieridLinked}
              <div class="lastfm-note">mier.info account linked — you can now sign in with it.</div>
            {/if}
            {#if mieridError}
              <div class="import-error">{mieridError}</div>
            {/if}
          {/if}
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label lastfm-label"><IconWifi size={16} /> Scrobblers</div>
              <div class="pref-desc pref-desc--list">
                <p>Push plays from any ListenBrainz-compatible client and authenticate with your token. Each client takes the API URL in its own shape:</p>
                <ul class="scrobbler-urls">
                  {#each SCROBBLER_URLS as s (s.client)}
                    <li>{s.client}: <strong>{scrobbleOrigin}{s.path}</strong></li>
                  {/each}
                </ul>
              </div>
            </div>
            <div class="pref-control lastfm-control">
              {#if listenToken?.token}
                <button class="action-btn action-btn--secondary" onclick={() => { listenTokenVisible = !listenTokenVisible; }}>
                  {listenTokenVisible ? 'Hide token' : 'Show token'}
                </button>
                <button class="action-btn action-btn--danger" disabled={listenTokenBusy} onclick={revokeListenToken}>Revoke</button>
              {:else if listenToken}
                <button class="action-btn" disabled={listenTokenBusy} onclick={regenerateListenToken}>Generate token</button>
              {/if}
            </div>
          </div>
          {#if listenToken?.token && listenTokenVisible}
            <div class="token-reveal">
              <code class="token-value">{listenToken.token}</code>
              <button class="action-btn action-btn--secondary" onclick={copyListenToken}>{listenTokenCopied ? 'Copied!' : 'Copy'}</button>
              <button class="action-btn action-btn--secondary" disabled={listenTokenBusy} onclick={regenerateListenToken}>Regenerate</button>
            </div>
          {/if}
          {#if listenToken?.token && listenToken.lastUsedAt}
            <div class="lastfm-note">Last scrobble received {new Date(listenToken.lastUsedAt).toLocaleString()}</div>
          {/if}
          {#if listenTokenError}
            <div class="import-error">{listenTokenError}</div>
          {/if}
        </div>
      </section>
    </div>
  {:else if activeTab === 'data'}
    <div class="card prefs-card">
      <section class="prefs-group">
        <div class="prefs-subtitle">Data</div>
        <div class="section-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Import listening history</div>
              <div class="pref-desc">Upload Spotify data export — Extended Streaming History or Account Data formats</div>
            </div>
            <div class="pref-control import-control">
              <label class="file-input-btn">
                <IconUpload />
                {importFiles?.length ? `${importFiles.length} file${importFiles.length > 1 ? 's' : ''}` : 'Choose files'}
                <input
                  type="file"
                  accept=".json"
                  multiple
                  onchange={(e) => {
                    importFiles = (e.target as HTMLInputElement).files;
                    importResult = null;
                    importError = null;
                  }}
                />
              </label>
              <button
                class="action-btn"
                onclick={handleImport}
                disabled={importing || !importFiles?.length}
              >
                {importing ? 'Importing...' : 'Upload'}
              </button>
            </div>
          </div>
          {#if importResult}
            <div class="import-results">
              <div class="import-results-header">
                <IconCheck color="var(--accent)" />
                Import complete
              </div>
              <div class="import-stats">
                <div class="import-stat">
                  <span class="import-stat-value">{formatNumber(importResult.total)}</span>
                  <span class="import-stat-label">Total</span>
                </div>
                <div class="import-stat">
                  <span class="import-stat-value">{formatNumber(importResult.imported)}</span>
                  <span class="import-stat-label">Imported</span>
                </div>
                <div class="import-stat">
                  <span class="import-stat-value">{formatNumber(importResult.duplicates)}</span>
                  <span class="import-stat-label">Duplicates</span>
                </div>
                <div class="import-stat">
                  <span class="import-stat-value">{formatNumber(importResult.skipped)}</span>
                  <span class="import-stat-label">Skipped</span>
                </div>
              </div>
            </div>
          {/if}
          {#if importError}
            <div class="import-error">{importError}</div>
          {/if}
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Export listening history</div>
              <div class="pref-desc">Download your complete data ({formatNumber(health?.totalPlays ?? 0)} plays)</div>
            </div>
            <div class="pref-control export-control">
              <a href="/api/export?format=json" class="action-btn action-btn--secondary" download>
                <IconDownload />
                JSON
              </a>
              <a href="/api/export?format=csv" class="action-btn action-btn--secondary" download>
                <IconDownload />
                CSV
              </a>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Merges &amp; relations</div>
              <div class="pref-desc">{mergeCount > 0 ? `${mergeCount} active rule${mergeCount !== 1 ? 's' : ''} combining duplicate entities` : 'Combine duplicate artists, albums, or tracks'} · link related artists without merging them</div>
            </div>
            <div class="pref-control">
              <a href="/settings/merges" class="action-btn action-btn--secondary">Manage</a>
            </div>
          </div>
          <div class="pref-row row-border">
            <div class="pref-info">
              <div class="pref-label">Fold singles into their album</div>
              <div class="pref-desc">When an album comes out, merge the singles that led up to it into the album — only if every track of the single is on it. Each merge can be undone from the album's relations</div>
            </div>
            <div class="pref-control">
              <div class="segmented">
                <button class="segmented-btn" class:segmented-active={!autoMergeSinglesPref} onclick={() => { autoMergeSinglesPref = false; setAutoMergeSingles(false); }}>Off</button>
                <button class="segmented-btn" class:segmented-active={autoMergeSinglesPref} onclick={() => { autoMergeSinglesPref = true; setAutoMergeSingles(true); }}>On</button>
              </div>
            </div>
          </div>
        </div>
      </section>
      <!-- lo oculto de los rankings: el índice ya cargado en el layout es la lista -->
      <section class="prefs-group">
        <div class="prefs-subtitle">Hidden from rankings</div>
        <div class="section-note">
          {hiddenStore.items.length === 0 ? 'Nothing hidden. ' : ''}Hidden tracks, albums and artists stay out of your tops, charts, records and reports, but their plays still count everywhere else. Hiding an album also hides its tracks. Hide or show anything from its menu.
        </div>
        {#if hiddenStore.items.length > 0}
          <div class="track-list">
            {#each hiddenStore.items as h (`${h.type}:${h.id}`)}
              {@const href = `/${h.type}/${encodeURIComponent(h.id)}`}
              <TrackItem
                name={h.name}
                imageUrl={h.imageUrl}
                imageRound={h.type === 'artist'}
                nameHref={href}
                imageHref={href}
                entity={{ type: h.type, id: h.id, name: h.name, imageUrl: h.imageUrl }}
              >
                {#snippet subtitle()}<span class="hidden-type">{h.type}</span>{#if h.artistName} · {h.artistName}{/if}{/snippet}
                {#snippet meta()}
                  <button class="action-btn action-btn--secondary" onclick={() => hiddenStore.setHidden(h.type, h.id, false)}>Show</button>
                {/snippet}
              </TrackItem>
            {/each}
          </div>
        {/if}
      </section>
    </div>
  {:else if activeTab === 'account'}
    <div class="card prefs-card">
      <section class="prefs-group">
        <div class="prefs-subtitle">Active sessions</div>
        <div class="section-list">
          {#if !sessionsLoaded}
            <div class="section-note">Loading sessions…</div>
          {:else if sessions.length === 0}
            {#if !sessionsError}
              <div class="section-note">No active sessions</div>
            {/if}
          {:else}
            {#each sessions as session, i (session.hash)}
              <div class="pref-row" class:row-border={i > 0}>
                <div class="pref-info">
                  <div class="pref-label">{agentLabel(session.userAgent)}</div>
                  <div class="pref-desc">Started {sessionStarted(session.createdAt)} · expires {sessionExpires(session.expiresAt)}</div>
                </div>
                <div class="pref-control">
                  {#if session.current}
                    <span class="value-badge" style="color: var(--accent);">This session</span>
                  {/if}
                </div>
              </div>
            {/each}
            {#if sessions.length > 1}
              <div class="pref-row row-border">
                <div class="pref-info">
                  <div class="pref-label">Log out other sessions</div>
                  <div class="pref-desc">Signs out every other device; this one stays signed in</div>
                </div>
                <div class="pref-control">
                  <button class="action-btn action-btn--danger" disabled={sessionsBusy} onclick={logoutOthers}>
                    {sessionsBusy ? 'Logging out…' : 'Log out others'}
                  </button>
                </div>
              </div>
            {/if}
          {/if}
          {#if sessionsError}
            <div class="import-error">{sessionsError}</div>
          {/if}
        </div>
      </section>
      {#if me?.isAdmin}
        <section class="prefs-group">
          <div class="prefs-subtitle">Polling status</div>
          <div class="section-list">
            <div class="pref-row">
              <div class="pref-info">
                <div class="pref-label">Spotify</div>
                <div class="pref-desc">
                  {#if health?.authenticated}
                    Polling actively tracks listening — currently playing every 30s, recent plays every 5 minutes
                  {:else}
                    Not connected to Spotify
                  {/if}
                </div>
              </div>
              <div class="pref-control">
                <span class="value-badge" style="color: {health?.authenticated ? 'var(--accent)' : 'var(--text-muted)'};">
                  {health?.authenticated ? 'Connected' : 'Disconnected'}
                </span>
              </div>
            </div>
            <div class="pref-row row-border">
              <div class="pref-info">
                <div class="pref-label">Database</div>
                <div class="pref-desc">Storage engine and status</div>
              </div>
              <div class="pref-control">
                <span class="value-badge">{health?.database ?? 'unknown'}</span>
              </div>
            </div>
            <div class="pref-row row-border">
              <div class="pref-info">
                <div class="pref-label">Last check</div>
                <div class="pref-desc">Most recent polling timestamp</div>
              </div>
              <div class="pref-control">
                <span class="value-badge">{health?.timestamp ? formatDate(health.timestamp) : 'N/A'}</span>
              </div>
            </div>
            <div class="pref-row row-border">
              <div class="pref-info">
                <div class="pref-label">Total plays</div>
                <div class="pref-desc">Listening entries stored in the database</div>
              </div>
              <div class="pref-control">
                <span class="value-badge">{formatNumber(health?.totalPlays ?? 0)}</span>
              </div>
            </div>
          </div>
        </section>

        <section class="prefs-group">
          <div class="prefs-subtitle">User management</div>
          <div class="section-list">
            <div class="pref-row">
              <div class="pref-info">
                <div class="pref-label">Add user to whitelist</div>
                <div class="pref-desc">Enter a Spotify user ID, a Last.fm username or a mier.info username. They can log in once added.</div>
              </div>
              <div class="pref-control input-control">
                <select class="locale-select" bind:value={newUserKind}>
                  <option value="spotify">Spotify</option>
                  <option value="lastfm">Last.fm</option>
                  <option value="mierid">mier.info</option>
                </select>
                <input
                  class="text-input"
                  type="text"
                  placeholder={newUserKind === 'lastfm' ? 'Last.fm username...' : newUserKind === 'mierid' ? 'mier.info username...' : 'Spotify user ID...'}
                  bind:value={newUserId}
                  onkeydown={(e) => { if (e.key === 'Enter') handleAddUser(); }}
                />
                <button class="action-btn" onclick={handleAddUser} disabled={addingUser || !newUserId.trim()}>
                  {addingUser ? 'Adding...' : 'Add'}
                </button>
              </div>
            </div>
            {#if !usersLoaded}
              <div class="section-note row-border">Loading users…</div>
            {:else}
              {#each users as user (user.id)}
                <div class="pref-row row-border">
                  <div class="pref-info">
                    <div class="pref-label user-label">
                      {user.displayName || user.spotifyId}
                      {#if user.isAdmin}<span class="user-badge user-badge--admin">admin</span>{/if}
                      {#if !user.isActive}<span class="user-badge user-badge--inactive">inactive</span>{/if}
                    </div>
                    <div class="pref-desc">{user.spotifyId}</div>
                  </div>
                  <div class="pref-control input-control">
                    {#if user.isActive}
                      <button class="action-btn action-btn--secondary" onclick={() => updateUser(user, { isAdmin: !user.isAdmin })}>
                        {user.isAdmin ? 'Remove admin' : 'Make admin'}
                      </button>
                      <button class="action-btn action-btn--danger" onclick={() => removeUser(user, false)}>Deactivate</button>
                    {:else}
                      <button class="action-btn action-btn--secondary" onclick={() => updateUser(user, { isActive: true })}>Reactivate</button>
                      <button class="action-btn action-btn--danger" onclick={() => removeUser(user, true)}>Delete</button>
                    {/if}
                  </div>
                </div>
              {/each}
            {/if}
            {#if userError}
              <div class="import-error">{userError}</div>
            {/if}
          </div>
        </section>
      {/if}
      <section class="prefs-group">
        <div class="prefs-subtitle">Delete account</div>
        <div class="section-list">
          <div class="pref-row">
            <div class="pref-info">
              <div class="pref-label">Account and data</div>
              <div class="pref-desc">Permanently erases your account and everything sis stores for you: listening history, ratings, concerts, collections, playlists and connected services. Export your history first from Data if you want to keep it.</div>
            </div>
            <div class="pref-control">
              <button class="action-btn action-btn--danger" disabled={deletingAccount} onclick={deleteAccount}>
                {deletingAccount ? 'Deleting…' : 'Delete account'}
              </button>
            </div>
          </div>
          {#if deleteAccountError}
            <div class="import-error">{deleteAccountError}</div>
          {/if}
        </div>
      </section>
    </div>
  {/if}
{/if}

<style>
  /* la card apila sus grupos (subtítulo + lista) y cada grupo los suyos */
  .prefs-card {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }
  .prefs-group {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  /* controlador de secciones: se ancla al top del viewport (la página scrollea en
     el documento, no en un contenedor propio) para que cambiar de panel siga a
     mano en los paneles largos. fondo opaco porque el contenido pasa por debajo. */
  .settings-tabs {
    position: sticky;
    top: 0;
    z-index: 5;
    background: var(--bg);
    padding-top: 0.5rem;
  }

  /* override del .tabs global: el margen inferior lo pone el wrapper sticky */
  .settings-tabs .tabs {
    overflow-x: auto;
    scrollbar-width: none;
  }

  .settings-tabs .tabs::-webkit-scrollbar {
    display: none;
  }

  .settings-tabs .tab {
    flex-shrink: 0;
    white-space: nowrap;
  }

  .prefs-subtitle {
    font-size: var(--fs-sm);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: var(--track);
    color: var(--text-muted);
  }


  /* nota neutra dentro de una sección (cargando, lista vacía): ocupa lo mismo
     que una pref-row para que la sección no dé un salto al llegar los datos */
  .hidden-type {
    text-transform: capitalize;
  }

  .section-note {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    padding: 0.75rem 0;
  }

  /* mismo badge de valor que usa la página de admin en su columna de control */
  .value-badge {
    display: inline-block;
    padding: 0.3rem 0.7rem;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    font-size: var(--fs-md);
    color: var(--text);
    font-family: var(--font-mono);
  }

  .section-list, .prefs-list {
    display: flex;
    flex-direction: column;
  }

  .pref-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1.5rem;
    padding: 0.75rem 0;
  }

  .row-border {
    border-top: 1px solid var(--border);
  }

  .pref-row--disabled {
    opacity: 0.4;
    pointer-events: none;
  }

  /* fila hija: sangrada y con un filete a la izquierda para leerse como
     dependiente de la fila anterior */
  /* el sangrado de las filas que dependen de otra es del contenedor */
  .pref-children {
    padding-left: 0.75rem;
  }
  .pref-row--child {
    padding-left: 0.75rem;
    border-left: 2px solid var(--border);
  }

  /* fila que apila el control debajo del label (controles anchos, p.ej. el
     editor de disposición de vistas de detalle) */
  .pref-row--stack {
    flex-direction: column;
    align-items: stretch;
    gap: 0.6rem;
  }

  .pref-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  .pref-label {
    font-size: var(--fs-md);
    font-weight: 500;
    letter-spacing: var(--track-tight);
  }

  .pref-desc {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }

  .pref-control {
    flex-shrink: 0;
  }

  .segmented {
    display: flex;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 3px;
    gap: 2px;
  }

  .segmented-btn {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.4rem 0.85rem;
    border-radius: var(--radius);
    border: none;
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
    font-size: var(--fs-md);
    transition: all 0.05s;
    white-space: nowrap;
  }

  .segmented-btn:hover:not(.segmented-active) {
    color: var(--text);
  }

  .segmented-active {
    background: var(--accent);
    color: var(--on-accent);
    font-weight: 500;
  }

  .locale-select {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    font-size: var(--fs-md);
    padding: 0.4rem 0.7rem;
    outline: none;
    cursor: pointer;
    transition: border-color 0.05s;
  }
  /* esta clase gana al anti-zoom de base.css: en táctil, el suelo sin zoom de ios */
  @media (hover: none) {
    .locale-select { font-size: var(--fs-input-touch); }
  }

  .locale-select:focus {
    border-color: var(--accent);
  }

  .text-input {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    font-size: var(--fs-md);
    padding: 0.4rem 0.7rem;
    outline: none;
    width: 180px;
    transition: border-color 0.05s;
  }

  .text-input:focus {
    border-color: var(--accent);
  }

  .text-input::placeholder {
    color: var(--text-muted);
  }

  /* marcas de rol/estado junto al nombre en la whitelist */
  .user-label {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
  }
  .user-badge {
    display: inline-block;
    padding: 0.1rem 0.45rem;
    border-radius: var(--radius);
    font-size: var(--fs-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: var(--track-tight);
    vertical-align: middle;
  }

  .user-badge--admin {
    background: var(--accent-a15);
    color: var(--accent);
  }

  .user-badge--inactive {
    background: var(--danger-a10);
    color: var(--danger);
  }

  .action-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.4rem 0.85rem;
    border-radius: var(--radius);
    border: none;
    background: var(--accent);
    color: var(--on-accent);
    cursor: pointer;
    font-size: var(--fs-md);
    font-weight: 500;
    text-decoration: none;
    transition: background 0.05s;
    white-space: nowrap;
  }

  .action-btn:hover {
    background: var(--accent-hover);
    color: var(--on-accent);
  }

  .action-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .action-btn--secondary {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text-muted);
  }

  .action-btn--secondary:hover {
    border-color: var(--text-muted);
    color: var(--text);
    background: transparent;
  }

  .action-btn--danger {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text-muted);
  }

  .action-btn--danger:hover {
    border-color: var(--danger);
    color: var(--danger);
    background: transparent;
  }

  .file-input-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.4rem 0.85rem;
    border-radius: var(--radius);
    border: 1px solid var(--border);
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
    font-size: var(--fs-md);
    transition: all 0.05s;
    white-space: nowrap;
  }

  .file-input-btn:hover {
    border-color: var(--text-muted);
    color: var(--text);
  }

  .file-input-btn input {
    display: none;
  }

  .import-control, .export-control, .input-control {
    display: flex;
    gap: 0.5rem;
  }

  .import-results {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    border-top: 1px solid var(--border);
    padding-top: 0.75rem;
  }

  .import-results-header {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    color: var(--accent);
    font-size: var(--fs-md);
    font-weight: 500;
  }

  .import-stats {
    display: flex;
    gap: 1.5rem;
  }

  .import-stat {
    display: flex;
    flex-direction: column;
  }

  .import-stat-value {
    font-size: var(--fs-lg);
    font-weight: 600;
  }

  .import-stat-label {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }

  .import-error {
    color: var(--danger);
    font-size: var(--fs-md);
    border-top: 1px solid var(--border);
    padding-top: 0.75rem;
  }

  .lastfm-label {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }

  .lastfm-control {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }

  .lastfm-progress {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }

  .lastfm-note {
    font-size: var(--fs-sm);
    color: var(--accent);
    padding-top: 0.5rem;
  }

  .pref-desc--list {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  .scrobbler-urls {
    padding-left: 1.1rem;
    word-break: break-all;
  }

  .token-reveal {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
    padding-top: 0.5rem;
  }

  .token-value {
    font-family: monospace;
    font-size: var(--fs-sm);
    color: var(--text-muted);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.35rem 0.6rem;
    word-break: break-all;
    user-select: all;
  }

  @media (max-width: 768px) {
    /* las apiladas (--stack) ya van en columna y estiran su control al ancho de la fila */
    .pref-row:not(.pref-row--stack) {
      flex-direction: column;
      align-items: flex-start;
      gap: 0.75rem;
    }

    .import-stats {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 0.75rem;
    }
  }
</style>
