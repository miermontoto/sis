<script lang="ts">
  import type { MeResponse } from '$lib/api';
  import IconArtist from '$lib/icons/IconArtist.svelte';
  import IconSettings from '$lib/icons/IconSettings.svelte';
  import IconLogout from '$lib/icons/IconLogout.svelte';
  import IconLastfm from '$lib/icons/IconLastfm.svelte';
  import IconChevronRight from '$lib/icons/IconChevronRight.svelte';
  import { instanceOrigin, isNativeApp } from '$lib/instance';

  // apk: el webview corre en https://localhost, así que un href relativo a
  // /auth/logout no llega a la api. se llama a la instancia por CapacitorHttp
  // (borra la cookie del jar nativo) y se vuelve al login de la spa
  function nativeLogout(e: MouseEvent) {
    if (!isNativeApp()) return;
    e.preventDefault();
    void fetch(`${instanceOrigin()}/auth/logout`).finally(() => {
      window.location.href = '/login';
    });
  }

  // menú de cuenta compartido por el badge del sidebar, el de la cabecera móvil y
  // el botón de cuenta de la columna del Duo (`side`: lo coloca el layout).
  // `header` sólo en móvil: en el sidebar el nombre ya está en el propio badge
  // justo debajo, y repetirlo sería la misma etiqueta dos veces seguidas.
  let {
    user,
    placement = 'up',
    header = false,
    onnavigate,
  }: {
    user: MeResponse;
    placement?: 'up' | 'down' | 'side';
    header?: boolean;
    onnavigate?: () => void;
  } = $props();

  const ICON_SIZE = 15;
  const AVATAR_ICON_SIZE = 18;
  const CHEVRON_SIZE = 12;

  let profileHref = $derived(`/u/${encodeURIComponent(user.spotifyId ?? '')}`);
</script>

