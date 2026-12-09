<!--
  The step-up notice, shown BEFORE a form is filled: a session a Canari handoff opened may browse
  but every write is refused until the user signs in through MiConnect in this browser
  (docs/wiki/authentication.md, "The step-up"). Typing first and being bounced after would lose the
  input, so each write UI renders this one component; it renders nothing for an ordinary session.
  The button is a link to the step-up sign-in, which brings the user back to the current page.
-->
<script lang="ts">
  import { page } from '$app/state';
  import { ShieldCheck } from '@lucide/svelte';
  import { m } from '#lib/paraglide/messages.js';
  import { stepUpLoginUrl } from '#lib/step-up.js';
  import { currentPath } from '#lib/return-to.js';

  let show = $derived(page.data.user?.viaHandoff === true);
  let href = $derived(stepUpLoginUrl(currentPath(page.url)));
</script>

{#if show}
  <div class="step-up-notice" role="status">
    <ShieldCheck size={18} aria-hidden="true" />
    <p>{m.step_up_notice()}</p>
    <a class="step-up-button" {href}>{m.step_up_button()}</a>
  </div>
{/if}

<style>
  .step-up-notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
    padding: 0.625rem 0.75rem;
    margin: 0.5rem 0;
    border: 1px solid #f59e0b;
    border-radius: 0.5rem;
    background: rgba(245, 158, 11, 0.12);
    color: #fde68a;
    font-size: 0.875rem;
  }
  .step-up-notice p {
    flex: 1 1 14rem;
    margin: 0;
  }
  .step-up-button {
    padding: 0.375rem 0.75rem;
    border-radius: 0.375rem;
    background: #f59e0b;
    color: #1c1917;
    font-weight: 600;
    text-decoration: none;
  }
  .step-up-button:hover {
    background: #fbbf24;
  }
</style>
