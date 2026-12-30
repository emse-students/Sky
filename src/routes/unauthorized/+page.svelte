<script lang="ts">
  import { ShieldAlert } from '@lucide/svelte';
  import { m } from '#lib/paraglide/messages.js';
  import Seo from '#lib/components/Seo.svelte';
</script>

<!--
  The only page besides the landing that a signed-out visitor can reach, and the only one that has
  to say `noindex` rather than rely on being unreachable: everything else in Sky redirects to the
  login flow, so a crawler never gets a page to index. This one answers 200 to anyone, and it is a
  refusal, not a destination.
-->
<Seo
  meta={{
    title: m.unauthorized_page_title(),
    description: m.seo_site_description(),
    noindex: true,
  }}
/>

<div class="unauthorized">
  <ShieldAlert size={64} class="icon" />
  <h1>{m.unauthorized_title()}</h1>
  <p>{m.unauthorized_body()}</p>
  <p class="hint">{m.unauthorized_hint()}</p>
  <form method="POST" action="/auth/logout">
    <button class="back" type="submit">{m.common_logout()}</button>
  </form>
</div>

<style>
  .unauthorized {
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1rem;
    padding: 2rem;
    text-align: center;
    color: #e2e8f0;
    background: radial-gradient(circle at 50% 30%, var(--surface-2), #0b1120 70%);
  }

  :global(.unauthorized .icon) {
    color: var(--danger-soft);
  }

  h1 {
    font-size: 1.75rem;
    font-weight: 700;
    margin: 0;
  }

  p {
    max-width: 32rem;
    line-height: 1.6;
    color: var(--text-dim);
    margin: 0;
  }

  .hint {
    font-size: 0.9rem;
  }

  .back {
    margin-top: 1rem;
    padding: 0.6rem 1.4rem;
    border-radius: 9999px;
    background: #334155;
    color: #e2e8f0;
    border: none;
    font: inherit;
    cursor: pointer;
    transition: background 0.2s;
  }

  .back:hover {
    background: #475569;
  }
</style>
