<script lang="ts">
  import { onMount } from 'svelte';
  import { fade, scale } from 'svelte/transition';
  import { Crosshair, Network, Search, UserPlus, Lock, X } from '@lucide/svelte';
  import AddRelativeModal from '#lib/components/AddRelativeModal.svelte';
  import { m } from '#lib/paraglide/messages.js';
  import { formatPromoShort } from '#lib/utils/format.js';
  import type { EntourageResponse, RelationRole } from '#lib/types/graph.js';
  import type { SessionUser } from '#lib/types/api.js';
  import type { OnboardingEvent } from '#lib/onboarding.js';

  /**
   * The first-login wizard (docs/wiki/onboarding.md): welcome + read-only MiConnect details,
   * godparents and godchildren, then a three-screen tour of the map. Never blocking: "Plus tard"
   * closes it at every step. What happened is reported through `report`; the family is written
   * through the Entourage modal, i.e. the existing `/api/relationships` path - no write path of
   * its own.
   */
  let {
    user,
    startStep = 0,
    report,
    onClose,
    onFamilyChanged,
  }: {
    user: SessionUser;
    /** 0 welcome, 1 family, 2-4 tour. The reminder reopens at the first unfinished half. */
    startStep?: number;
    report: (event: OnboardingEvent) => void;
    onClose: () => void;
    /** The graph changed (a link was added): the map should reload. */
    onFamilyChanged: () => void;
  } = $props();

  const FAMILY_STEP = 1;
  const FIRST_TOUR_STEP = 2;
  const LAST_STEP = 4;
  const TOTAL = LAST_STEP + 1;

  // svelte-ignore state_referenced_locally
  let step = $state(startStep);
  let entourage = $state<EntourageResponse | null>(null);
  let familyFailed = $state(false);
  let adding = $state<RelationRole | null>(null);
  let changed = false;

  /** The family step counts as seen the moment it is displayed, done or skipped. */
  $effect(() => {
    if (step === FAMILY_STEP) {
      report('godparent_seen');
      void loadFamily();
    }
  });

  async function loadFamily() {
    familyFailed = false;
    try {
      const res = await fetch('/api/entourage');
      if (!res.ok) throw new Error(`entourage ${res.status}`);
      entourage = (await res.json()) as EntourageResponse;
    } catch (error) {
      console.error('[Onboarding] family not loaded', error);
      familyFailed = true;
    }
  }

  /**
   * Whether an official slot is still free on that side. The server owns the 1/1/3/2 rules; this
   * only spares a button that could not succeed (adoption links are managed in "Mon arbre").
   */
  function canAdd(role: RelationRole): boolean {
    if (!entourage) return true;
    const members = role === 'parrain' ? entourage.parrains : entourage.fillots;
    const max = role === 'parrain' ? entourage.maxParrains : entourage.maxFillots;
    return members.filter((x) => x.kind === 'parrainage').length < max.parrainage;
  }

  /**
   * The add-relative modal takes the focus itself when it opens (its search field); when it closes,
   * the focus returns to the button that opened it.
   */
  let addOpener: HTMLElement | null = null;
  $effect(() => {
    if (!adding) return;
    return () => addOpener?.focus?.();
  });

  function openAdd(role: RelationRole) {
    addOpener = document.activeElement as HTMLElement | null;
    adding = role;
  }

  function onAdded() {
    adding = null;
    changed = true;
    void loadFamily();
  }

  let dialogEl = $state<HTMLDivElement | null>(null);

  const FOCUSABLE =
    'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

  /** Focus enters the dialog, and returns to what held it when the dialog closes. */
  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogEl?.querySelector<HTMLElement>('.primary')?.focus();
    return () => previous?.focus?.();
  });

  /** Escape is "Plus tard" and Tab stays inside the dialog; both scoped to the dialog itself. */
  function onDialogKeydown(e: KeyboardEvent) {
    // While the add-relative modal is open it owns the keyboard: its own handlers and focus.
    if (adding) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      later();
      return;
    }
    if (e.key !== 'Tab' || !dialogEl) return;
    const items = [...dialogEl.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function finish(event?: OnboardingEvent) {
    if (event) report(event);
    if (changed) onFamilyChanged();
    onClose();
  }

  /**
   * "Plus tard": closes at once. Leaving a tour screen is the tour dismissed; earlier it records
   * that the wizard was opened (idempotent, and the banner rule needs it even if the report made
   * when it opened was lost).
   */
  function later() {
    finish(step >= FIRST_TOUR_STEP ? 'tour_dismissed' : 'opened');
  }

  function next() {
    if (step === LAST_STEP) finish('tour_completed');
    else step += 1;
  }

  const tour = [
    { icon: Crosshair, title: m.onb_tour_find_title(), body: m.onb_tour_find_body() },
    { icon: Network, title: m.onb_tour_family_title(), body: m.onb_tour_family_body() },
    { icon: Search, title: m.onb_tour_search_title(), body: m.onb_tour_search_body() },
  ];
  let tourScreen = $derived(tour[step - FIRST_TOUR_STEP]);
</script>

<div class="backdrop" transition:fade={{ duration: 150 }} role="presentation">
  <div
    class="dialog"
    transition:scale={{ duration: 180, start: 0.96 }}
    role="dialog"
    aria-modal="true"
    aria-label={m.onb_dialog_label()}
    tabindex="-1"
    bind:this={dialogEl}
    onkeydown={onDialogKeydown}
  >
    <header>
      <span class="progress">{m.onb_step_of({ current: step + 1, total: TOTAL })}</span>
      <button class="close" onclick={later} aria-label={m.onb_later()}><X size={20} /></button>
    </header>

    <div class="body">
      {#if step === 0}
        <h2>{m.onb_welcome_title()}</h2>
        <p>{m.onb_welcome_body()}</p>
        <h3>{m.onb_identity_title()}</h3>
        <dl class="identity">
          <dt>{m.onb_identity_name()}</dt>
          <dd>{user.name}</dd>
          <dt>{m.onb_identity_promo()}</dt>
          <dd>{user.promo ? m.common_promo({ level: user.promo }) : m.onb_identity_unknown()}</dd>
          <dt>{m.onb_identity_formation()}</dt>
          <dd>{user.formation ?? m.onb_identity_unknown()}</dd>
        </dl>
        <p class="note"><Lock size={14} /> {m.onb_identity_note()}</p>
      {:else if step === FAMILY_STEP}
        <h2>{m.onb_family_title()}</h2>
        <p>{m.onb_family_body()}</p>
        {#if familyFailed}
          <p class="note">{m.onb_family_load_failed()}</p>
        {:else}
          {@render group(m.onb_family_parents(), entourage?.parrains ?? [])}
          {#if canAdd('parrain')}
            <button class="add" onclick={() => openAdd('parrain')}>
              <UserPlus size={16} />
              {m.onb_family_add_parent()}
            </button>
          {/if}
          {@render group(m.onb_family_children(), entourage?.fillots ?? [])}
          {#if canAdd('fillot')}
            <button class="add" onclick={() => openAdd('fillot')}>
              <UserPlus size={16} />
              {m.onb_family_add_child()}
            </button>
          {/if}
        {/if}
      {:else if tourScreen}
        {@const Icon = tourScreen.icon}
        <div class="tour-icon"><Icon size={28} /></div>
        <h2>{tourScreen.title}</h2>
        <p>{tourScreen.body}</p>
      {/if}
    </div>

    <footer>
      <button class="ghost" onclick={later}>{m.onb_later()}</button>
      <button class="primary" onclick={next}>
        {step === LAST_STEP ? m.onb_done() : m.onb_next()}
      </button>
    </footer>
  </div>
</div>

{#if adding}
  <AddRelativeModal
    role={adding}
    kind="parrainage"
    title={m.tree_add_title({
      who: adding === 'parrain' ? m.tree_role_godparent() : m.tree_role_godchild(),
      kind: m.tree_kind_official(),
    })}
    onClose={() => (adding = null)}
    {onAdded}
  />
{/if}

{#snippet group(label: string, members: EntourageResponse['parrains'])}
  <h3>{label}</h3>
  {#if members.length === 0}
    <p class="none">{m.onb_family_none()}</p>
  {:else}
    <ul class="members">
      {#each members as member (member.relId)}
        <li>
          <span>{member.prenom} {member.nom}</span>
          <small>{formatPromoShort(member.level)}</small>
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 1300;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    background: rgba(2, 5, 12, 0.72);
    backdrop-filter: blur(4px);
  }
  .dialog {
    width: 100%;
    max-width: 440px;
    max-height: calc(100dvh - 32px);
    display: flex;
    flex-direction: column;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sheet);
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.5);
    color: var(--text-main);
  }
  header,
  footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 16px;
  }
  .progress {
    font-size: 0.75rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-dim);
  }
  .close {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border: none;
    border-radius: var(--radius-pill);
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
  }
  .body {
    padding: 4px 20px 16px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  h2 {
    font-size: 1.25rem;
  }
  h3 {
    margin-top: 6px;
    font-size: 0.8rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-dim);
  }
  p {
    line-height: 1.5;
    color: var(--text-soft);
  }
  .note {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.85rem;
    color: var(--text-dim);
  }
  .note :global(svg) {
    flex-shrink: 0;
  }
  .identity {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 6px 16px;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    background: rgba(255, 255, 255, 0.03);
  }
  .identity dt {
    color: var(--text-dim);
  }
  .members {
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .members li {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-control);
  }
  .members small,
  .none {
    color: var(--text-dim);
  }
  .add {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    align-self: flex-start;
    min-height: 40px;
    padding: 0 14px;
    border: 1px dashed var(--border);
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--accent-soft);
    cursor: pointer;
  }
  .tour-icon {
    display: grid;
    place-items: center;
    width: 56px;
    height: 56px;
    border-radius: var(--radius-pill);
    background: rgba(59, 130, 246, 0.15);
    color: var(--accent-soft);
  }
  footer button {
    min-height: 44px;
    padding: 0 18px;
    border-radius: var(--radius-pill);
    border: none;
    font-weight: 600;
    cursor: pointer;
  }
  .ghost {
    background: transparent;
    color: var(--text-dim);
  }
  .primary {
    background: var(--accent);
    color: white;
  }
</style>