<div class="user-menu user-menu--{placement}" role="menu">
  {#if header}
    <div class="user-menu-header">
      <div class="user-menu-avatar">
        {#if user.imageUrl}
          <img src={user.imageUrl} alt="" />
        {:else}
          <IconArtist size={AVATAR_ICON_SIZE} />
        {/if}
      </div>
      <div class="user-menu-ident">
        <span class="user-menu-name">
          {user.displayName ?? user.spotifyId}
          {#if user.isAdmin}<span class="user-menu-admin">admin</span>{/if}
        </span>
        <span class="user-menu-id">{user.spotifyId}</span>
      </div>
    </div>
    {#if user.lastfmUsername}
      <div class="user-menu-linked">
        <IconLastfm size={CHEVRON_SIZE} />
        <span>{user.lastfmUsername}</span>
      </div>
    {/if}
  {/if}

  <div class="user-menu-group">
    <a href={profileHref} class="user-menu-item" role="menuitem" onclick={onnavigate}>
      <span class="user-menu-icon"><IconArtist size={ICON_SIZE} /></span>
      <span class="user-menu-label">Profile</span>
      <span class="user-menu-chevron"><IconChevronRight size={CHEVRON_SIZE} /></span>
    </a>
    <a href="/settings" class="user-menu-item" role="menuitem" onclick={onnavigate}>
      <span class="user-menu-icon"><IconSettings size={ICON_SIZE} /></span>
      <span class="user-menu-label">Settings</span>
      <span class="user-menu-chevron"><IconChevronRight size={CHEVRON_SIZE} /></span>
    </a>
  </div>
  <div class="user-menu-sep"></div>
  <div class="user-menu-group">
    <a href="/auth/logout" class="user-menu-item user-menu-item--danger" role="menuitem" onclick={nativeLogout}>
      <span class="user-menu-icon"><IconLogout size={ICON_SIZE} /></span>
      Log out
    </a>
  </div>
</div>

<style>
  /* cabecera, grupos de entradas y separador apilados: el hueco entre ellos es del menú */
  .user-menu {
    position: absolute;
    z-index: 200;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding: 0.25rem;
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: 0 12px 32px color-mix(in srgb, var(--shadow-color) 50%, transparent);
    animation: user-menu-pop 0.12s ease-out;
  }
  /* sidebar: crece hacia arriba y ocupa el ancho del badge */
  .user-menu--up {
    /* deja pasar el pill de admin, que sobresale del borde superior del badge */
    --user-menu-gap: 0.6rem;
    bottom: calc(100% + var(--user-menu-gap));
    left: 0;
    right: 0;
  }
  /* puente invisible sobre el hueco: el menú se abre en hover y el ratón tiene
     que poder cruzar del badge al panel sin salirse del wrap */
  .user-menu--up::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    bottom: calc(-1 * var(--user-menu-gap));
    height: var(--user-menu-gap);
  }
  /* cabecera móvil: cuelga del avatar, alineado a la derecha */
  .user-menu--down {
    top: calc(100% + 0.5rem);
    right: 0;
    min-width: 200px;
  }
  @keyframes user-menu-pop {
    from { opacity: 0; transform: translateY(var(--user-menu-pop-from, -4px)); }
    to { opacity: 1; transform: translateY(0); }
  }
  .user-menu--up {
    --user-menu-pop-from: 4px;
  }
  /* columna del Duo: el layout fija la caja junto al botón nativo (crece hacia arriba desde su pie) */
  .user-menu--side {
    position: static;
    min-width: 200px;
    --user-menu-pop-from: 4px;
  }

  .user-menu-header {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0.5rem 0.55rem 0.55rem;
    border-bottom: 1px solid var(--fg-a05);
  }

  .user-menu-avatar {
    width: 34px;
    height: 34px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    overflow: hidden;
    background: var(--bg-hover);
    color: var(--text-muted);
    box-shadow: 0 0 0 1px var(--border);
  }
  .user-menu-avatar img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .user-menu-ident {
    display: flex;
    flex-direction: column;
    min-width: 0;
    line-height: 1.3;
  }

  .user-menu-name {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .user-menu-admin {
    flex-shrink: 0;
    padding: 0 0.25rem;
    border-radius: var(--radius);
    background: var(--accent-a10);
    color: var(--accent);
    font-family: var(--font-mono);
    font-size: var(--fs-2xs);
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: var(--track);
  }

  .user-menu-id {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* cuenta enlazada: identidad, no acción (el enlace/desenlace vive en settings) */
  .user-menu-linked {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.1rem 0.6rem 0.4rem;
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
  }
  .user-menu-linked span {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .user-menu-item {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0.45rem 0.6rem;
    border-radius: var(--radius);
    font-size: var(--fs-sm);
    color: var(--text);
    text-decoration: none;
    transition: background 0.05s, color 0.05s;
  }
  .user-menu-item:hover {
    background: var(--bg-hover);
  }

  .user-menu-icon {
    display: flex;
    flex-shrink: 0;
    color: var(--text-muted);
    transition: color 0.05s;
  }
  .user-menu-item:hover .user-menu-icon {
    color: var(--accent);
  }

  .user-menu-label {
    flex: 1;
  }
  .user-menu-chevron {
    display: flex;
    color: var(--text-muted);
    opacity: 0.35;
    transition: opacity 0.05s, transform 0.05s;
  }
  .user-menu-item:hover .user-menu-chevron {
    opacity: 1;
    transform: translateX(2px);
  }

  .user-menu-group {
    display: flex;
    flex-direction: column;
  }
  /* la línea, sangrada: el relleno lateral es de la propia pieza y el fondo sólo pinta el contenido */
  .user-menu-sep {
    height: 1px;
    padding-inline: 0.35rem;
    background: var(--fg-a05) content-box;
  }

  .user-menu-item--danger {
    color: var(--danger);
  }
  .user-menu-item--danger:hover {
    background: var(--danger-a10);
  }
  .user-menu-item--danger:hover .user-menu-icon {
    color: var(--danger);
  }

  @media (prefers-reduced-motion: reduce) {
    .user-menu {
      animation: none;
    }
    .user-menu-item:hover .user-menu-chevron {
      transform: none;
    }
  }
</style>
