<script lang="ts">
  /**
   * `/ciel-3d`: the 3D sky PROTOTYPE, beside the map rather than in place of it, so its feel can be
   * judged on a computer and a phone before anything else changes. Same data as the map (the graph
   * store), same access rule (the global ICM gate in `hooks.server.ts`).
   */
  import { onMount } from 'svelte';
  import { ArrowLeft, LoaderCircle } from '@lucide/svelte';
  import { graphStore } from '#lib/stores/graphStore.js';
  import Sky3DCanvas from '#lib/components/Canvas/Sky3DCanvas.svelte';
  import { m } from '#lib/paraglide/messages.js';

  let loaded = $state(false);

  onMount(async () => {
    await graphStore.load();
    loaded = true;
  });
</script>

<svelte:head>
  <title>{m.sky3d_title()}</title>
  <meta name="robots" content="noindex" />
</svelte:head>

{#if loaded && $graphStore.people.length > 0}
  <Sky3DCanvas
    people={$graphStore.people}
    relations={$graphStore.relations}
    positions={$graphStore.positions}
  />
{:else}
  <div class="loading" role="status">
    <LoaderCircle class="spin" aria-hidden="true" />
    <span>{loaded ? m.sky3d_empty() : m.sky3d_loading()}</span>
  </div>
{/if}

<header class="bar">
  <a class="back" href="/">
    <ArrowLeft aria-hidden="true" size={18} />
    <span>{m.sky3d_back()}</span>
  </a>
  <p class="hint">{m.sky3d_hint()}</p>
</header>

<style>
  .bar {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    display: flex;
    gap: 1rem;
    align-items: center;
    padding: 0.75rem 1rem;
    color: #fff;
    pointer-events: none;
  }
  .back {
    display: inline-flex;
    gap: 0.4rem;
    align-items: center;
    padding: 0.4rem 0.8rem;
    border-radius: 999px;
    background: rgba(10, 12, 30, 0.75);
    color: inherit;
    text-decoration: none;
    pointer-events: auto;
  }
  .hint {
    margin: 0;
    opacity: 0.7;
    font-size: 0.85rem;
  }
  .loading {
    position: fixed;
    inset: 0;
    display: flex;
    gap: 0.6rem;
    align-items: center;
    justify-content: center;
    background: #05060f;
    color: #c8cbe0;
  }
  .loading :global(.spin) {
    animation: spin 1s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
