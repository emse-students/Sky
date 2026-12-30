<script lang="ts">
  import { onMount } from 'svelte';
  import { Sparkles, X } from '@lucide/svelte';
  import OnboardingWizard from '#lib/components/OnboardingWizard.svelte';
  import { graphStore } from '#lib/stores/graphStore.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { SessionUser } from '#lib/types/api.js';
  import type { OnboardingEvent } from '#lib/onboarding.js';

  /**
   * Owns the wizard's server-side state on the map: opens the wizard by itself the first time,
   * then shows the discreet banner while the rule of `needsReminder` holds. The verdicts come from
   * the server (`autoOpen`, `reminder`); this component never re-derives them.
   */
  let { user }: { user: SessionUser } = $props();

  interface Verdict {
    godparentSeen: boolean;
    autoOpen: boolean;
    reminder: boolean;
    tour: 'pending' | 'completed' | 'dismissed';
  }

  let verdict = $state<Verdict | null>(null);
  let open = $state(false);
  let bannerHidden = $state(false);

  let startStep = $derived(!verdict?.godparentSeen ? 0 : verdict.tour === 'pending' ? 2 : 0);

  onMount(() => {
    void refresh(true);
  });

  async function refresh(maybeOpen: boolean) {
    try {
      const res = await fetch('/api/onboarding');
      if (!res.ok) throw new Error(`onboarding ${res.status}`);
      verdict = (await res.json()) as Verdict;
      if (maybeOpen && verdict.autoOpen) {
        await report('opened');
        open = true;
      }
    } catch (error) {
      // Never blocking: without the state there is simply no wizard.
      console.error('[Onboarding] state not loaded', error);
    }
  }

  async function report(event: OnboardingEvent) {
    try {
      const res = await fetch('/api/onboarding', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event }),
      });
      if (res.ok) verdict = (await res.json()) as Verdict;
      else console.error('[Onboarding] event refused', event, res.status);
    } catch (error) {
      console.error('[Onboarding] event not sent', event, error);
    }
  }

  function resume() {
    open = true;
  }
</script>

{#if verdict?.reminder && !open && !bannerHidden}
  <div class="reminder" role="status">
    <Sparkles size={16} />
    <span>{m.onb_reminder_text()}</span>
    <button class="resume" onclick={resume}>{m.onb_reminder_resume()}</button>
    <button
      class="hide"
      onclick={() => (bannerHidden = true)}
      aria-label={m.onb_reminder_dismiss()}
    >
      <X size={16} />
    </button>
  </div>
{/if}

{#if open}
  <OnboardingWizard
    {user}
    {startStep}
    {report}
    onClose={() => (open = false)}
    onFamilyChanged={() => graphStore.load()}
  />
{/if}

<style>
  .reminder {
    position: fixed;
    top: calc(var(--nav-height) + 8px);
    left: 50%;
    transform: translateX(-50%);
    z-index: 1100;
    display: flex;
    align-items: center;
    gap: 8px;
    max-width: calc(100vw - 24px);
    padding: 4px 4px 4px 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius-pill);
    background: var(--glass-bg);
    backdrop-filter: blur(12px);
    color: var(--text-soft);
    font-size: 0.8rem;
  }
  .reminder span {
    min-width: 0;
    white-space: nowrap;
  }
  .reminder :global(svg) {
    flex-shrink: 0;
  }
  .resume {
    min-height: 36px;
    padding: 0 14px;
    border: none;
    border-radius: var(--radius-pill);
    background: var(--accent);
    color: white;
    font-weight: 600;
    cursor: pointer;
  }
  .hide {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border: none;
    border-radius: var(--radius-pill);
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
  }
  @media (max-width: 768px) {
    .reminder {
      top: 64px;
    }
  }
</style>
