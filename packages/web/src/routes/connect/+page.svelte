<script lang="ts">
  // picker de instancia del apk: la app no trae ninguna fijada, así que el
  // primer arranque entra aquí y desde login/settings se puede volver para
  // cambiarla. en web no tiene sentido (la api sirve la spa) y se sale a /.
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { EXAMPLE_INSTANCE, OFFICIAL_INSTANCE, hasInstance, instanceLabel, isNativeApp, probeInstance, switchInstance } from '$lib/instance';
  import { instanceHost, normalizeInstanceUrl } from '$lib/utils/instance-url';
  import Wordmark from '$lib/components/Wordmark.svelte';

  const LOGIN_ROUTE = '/login';
  const GUIDE_ROUTE = '/guide';
  const officialHost = instanceHost(OFFICIAL_INSTANCE);

  let input = $state('');
  let busy = $state(false);
  let error = $state<string | null>(null);
  let current = $state('');

  onMount(() => {
    if (!isNativeApp()) {
      void goto('/');
      return;
    }
    if (hasInstance()) current = instanceLabel();
  });

  async function connect(origin: string | null) {
    if (busy) return;
    if (!origin) {
      error = 'Enter the address of a sis instance. Only https:// is supported.';
      return;
    }
    busy = true;
    error = null;
    try {
      await probeInstance(origin);
    } catch {
      error = `Could not reach a sis instance at ${instanceHost(origin)}.`;
      busy = false;
      return;
    }
    await switchInstance(origin);
    // recarga completa: vacía el L1 en memoria y el espejo de ajustes
    window.location.href = LOGIN_ROUTE;
  }

  function submit(e: SubmitEvent) {
    e.preventDefault();
    void connect(normalizeInstanceUrl(input));
  }
</script>

<div class="connect-page">
  <div class="connect-container">
    <div class="connect-card">
      <div class="connect-intro">
        <div class="logo-mark"><Wordmark /></div>
        <div class="connect-text">
          <h1 class="connect-title">Connect to an instance</h1>
          <p class="connect-desc">sis is self-hosted: this app shows the data of a sis server, one you run or one you were invited to. Enter its address.</p>
        </div>
      </div>

      <div class="connect-actions">
        <form class="connect-form" onsubmit={submit}>
          <input
            class="connect-input"
            type="url"
            inputmode="url"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder={EXAMPLE_INSTANCE}
            bind:value={input}
            disabled={busy}
          />
          {#if error}
            <div class="connect-error">{error}</div>
          {/if}
          <button type="submit" class="connect-btn" disabled={busy}>{busy ? 'Connecting…' : 'Connect'}</button>
        </form>

        <button type="button" class="connect-btn connect-btn--secondary" onclick={() => connect(OFFICIAL_INSTANCE)} disabled={busy}>
          Use {officialHost}
        </button>
        <div class="connect-hint">{officialHost} is the developer's instance and is invite-only.</div>
      </div>

      <a href={GUIDE_ROUTE} class="connect-guide">No server yet? Run your own →</a>

      {#if current}
        <div class="connect-current">
          Currently connected to {current} · <a href={LOGIN_ROUTE}>Keep it</a>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .connect-page {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 100vh;
    background: var(--bg);
  }

  .connect-container {
    width: 100%;
    max-width: 400px;
    padding: 1rem;
  }

  /* la tarjeta apila sus grupos (presentación, conectar, enlaces) y cada grupo los suyos */
  .connect-card {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    text-align: center;
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 2.5rem 2rem 2rem;
  }

  .connect-intro {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }

  .connect-text {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .connect-actions,
  .connect-form {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }

  .logo-mark {
    display: flex;
    justify-content: center;
    font-size: var(--fs-3xl);
    color: var(--text);
  }

  .connect-title {
    font-size: var(--fs-lg);
    font-weight: 600;
  }

  .connect-desc {
    font-size: var(--fs-md);
    color: var(--text-muted);
    line-height: 1.4;
  }

  .connect-input {
    width: 100%;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    font-size: var(--fs-md);
    padding: 0.7rem 0.9rem;
  }

  .connect-input:focus {
    outline: none;
    border-color: var(--accent);
  }

  .connect-error {
    background: color-mix(in srgb, var(--warning) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--warning) 30%, transparent);
    color: var(--warning);
    padding: 0.7rem 0.9rem;
    border-radius: var(--radius);
    font-size: var(--fs-md);
    line-height: 1.4;
    text-align: left;
  }

  .connect-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    background: var(--accent);
    color: var(--on-accent);
    font-weight: 600;
    font-size: var(--fs-md);
    padding: 0.8rem 1.5rem;
    border: none;
    border-radius: var(--radius);
    cursor: pointer;
  }

  .connect-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .connect-btn--secondary {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text);
  }

  .connect-hint {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }

  .connect-guide {
    align-self: center;
    font-size: var(--fs-md);
    color: var(--accent);
    text-decoration: none;
  }

  .connect-current {
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }

  .connect-current a {
    color: var(--text);
    text-decoration: none;
  }
</style>
