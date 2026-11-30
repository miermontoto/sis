<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { Capacitor } from '@capacitor/core';
  import IconSpotify from '$lib/icons/IconSpotify.svelte';
  import IconLastfm from '$lib/icons/IconLastfm.svelte';
  import IconMier from '$lib/icons/IconMier.svelte';
  import IconLock from '$lib/icons/IconLock.svelte';
  import { instanceOrigin, isForeignInstance, isNativeApp, instanceLabel } from '$lib/instance';
  import Wordmark from '$lib/components/Wordmark.svelte';

  // un returnTo que apunta al propio login (urls que dejó el bucle de 401) vuelve al
  // dashboard: tras autenticarse aterrizaría otra vez aquí
  const LOGIN_PATH = '/login';
  // sis es autoalojado: quien llega a una instancia ajena sin invitación tiene la guía a mano
  const GUIDE_ROUTE = '/guide';
  let returnTo = $derived.by(() => {
    const target = page.url.searchParams.get('returnTo') || '/';
    return target.startsWith(LOGIN_PATH) ? '/' : target;
  });
  let loginHref = $derived('/auth/login?returnTo=' + encodeURIComponent(returnTo));
  let lastfmHref = $derived('/auth/lastfm/login?returnTo=' + encodeURIComponent(returnTo));
  let mieridHref = $derived('/auth/mierid/login?returnTo=' + encodeURIComponent(returnTo));

  // los botones de sso alternativos solo aparecen si el server tiene credenciales.
  // mier.info además sólo en la instancia principal: el cliente oidc existe para
  // ella, así que en el apk conectado a otra instancia no se ofrece aunque el
  // server diga que sí
  let lastfmEnabled = $state(false);
  let mieridEnabled = $state(false);
  // apk: instancia a la que se va a entrar, con enlace para cambiarla
  const native = isNativeApp();
  const instance = native ? instanceLabel() : '';
  onMount(() => {
    const base = instanceOrigin();
    const check = async (path: string, set: (v: boolean) => void) => {
      try {
        const res = await fetch(`${base}${path}`);
        set((await res.json()).enabled === true);
      } catch {}
    };
    void check('/auth/lastfm/enabled', (v) => (lastfmEnabled = v));
    if (!isForeignInstance()) void check('/auth/mierid/enabled', (v) => (mieridEnabled = v));
  });

  // oauth móvil (apk): el login va al browser del sistema (custom tab) con
  // mobile=1; el callback vuelve a la app por deep link (listener en +layout).
  // preventDefault debe ser síncrono — el check nativo no puede esperar imports.
  function nativeLogin(e: MouseEvent, path = '/auth/login') {
    if (!Capacitor.isNativePlatform()) return; // web: el anchor navega normal
    e.preventDefault();
    void (async () => {
      const { openExternalLogin } = await import('@platform/mobile/deep-link');
      const base = instanceOrigin();
      await openExternalLogin(`${base}${path}?mobile=1&returnTo=${encodeURIComponent(returnTo)}`);
    })();
  }
  let errorCode = $derived(page.url.searchParams.get('error'));
  let retryAfterSec = $derived(parseInt(page.url.searchParams.get('retryAfter') || '0', 10));

  function formatRetry(s: number): string {
    if (s <= 0) return 'shortly';
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    if (h > 0) return `~${h}h ${m}m`;
    if (m > 0) return `~${m}m`;
    return `${s}s`;
  }

  let errorMessage = $derived.by(() => {
    if (!errorCode) return null;
    if (errorCode === 'rate_limited') {
      return `Spotify is rate-limiting the app (retry in ${formatRetry(retryAfterSec)}). Recent over-polling triggered this; try again later.`;
    }
    return `Login failed: ${errorCode}`;
  });
</script>

<div class="login-page">
  <div class="login-container">
    <div class="login-card">
      <div class="logo-area">
        <div class="logo-mark"><Wordmark /></div>
        <div class="tagline">self-hosted listening stats</div>
      </div>

      <div class="login-actions">
        {#if errorMessage}
          <div class="login-error">{errorMessage}</div>
        {/if}

        <a href={loginHref} onclick={nativeLogin} class="login-btn">
          <IconSpotify />
          Sign in with Spotify
        </a>

        {#if lastfmEnabled}
          <a href={lastfmHref} onclick={(e) => nativeLogin(e, '/auth/lastfm/login')} class="login-btn login-btn--lastfm">
            <IconLastfm />
            Sign in with Last.fm
          </a>
        {/if}

        {#if mieridEnabled}
          <a href={mieridHref} onclick={(e) => nativeLogin(e, '/auth/mierid/login')} class="login-btn login-btn--lastfm login-btn--mier">
            <IconMier />
            Sign in with mier.info
          </a>
        {/if}
      </div>

      <div class="login-access">
        <div class="access-notice">
          <IconLock />
          Invite-only access · <a href={GUIDE_ROUTE}>Run your own</a>
        </div>

        {#if native}
          <div class="instance-line">
            {instance} · <a href="/connect">Change instance</a>
          </div>
        {/if}
      </div>
    </div>

    <footer class="login-footer">
      Built by <a href="https://mier.info" target="_blank" rel="noopener">mier</a>
    </footer>
  </div>
</div>

<style>
  .login-page {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 100vh;
    background: var(--bg);
  }

  .login-container {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.5rem;
    width: 100%;
    max-width: 400px;
    padding: 1rem;
  }

  /* la tarjeta apila sus grupos (marca, entrar, acceso) y cada grupo los suyos */
  .login-card {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    text-align: center;
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 2.5rem 2rem 2rem;
    width: 100%;
  }

  .logo-area {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .login-actions {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }

  .login-access {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
  }

  .logo-mark {
    display: flex;
    justify-content: center;
    font-size: var(--fs-3xl);
    color: var(--text);
  }

  .tagline {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    text-transform: uppercase;
    letter-spacing: var(--track-wide);
    color: var(--text-muted);
  }

  .login-error {
    background: color-mix(in srgb, var(--warning) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--warning) 30%, transparent);
    color: var(--warning);
    padding: 0.7rem 0.9rem;
    border-radius: var(--radius);
    font-size: var(--fs-md);
    line-height: 1.4;
    text-align: left;
  }

  .login-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.6rem;
    width: 100%;
    background: var(--accent);
    color: var(--on-accent);
    font-weight: 600;
    font-size: var(--fs-md);
    padding: 0.8rem 1.5rem;
    border-radius: var(--radius);
    text-decoration: none;
    transition: background 0.05s, transform 0.05s;
  }

  .login-btn:hover {
    background: var(--accent-hover);
    transform: translateY(-1px);
  }

  .login-btn:active {
    transform: translateY(0);
  }

  .login-btn--lastfm {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text);
  }

  .login-btn--lastfm:hover {
    background: transparent;
    border-color: #d51007;
    color: #d51007;
  }

  .login-btn--mier:hover {
    border-color: var(--accent);
    color: var(--accent);
  }

  .access-notice {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }

  .access-notice a {
    color: var(--text);
    text-decoration: none;
  }

  .access-notice a:hover {
    color: var(--accent);
  }

  .instance-line {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }

  .instance-line a {
    color: var(--text);
    text-decoration: none;
  }

  .login-footer {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }

  .login-footer a {
    color: var(--text);
    text-decoration: none;
    font-weight: 500;
    transition: color 0.05s;
  }

  .login-footer a:hover {
    color: var(--accent);
  }
</style>
