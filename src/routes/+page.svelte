<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { groupCanariAssociations } from '#lib/utils/associationKinds.js';
  import { fade, fly } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import { page } from '$app/state';
  import { toStore } from 'svelte/store';
  import {
    graphStore,
    selectedPersonId,
    focusDepth,
    directLinks,
    relationKey,
    filteredGraph,
    profileReopenRequests,
    selectStar,
  } from '#lib/stores/graphStore.js';
  import StarfieldCanvas from '#lib/components/Canvas/StarfieldCanvas.svelte';
  import Sky3DCanvas from '#lib/components/Canvas/Sky3DCanvas.svelte';
  import MapControls from '#lib/components/Canvas/MapControls.svelte';
  import ProfileSheet from '#lib/components/ProfileSheet.svelte';
  import { sheetHeight, sheetLeavesMapUsable } from '#lib/utils/sheet.js';
  import { decideLanding } from '#lib/utils/landing.js';
  import {
    frameStar,
    mapView,
    showWholeSky,
    TOP_BAR_HEIGHT,
    PHONE_TOP_INSET,
    PHONE_CHIP_BOTTOM,
    DESKTOP_CHIP_BOTTOM,
    DRAWER_WIDTH,
  } from '#lib/stores/mapActions.js';
  import { chromeHidden, framingInsets } from '#lib/stores/mapChrome.js';
  import { getPersonName, getPersonInitials, personMatchScore } from '#lib/utils/format.js';
  import {
    Link,
    User,
    LogOut,
    Search,
    Target,
    X,
    ChevronDown,
    LoaderCircle,
    Database,
    ShieldCheck,
    Network,
    ExternalLink,
    ArrowLeft,
    Minus,
    Plus,
  } from '@lucide/svelte';
  import BioMarkdown from '#lib/components/BioMarkdown.svelte';
  import LocaleSwitcher from '#lib/components/LocaleSwitcher.svelte';
  import OnboardingHost from '#lib/components/OnboardingHost.svelte';
  import Seo from '#lib/components/Seo.svelte';
  import { institutionNode, siteNode } from '#lib/seo.js';
  import { m } from '#lib/paraglide/messages.js';
  import { onMediaError } from '#lib/utils/mediaError.js';
  import type { CanariProfileResponse } from '#lib/types/graph.js';

  // UI State
  let searchTerm = '';
  let isSearchActive = false;
  let searchResults: any[] = [];
  let isProfileModalOpen = false;
  let currentProfile: any = null;
  let isLoading = true;
  let innerWidth = 0;

  let innerHeight = 0;

  // The profile panel is a left drawer on desktop and a draggable bottom sheet on a phone
  // (ProfileSheet); `sheetCovered` is how much of the screen bottom the sheet takes.
  $: isMobile = innerWidth > 0 && innerWidth <= 768;
  let sheetCovered = 0;
  $: if (!isProfileModalOpen) sheetCovered = 0;
  // Past half the screen the sheet is being read, not the map: the map chrome (controls and focus
  // hub) steps aside. One predicate for both, so they can never disagree.
  $: showMapChrome = sheetLeavesMapUsable(sheetCovered, innerHeight);
  // Immersive mode on a phone (Sky Map): a tap on empty sky hides every control over the map.
  $: chromeVisible = !isMobile || !$chromeHidden;
  // Phones have no top bar: only the top-right account disc, so a fitted sky clears ~56 px.
  $: topInset = isMobile ? PHONE_TOP_INSET : TOP_BAR_HEIGHT;
  // Where a selected star is centred: between the focus chip's bottom and the peek's top on a
  // phone, right of the person drawer and below the chip on desktop. A selection always opens the
  // sheet (at peek), so the framing is for that band - one rule for the landing, "go to my star",
  // "centre the view" and the auto-zoom (they all go through frameStar).
  $: framingInsets.set(
    isMobile
      ? { top: PHONE_CHIP_BOTTOM, bottom: sheetHeight('peek', innerHeight), left: 0 }
      : { top: DESKTOP_CHIP_BOTTOM, bottom: 0, left: DRAWER_WIDTH }
  );

  // On a phone the search is a disc in the control column that opens the full-screen search.
  let mobileSearchOpen = false;
  let searchInput: HTMLInputElement | undefined;
  async function openMobileSearch() {
    mobileSearchOpen = true;
    await tick();
    searchInput?.focus();
  }
  function closeMobileSearch() {
    mobileSearchOpen = false;
    isSearchActive = false;
    searchTerm = '';
    searchResults = [];
  }

  // The selected person's direct links, listed in the sheet: the accessible path through the graph.
  // Read from the two STORES, never from `currentProfile`: that variable is assigned inside
  // `syncProfile()`, which the `$:` dependency sort cannot see, so on the landing flush this
  // statement ran before the profile existed and froze the empty list ("no links") until the
  // next reselection. The sheet is only open while a person is selected, so the two agree.
  $: currentLinks = directLinks($selectedPersonId, $graphStore.relations);

  // The account menu is rendered only while open, so a closed menu is absent from the
  // accessibility tree (it used to be a hover-only CSS fade, present to screen readers throughout).
  let menuOpen = false;
  function openMenuOnHover(e: PointerEvent) {
    if (e.pointerType === 'mouse') menuOpen = true;
  }
  function closeMenuOnLeave(e: PointerEvent) {
    if (e.pointerType === 'mouse') menuOpen = false;
  }
  function closeMenuOnOutside(e: PointerEvent) {
    if (menuOpen && !(e.target as Element).closest?.('.user-dropdown-container')) menuOpen = false;
  }

  // Text alternative of the canvas (WCAG 1.1.1): what the map shows, in one sentence.
  $: mapSummary =
    $selectedPersonId && currentProfile
      ? m.map_summary_focus({
          name: getPersonName(currentProfile),
          count: $filteredGraph.people.length,
          depth: $focusDepth,
        })
      : m.map_summary_all({ people: people.length, links: $graphStore.relations.length });

  const loadingMessages = [
    m.home_loading_vault(),
    m.home_loading_stars(),
    m.home_loading_constellations(),
    m.home_loading_telescope(),
    m.home_loading_galaxy(),
  ];
  let currentLoadingMessage = loadingMessages[Math.floor(Math.random() * loadingMessages.length)];

  // Per-id flag set when an avatar fails to load, so we fall back to initials.
  let imageErrors: { [id: string]: boolean } = {};

  // Derived values
  // `$app/state` is rune-based and this component is still legacy (`$:`), whose dependencies are
  // read at compile time: a store bridge is what makes `$:` re-run when the page data changes.
  const pageStore = toStore(() => ({ data: page.data, url: page.url }));
  $: user = $pageStore.data.user;
  $: isAuthenticated = !!user;
  $: people = $graphStore.people;

  // Create a map for efficient lookups by ID
  $: peopleMap = new Map(people.map((p) => [p.id, p]));

  // Open the panel of the selected person - on a new selection, and on a tap on the star already
  // selected, which reopens a panel dismissed on a phone (the star stays in focus).
  $: syncProfile($selectedPersonId, $profileReopenRequests, peopleMap);

  function syncProfile(id: string | null, _reopenRequests: number, byId: Map<string, any>) {
    if (!id) {
      isProfileModalOpen = false;
      return;
    }
    const person = byId.get(id);
    if (person) {
      currentProfile = person;
      isProfileModalOpen = true;
    }
  }

  // Canari profile (bio, clubs) of the selected person: the source of truth for
  // everything but parrainage (Sky only edits links, the rest comes from Canari).
  let canariProfile: CanariProfileResponse | null = null;
  /** The profile's memberships sorted by kind, campaign lists of past years and repeats dropped. */
  $: groupedAssociations = groupCanariAssociations(
    canariProfile?.profile ?? { associations: [], formerAssociations: [] }
  );
  let canariLoadedId: string | null = null;
  $: loadCanariProfile($selectedPersonId);

  async function loadCanariProfile(id: string | null) {
    if (!id) {
      canariProfile = null;
      canariLoadedId = null;
      return;
    }
    if (id === canariLoadedId) return;
    canariLoadedId = id;
    canariProfile = null;
    try {
      const r = await fetch(`/api/canari/${id}`);
      if (r.ok) canariProfile = await r.json();
    } catch (e) {
      console.error('[Home] failed to load Canari profile:', e);
    }
  }

  onMount(() => {
    // Rotate the loading messages while the initial load runs.
    const messageInterval = setInterval(() => {
      currentLoadingMessage = loadingMessages[Math.floor(Math.random() * loadingMessages.length)];
    }, 2000);

    // Brief initial-load splash before the graph is ready.
    const timer = setTimeout(() => {
      isLoading = false;
      clearInterval(messageInterval);
    }, 800);

    return () => {
      clearTimeout(timer);
      clearInterval(messageInterval);
    };
  });

  function getAvatarUrl(personId: string): string {
    return `/api/avatar/${personId}`;
  }

  function handleImageError(id: string) {
    // Legacy (non-runes) component: a member assignment already invalidates `imageErrors`.
    imageErrors[id] = true;
  }

  function handleSearch() {
    const query = searchTerm.trim();
    if (!query) {
      isSearchActive = false;
      searchResults = [];
      return;
    }

    // Tolerant ranking: substring, word inversion, promo and typo (edit
    // distance) all handled by personMatchScore (lower score = better match).
    searchResults = people
      .map((p: any) => ({
        p,
        score: personMatchScore(p.nom, p.prenom, p.level, query),
      }))
      .filter((c) => c.score !== null)
      .sort((a, b) => (a.score as number) - (b.score as number))
      .slice(0, 8)
      .map((c) => c.p);

    isSearchActive = true;
  }

  function selectResult(person: any) {
    selectedPersonId.set(person.id);
    frameStar(person.id);
    searchTerm = '';
    isSearchActive = false;
    mobileSearchOpen = false;
  }

  function closeProfile() {
    isProfileModalOpen = false;
    const isMobile = typeof window !== 'undefined' && window.innerHeight > window.innerWidth;
    if (!isMobile) {
      selectedPersonId.set(null);
    }
  }

  function handleLogin() {
    window.location.href = '/auth/login';
  }

  function goToMyProfile() {
    if (user?.id && peopleMap.has(user.id)) {
      // selectStar, not a bare set: when the star is already selected (it is, after the landing)
      // a bare set notifies nobody and a dismissed sheet stayed closed.
      selectStar(user.id);
      frameStar(user.id);
    }
  }

  // First-visit hint: how to use the map, until the first touch or click anywhere - one per view,
  // since the 3D sky's gestures are not the map's. Remembered per browser; storage may be
  // unavailable (private window), in which case it simply shows again.
  const HINT_KEYS = { '2d': 'sky.mapHintSeen', '3d': 'sky.map3dHintSeen' } as const;
  let hintSeen = { '2d': true, '3d': true };
  let coarsePointer = false;
  onMount(() => {
    coarsePointer = window.matchMedia('(pointer: coarse)').matches;
    for (const view of ['2d', '3d'] as const) {
      try {
        hintSeen[view] = localStorage.getItem(HINT_KEYS[view]) === '1';
      } catch (e) {
        console.debug('[Home] hint storage unavailable, showing the hint:', e);
        hintSeen[view] = false;
      }
    }
  });
  $: showHint = !hintSeen[$mapView];
  function dismissHint() {
    if (!showHint) return;
    const view = $mapView;
    hintSeen = { ...hintSeen, [view]: true };
    try {
      localStorage.setItem(HINT_KEYS[view], '1');
    } catch (e) {
      console.debug('[Home] hint storage unavailable, not remembering the dismissal:', e);
    }
  }

  /** "Sortir" and the brand: leave focus and show the whole sky, like the fit button. */
  function resetView() {
    showWholeSky({ top: topInset, bottom: 0 });
  }

  // Land on one's own star once the graph has loaded (decideLanding): selected, its neighbourhood
  // framed at once rather than flown to from the overview, its sheet at peek. Decided ONCE - a
  // later reload of the graph must not yank the view back.
  //
  // From a store SUBSCRIPTION, never a `$:` statement: a store written inside a reactive statement
  // does not re-run the statements already run in that flush, so the selection landed while
  // `syncProfile` never saw it - the star was in focus and no sheet ever opened (Mi 9T, 2026-09-25;
  // pinned in `page.test.ts`).
  let landed = false;
  // The map's data, once signed in (the map component draws whatever the store holds).
  onMount(() => {
    if (isAuthenticated) void graphStore.load();
  });

  onMount(() =>
    graphStore.subscribe((graph) => {
      if (landed || graph.people.length === 0) return;
      landed = true;
      land();
    })
  );

  function land() {
    const profileId = user?.id ?? null;
    const decision = decideLanding({
      signedIn: isAuthenticated,
      profileId,
      starPositioned: !!profileId && !!$graphStore.positions[profileId],
      selectedId: $selectedPersonId,
    });
    // Never the decision itself: `own-star` carries the account's id, which may be a name.
    console.debug(
      '[Home] landing:',
      decision.kind,
      decision.kind === 'keep' ? decision.reason : ''
    );
    if (decision.kind !== 'own-star') return;
    frameStar(decision.id, true);
    selectStar(decision.id);
  }
</script>

<Seo
  meta={{
    title: m.home_page_title(),
    description: m.seo_site_description(),
    imageAlt: m.seo_image_alt(),
    jsonLd: [siteNode($pageStore.url.origin), institutionNode()],
  }}
/>

<svelte:window
  bind:innerWidth
  bind:innerHeight
  onpointerdown={(e) => {
    dismissHint();
    closeMenuOnOutside(e);
  }}
/>

<StarfieldCanvas />

{#if isAuthenticated}
  <!-- One map, flat or lifted (owner, 2026-12-09). Remounted on a reload of the graph: its scene is
       built from the graph once; it starts again from the view it mirrored into cameraStore. -->
  {#key $graphStore}
    {#if $graphStore.people.length > 0}
      <Sky3DCanvas />
    {/if}
  {/key}
  <p class="sr-only" aria-live="polite">{mapSummary}</p>
  <!-- First-login wizard and its reminder; a Canari-handoff session may change nothing. -->
  {#if user && !user.viaHandoff && !isLoading}
    <OnboardingHost {user} />
  {/if}
  {#if showMapChrome && chromeVisible}
    <MapControls
      onMe={user?.id && peopleMap.has(user.id) ? goToMyProfile : undefined}
      onSearch={isMobile ? openMobileSearch : undefined}
      {topInset}
      bottomInset={sheetCovered}
    />
  {/if}
  {#if showHint && !isLoading && chromeVisible}
    <div class="map-hint" role="status" style:--sheet-covered="{sheetCovered}px" transition:fade>
      {#if $mapView === '3d'}
        {coarsePointer ? m.map_hint_3d_touch() : m.map_hint_3d_pointer()}
      {:else}
        {coarsePointer ? m.map_hint_touch() : m.map_hint_pointer()}
      {/if}
    </div>
  {/if}

  <nav
    class="nav-glass"
    class:phone={isMobile}
    class:searching={isMobile && mobileSearchOpen}
    class:hidden={!chromeVisible && !mobileSearchOpen}
  >
    <div class="nav-content">
      <a
        href="/"
        class="brand"
        onclick={(e) => {
          e.preventDefault();
          resetView();
        }}
      >
        <div class="logo-wrapper">
          <img
            src="/sky.png"
            alt="Sky"
            class="logo"
            {@attach onMediaError((img) => (img.style.display = 'none'))}
          />
        </div>
        <span class="brand-text">SKY</span>
      </a>

      <div class="search-container">
        {#if isMobile}
          <button class="search-back" onclick={closeMobileSearch} aria-label={m.common_close()}>
            <ArrowLeft size={20} />
          </button>
        {/if}
        <div class="search-box" class:has-focus={isSearchActive}>
          <Search size={18} class="search-icon" aria-hidden="true" />
          <input
            type="search"
            bind:this={searchInput}
            aria-label={m.home_search_label()}
            onkeydown={(e) => {
              if (e.key === 'Escape') {
                // Close the results only: the window-level Escape would also close the sheet.
                e.stopPropagation();
                isSearchActive = false;
                (e.currentTarget as HTMLInputElement).blur();
                if (isMobile) closeMobileSearch();
              }
            }}
            placeholder={isMobile ? m.home_search_placeholder_short() : m.home_search_placeholder()}
            bind:value={searchTerm}
            oninput={handleSearch}
            onfocus={() => searchTerm && (isSearchActive = true)}
            onblur={() => setTimeout(() => (isSearchActive = false), 200)}
          />
          {#if searchTerm}
            <button
              class="clear-search"
              aria-label={m.common_close()}
              onclick={() => {
                searchTerm = '';
                handleSearch();
              }}
            >
              <X size={14} />
            </button>
          {/if}
        </div>

        {#if isSearchActive}
          <div class="search-dropdown" transition:fly={{ y: 10, duration: 200 }}>
            {#if searchResults.length > 0}
              {#each searchResults as result (result.id)}
                <button class="search-item" onclick={() => selectResult(result)}>
                  <div class="item-avatar">
                    {#if imageErrors[result.id]}
                      {getPersonInitials(result)}
                    {:else}
                      <img
                        src={getAvatarUrl(result.id)}
                        alt=""
                        {@attach onMediaError(() => handleImageError(result.id))}
                      />
                    {/if}
                  </div>
                  <div class="item-meta">
                    <span class="item-name">{getPersonName(result)}</span>
                    <span class="item-sub">{m.common_promo({ level: result.level || '-' })}</span>
                  </div>
                </button>
              {/each}
            {:else}
              <div class="search-empty">{m.home_search_empty()}</div>
            {/if}
          </div>
        {/if}
      </div>

      <div class="actions">
        {#if !isAuthenticated}
          <button class="login-trigger" onclick={handleLogin}>
            {m.nav_login()}
          </button>
        {:else}
          <div
            class="user-dropdown-container"
            role="presentation"
            onpointerenter={openMenuOnHover}
            onpointerleave={closeMenuOnLeave}
          >
            <button
              class="user-trigger"
              aria-expanded={menuOpen}
              onclick={() => (menuOpen = !menuOpen)}
              onkeydown={(e) => {
                if (e.key === 'Escape' && menuOpen) {
                  e.stopPropagation();
                  menuOpen = false;
                }
              }}
            >
              <div class="user-avatar-small">
                <img
                  src={getAvatarUrl(user?.id)}
                  alt=""
                  {@attach onMediaError((img) => {
                    img.src = `https://ui-avatars.com/api/?name=${encodeURIComponent(user?.name || 'U')}&background=random`;
                  })}
                />
              </div>
              <span class="user-label">
                {user?.id ? peopleMap.get(user.id)?.prenom || user.name : user.name}
              </span>
              <span class="sr-only">{m.nav_account_menu()}</span>
              <ChevronDown size={14} class="chevron" aria-hidden="true" />
            </button>

            {#if menuOpen}
              <div class="dropdown-menu">
                <button onclick={goToMyProfile} class="menu-item">
                  <User size={16} />
                  {m.nav_my_profile()}
                </button>
                <a href="/tree" class="menu-item">
                  <Network size={16} />
                  {m.nav_my_tree()}
                </a>
                <a href="/account" class="menu-item">
                  <Link size={16} />
                  {m.nav_fix_link()}
                </a>
                <a href="/confidentialite" class="menu-item">
                  <ShieldCheck size={16} />
                  {m.privacy_link()}
                </a>
                {#if user?.role === 'admin'}
                  <div class="menu-divider"></div>
                  <a href="/admin" class="menu-item">
                    <Database size={16} />
                    {m.nav_admin()}
                  </a>
                {/if}
                <div class="menu-divider"></div>
                <div class="menu-item locale-row">
                  <LocaleSwitcher />
                </div>
                <div class="menu-divider"></div>
                <!-- POST, never a link: a GET that ends the session can be fired by any other site. -->
                <form method="POST" action="/auth/logout" class="logout-form">
                  <button type="submit" class="menu-item logout">
                    <LogOut size={16} />
                    {m.nav_logout()}
                  </button>
                </form>
              </div>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </nav>

  {#if !isAuthenticated}
    <a class="privacy-link" href="/confidentialite">{m.privacy_link()}</a>
  {/if}

  {#if isLoading}
    <div class="loader-overlay" transition:fade>
      <div class="loader-content">
        <LoaderCircle class="spin" size={40} />
        <span>{currentLoadingMessage}</span>
      </div>
    </div>
  {/if}

  {#if $selectedPersonId && showMapChrome && chromeVisible}
    <!-- Focus mode is one compact chip, not a card: depth and exit, as wide as its content. -->
    <div
      class="focus-chip"
      role="group"
      aria-label={m.focus_mode()}
      transition:fade={{ duration: 150 }}
    >
      <Target size={16} aria-hidden="true" />
      <span class="chip-depth" aria-live="polite">
        {$focusDepth}
        {$focusDepth > 1 ? m.focus_hops() : m.focus_hop()}
      </span>
      <button
        onclick={() => ($focusDepth = Math.max(1, $focusDepth - 1))}
        disabled={$focusDepth <= 1}
        aria-label={m.focus_depth_less()}
      >
        <Minus size={16} />
      </button>
      <button
        onclick={() => ($focusDepth = Math.min(5, $focusDepth + 1))}
        disabled={$focusDepth >= 5}
        aria-label={m.focus_depth_more()}
      >
        <Plus size={16} />
      </button>
      <button onclick={resetView} aria-label={m.focus_exit_label()}>
        <X size={16} />
      </button>
    </div>
  {/if}

  {#if isProfileModalOpen && currentProfile}
    <ProfileSheet
      mobile={isMobile}
      onClose={closeProfile}
      labelledBy="profile-name"
      bind:covered={sheetCovered}
    >
      <header class="sidebar-hero">
        <div class="hero-avatar">
          <div class="avatar-ring"></div>
          {#if imageErrors[currentProfile.id]}
            <div class="avatar-initials">
              {getPersonInitials(currentProfile)}
            </div>
          {:else}
            <img
              src={getAvatarUrl(currentProfile.id)}
              alt=""
              {@attach onMediaError(() => handleImageError(currentProfile.id))}
            />
          {/if}
        </div>
        <div class="hero-text">
          <h2 id="profile-name">{getPersonName(currentProfile)}</h2>
          <span class="hero-promo">{m.common_promo({ level: currentProfile.level || '-' })}</span>
        </div>
        <div class="hero-actions">
          <button
            class="round-action"
            onclick={() => frameStar(currentProfile.id)}
            aria-label={m.profile_center_view()}
            title={m.profile_center_view()}
          >
            <Target size={20} />
          </button>
          {#if canariProfile?.profile?.sub}
            <a
              class="round-action"
              href={`${$pageStore.data.canariUrl}/profile/${canariProfile.profile.sub}`}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={m.profile_open_canari()}
              title={m.profile_open_canari()}
            >
              <ExternalLink size={20} />
            </a>
          {/if}
        </div>
      </header>

      <section class="sidebar-info">
        <div class="info-block">
          {#if currentLinks.parrains.length === 0 && currentLinks.fillots.length === 0}
            <p class="links-empty">{m.profile_no_links()}</p>
          {/if}
          {#each [{ title: m.profile_godparents(), rels: currentLinks.parrains, end: 'id1' as const }, { title: m.profile_godchildren(), rels: currentLinks.fillots, end: 'id2' as const }] as group (group.end)}
            {#if group.rels.length}
              <h3>{group.title}</h3>
              <ul class="link-list">
                {#each group.rels as rel (relationKey(rel))}
                  {@const other = peopleMap.get(rel[group.end])}
                  {#if other}
                    <li>
                      <button class="link-item" onclick={() => selectResult(other)}>
                        <span class="link-name">{getPersonName(other)}</span>
                        <span class="link-sub">
                          {m.common_promo({ level: other.level || '-' })}{rel.type === 'adoption'
                            ? ` - ${m.tree_kind_adoption()}`
                            : ''}
                        </span>
                      </button>
                    </li>
                  {/if}
                {/each}
              </ul>
            {/if}
          {/each}
        </div>

        {#if canariProfile?.profile?.bio}
          <div class="info-block">
            <h3>{m.profile_bio()}</h3>
            <BioMarkdown source={canariProfile.profile.bio} />
          </div>
        {/if}

        {#each [{ title: m.profile_associations(), rows: groupedAssociations.associations }, { title: m.profile_lists(), rows: groupedAssociations.lists }, { title: m.profile_institutions(), rows: groupedAssociations.institutions }] as group (group.title)}
          {#if group.rows.length}
            <div class="info-block">
              <h3>{group.title}</h3>
              <div class="asso-list">
                {#each group.rows as asso (asso.slug)}
                  <div class="asso-card">
                    {#if asso.logo}
                      <img class="asso-logo" src={asso.logo} alt="" />
                    {/if}
                    <div class="asso-meta">
                      <span class="asso-n">{asso.name}</span>
                      <span class="asso-r">{asso.role}</span>
                    </div>
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        {/each}

        {#if groupedAssociations.former.length}
          <div class="info-block">
            <h3>{m.profile_former_associations()}</h3>
            <div class="asso-list">
              {#each groupedAssociations.former as asso, i (i)}
                <div class="asso-card">
                  {#if asso.logo}
                    <img class="asso-logo" src={asso.logo} alt="" />
                  {/if}
                  <div class="asso-meta">
                    <span class="asso-n">{asso.name}</span>
                    <span class="asso-r">
                      {asso.role}{asso.startYear
                        ? ` (${asso.startYear}${asso.endYear ? `-${asso.endYear}` : ''})`
                        : ''}
                    </span>
                  </div>
                </div>
              {/each}
            </div>
          </div>
        {/if}
      </section>
    </ProfileSheet>
  {/if}
{:else}
  <div class="login-landing" transition:fade>
    <div class="login-card">
      <div class="login-logo">
        <img
          src="/sky.png"
          alt="Sky"
          {@attach onMediaError((img) => (img.style.display = 'none'))}
        />
      </div>
      <h1 class="login-title">SKY</h1>
      <p class="login-tagline">{m.landing_tagline()}</p>
      <p class="login-sub">{m.landing_sub()}</p>
      <button class="login-cta" onclick={handleLogin}>{m.landing_cta()}</button>
      <p class="login-note">{m.landing_note()}</p>
    </div>
  </div>
{/if}

<style>
  .nav-glass {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: var(--nav-height);
    /* Above the person sheet: search results and the account menu must never open under it. */
    z-index: 1200;
    background: var(--glass-bg);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
  }

  .nav-content {
    width: 100%;
    max-width: 1600px;
    margin: 0 auto;
    padding: 0 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 20px;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
    text-decoration: none;
  }
  /* The logo is already a rounded purple tile: it is drawn as itself, at its own corner radius.
     It used to sit inside an accent-blue box, which showed as a blue frame around the purple. */
  .logo-wrapper {
    width: 40px;
    height: 40px;
    display: flex;
  }
  .logo {
    width: 100%;
    height: 100%;
    border-radius: 22%;
  }
  .brand-text {
    font-family: 'Orbitron', sans-serif;
    font-weight: 800;
    font-size: 22px;
    color: var(--text-main);
    letter-spacing: 2px;
  }

  .search-container {
    flex: 1;
    max-width: 500px;
    position: relative;
  }
  .search-box {
    display: flex;
    align-items: center;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid var(--border);
    border-radius: 99px;
    padding: 0 16px;
    gap: 10px;
    height: 44px;
    transition: all 0.2s ease;
  }
  .search-box.has-focus {
    background: rgba(255, 255, 255, 0.1);
    border-color: var(--accent);
    box-shadow: 0 0 0 4px rgba(59, 130, 246, 0.1);
  }
  .search-box input {
    background: transparent;
    border: none;
    color: white;
    width: 100%;
    min-width: 0;
    outline: none;
    font-size: 15px;
    -webkit-appearance: none;
    appearance: none;
  }
  /* The field has its own clear button; the native one of type=search would double it. */
  .search-box input::-webkit-search-cancel-button {
    display: none;
  }
  .clear-search {
    background: rgba(255, 255, 255, 0.1);
    border: none;
    color: white;
    border-radius: 50%;
    width: 20px;
    height: 20px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .search-dropdown {
    position: absolute;
    top: 52px;
    left: 0;
    right: 0;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    overflow: hidden;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.5);
  }
  .search-item {
    width: 100%;
    display: flex;
    align-items: center;
    text-align: left;
    padding: 12px 16px;
    gap: 12px;
    background: transparent;
    border: none;
    cursor: pointer;
    border-bottom: 1px solid var(--border);
    transition: background 0.2s;
  }
  .search-item:hover {
    background: rgba(59, 130, 246, 0.1);
  }
  .item-avatar {
    flex-shrink: 0;
    width: 36px;
    height: 36px;
    border-radius: 50%;
    background: var(--accent);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: bold;
    font-size: 12px;
    color: white;
  }
  .item-avatar img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .item-meta {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    min-width: 0;
  }
  .item-name {
    color: white;
    font-weight: 500;
    font-size: 14px;
  }
  .item-sub {
    color: var(--text-dim);
    font-size: 12px;
  }
  .search-empty {
    padding: 20px;
    text-align: center;
    color: var(--text-dim);
  }

  .user-trigger {
    display: flex;
    align-items: center;
    gap: 10px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid var(--border);
    padding: 6px 14px 6px 6px;
    border-radius: 99px;
    color: white;
    cursor: pointer;
    transition: all 0.2s;
  }
  .user-trigger:hover {
    background: rgba(255, 255, 255, 0.1);
  }
  .user-avatar-small {
    width: 32px;
    height: 32px;
    border-radius: 50%;
    overflow: hidden;
    background: var(--accent);
  }
  .user-avatar-small img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .user-dropdown-container {
    position: relative;
  }
  .dropdown-menu {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    width: 200px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 6px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
  }
  /* Invisible bridge covering the gap between the trigger and the menu, so
     moving the mouse across it does not drop the hover and close the menu. */
  .dropdown-menu::before {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: -10px;
    height: 10px;
  }
  .logout-form {
    display: contents;
  }

  .menu-item {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 8px;
    color: var(--text-main);
    text-decoration: none;
    border: none;
    background: transparent;
    font-size: 14px;
    cursor: pointer;
    transition: background 0.2s;
  }
  .menu-item:hover {
    background: rgba(255, 255, 255, 0.05);
  }
  .menu-item.logout {
    color: var(--danger-soft);
  }
  .menu-divider {
    height: 1px;
    background: var(--border);
    margin: 6px 0;
  }

  .sidebar-hero {
    padding: 60px 40px 40px;
    text-align: center;
  }
  .hero-avatar {
    position: relative;
    width: 140px;
    height: 140px;
    margin: 0 auto 24px;
  }
  .avatar-ring {
    position: absolute;
    inset: -8px;
    border: 2px solid var(--accent);
    border-radius: 50%;
    opacity: 0.3;
  }
  .hero-avatar img,
  .avatar-initials {
    width: 100%;
    height: 100%;
    border-radius: 50%;
    object-fit: cover;
    background: var(--accent);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 40px;
    font-weight: 700;
    color: white;
  }
  .sidebar-hero h2 {
    margin: 0 0 4px;
    font-size: 24px;
    color: white;
  }
  /* The promo is plain muted text, not a filled pill. */
  .hero-promo {
    color: var(--text-dim);
    font-size: 14px;
  }
  .hero-actions {
    display: flex;
    gap: 8px;
    justify-content: center;
    margin-top: 16px;
  }
  /* Actions are round translucent 40 px icon buttons (the old white "Centrer la vue" button was
     the most glaring thing on screen). */
  .round-action {
    width: 40px;
    height: 40px;
    flex-shrink: 0;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(255, 255, 255, 0.08);
    border: none;
    color: var(--text-main);
    cursor: pointer;
  }
  .round-action:hover {
    background: rgba(255, 255, 255, 0.14);
  }
  .round-action:focus-visible {
    outline: 2px solid #87cefa;
    outline-offset: 2px;
  }
  .sidebar-info {
    padding: 0 32px 40px;
  }
  .info-block {
    margin-bottom: 32px;
  }
  .info-block h3 {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 1px;
    color: var(--text-dim);
    margin-bottom: 12px;
  }
  .links-empty {
    color: var(--text-dim);
    font-size: 14px;
  }
  .link-list {
    list-style: none;
    margin-bottom: 16px;
  }
  .link-item {
    width: 100%;
    min-height: 48px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: flex-start;
    gap: 2px;
    padding: 6px 12px;
    background: rgba(255, 255, 255, 0.03);
    border: none;
    border-radius: 8px;
    margin-bottom: 6px;
    text-align: left;
    color: white;
    cursor: pointer;
  }
  .link-item:hover {
    background: rgba(255, 255, 255, 0.07);
  }
  .link-name {
    font-weight: 600;
    font-size: 14px;
  }
  .link-sub {
    font-size: 12px;
    color: var(--text-dim);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .asso-card {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    background: rgba(255, 255, 255, 0.03);
    border-left: 3px solid var(--accent);
    border-radius: 4px;
    margin-bottom: 8px;
  }
  .asso-logo {
    width: 32px;
    height: 32px;
    border-radius: 50%;
    object-fit: cover;
    background: rgba(255, 255, 255, 0.1);
    flex-shrink: 0;
  }
  .asso-meta {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .asso-n {
    display: block;
    font-weight: 600;
    font-size: 14px;
    color: white;
  }
  .asso-r {
    font-size: 12px;
    color: var(--text-dim);
  }

  .map-hint {
    position: fixed;
    left: 50%;
    /* Above the sheet: on landing the member's own sheet is open at peek. */
    bottom: calc(24px + var(--sheet-covered, 0px) + env(safe-area-inset-bottom, 0px));
    transform: translateX(-50%);
    z-index: 800;
    max-width: calc(100vw - 160px);
    padding: 10px 16px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    color: var(--text-main);
    font-size: 14px;
    text-align: center;
    pointer-events: none;
  }

  /* The focus chip: a translucent pill centred at the top, as wide as its content - no border,
     no shadow. Under the bar on desktop, at the very top on a phone (no bar there). */
  .focus-chip {
    position: fixed;
    top: calc(var(--nav-height) + 12px);
    left: 50%;
    transform: translateX(-50%);
    z-index: 100;
    height: 40px;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 0 2px 0 14px;
    background: rgba(15, 23, 42, 0.72);
    border-radius: 999px;
    color: var(--text-main);
    font-size: 13px;
    white-space: nowrap;
  }
  .chip-depth {
    margin: 0 6px;
    font-weight: 600;
  }
  .focus-chip button {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    border: none;
    color: var(--text-main);
    cursor: pointer;
  }
  .focus-chip button:hover {
    background: rgba(255, 255, 255, 0.08);
  }
  .focus-chip button:disabled {
    color: var(--text-dim);
    opacity: 0.5;
    cursor: default;
  }

  .privacy-link {
    position: fixed;
    left: 1rem;
    bottom: 0.75rem;
    z-index: 20;
    font-size: 0.8rem;
    color: var(--text-dim);
    text-decoration: none;
  }

  .privacy-link:hover {
    color: #87cefa;
  }

  .loader-overlay {
    position: fixed;
    inset: 0;
    background: var(--bg-dark);
    z-index: 2000;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .loader-content {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    color: var(--text-dim);
  }

  :global(.spin) {
    animation: spin 1s linear infinite;
  }

  @keyframes spin {
    from {
      transform: rotate(0deg);
    }
    to {
      transform: rotate(360deg);
    }
  }

  .login-trigger {
    background: var(--accent);
    color: white;
    border: none;
    padding: 10px 20px;
    border-radius: 99px;
    font-weight: 600;
    cursor: pointer;
  }

  /* Login landing shown to visitors who are not signed in (the graph is
     reserved to authenticated ICM users). */
  .login-landing {
    position: fixed;
    inset: 0;
    z-index: 1500;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .login-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 12px;
    max-width: 420px;
    width: 100%;
    padding: 48px 40px;
    background: var(--glass-bg);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border: 1px solid var(--border);
    border-radius: 20px;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.5);
  }
  .login-logo {
    width: 72px;
    height: 72px;
    margin-bottom: 8px;
  }
  .login-logo img {
    width: 100%;
    height: 100%;
    border-radius: 22%;
  }
  .login-title {
    margin: 0;
    font-family: 'Orbitron', sans-serif;
    font-weight: 800;
    font-size: 34px;
    letter-spacing: 4px;
    color: var(--text-main);
  }
  .login-tagline {
    margin: 0;
    color: var(--text-main);
    font-size: 16px;
    font-weight: 600;
  }
  .login-sub {
    margin: 0;
    color: var(--text-dim);
    font-size: 14px;
  }
  .login-cta {
    margin-top: 12px;
    width: 100%;
    padding: 14px 20px;
    background: var(--accent);
    color: white;
    border: none;
    border-radius: 12px;
    font-weight: 700;
    font-size: 15px;
    cursor: pointer;
    transition: background 0.2s;
  }
  .login-cta:hover {
    background: var(--accent-strong);
  }
  .login-note {
    margin: 4px 0 0;
    color: var(--text-dim);
    font-size: 12px;
  }

  @media (max-width: 768px) {
    .brand-text,
    .user-label {
      display: none;
    }
    /* The PEEK (SHEET_PEEK_PX) is ONE row - 40 px avatar, name over promo, round actions - then the
       first links heading and the first parent line, all without scrolling. */
    .sidebar-hero {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 4px 16px 12px;
      text-align: left;
    }
    .hero-avatar {
      width: 40px;
      height: 40px;
      margin: 0;
      flex-shrink: 0;
    }
    .avatar-ring {
      display: none;
    }
    .avatar-initials {
      font-size: 15px;
    }
    .hero-text {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
    }
    .sidebar-hero h2 {
      margin: 0;
      font-size: 16px;
      line-height: 20px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .hero-promo {
      font-size: 13px;
      line-height: 16px;
    }
    .hero-actions {
      margin: 0;
    }
    .sidebar-info {
      padding: 0 16px 32px;
    }
    .info-block {
      margin-bottom: 20px;
    }
    .info-block h3 {
      margin-bottom: 8px;
    }
    .focus-chip {
      top: calc(8px + env(safe-area-inset-top, 0px));
    }
    /* No top bar on the map on a phone (Sky Map): the bar is transparent and lets taps through;
       only the account disc stays, top-right. The search lives in the control column. */
    .nav-glass.phone {
      height: auto;
      top: calc(8px + env(safe-area-inset-top, 0px));
      left: auto;
      right: 12px;
      background: none;
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
      border: none;
    }
    .nav-glass.phone .nav-content {
      padding: 0;
    }
    .nav-glass.phone .brand,
    .nav-glass.phone .search-container {
      display: none;
    }
    .nav-glass.phone .user-trigger {
      width: 40px;
      height: 40px;
      padding: 0;
      justify-content: center;
      background: rgba(15, 23, 42, 0.72);
      border: none;
    }
    .nav-glass.phone :global(.chevron) {
      display: none;
    }
    .nav-glass.hidden {
      display: none;
    }
    /* Searching on a phone: the bar comes back as an opaque search row, results full-screen. */
    .nav-glass.phone.searching {
      top: 0;
      left: 0;
      right: 0;
      height: var(--nav-height);
      background: var(--surface);
    }
    .nav-glass.phone.searching .nav-content {
      padding: 0 12px;
    }
    .nav-glass.phone.searching .search-container {
      display: flex;
      align-items: center;
      gap: 4px;
      max-width: none;
    }
    .nav-glass.phone.searching .actions {
      display: none;
    }
    .search-container .search-box {
      flex: 1;
    }
    .search-back {
      width: 40px;
      height: 40px;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      border: none;
      color: var(--text-main);
      cursor: pointer;
    }
    /* Full-screen results on a phone, as Maps and Photos: the list below the bar, edge to edge,
       over everything else on the map. The container stops being the positioning context, so
       the list is placed against the (fixed) bar. */
    .search-container {
      position: static;
    }
    .search-dropdown {
      top: 100%;
      height: calc(100dvh - var(--nav-height));
      border: none;
      border-top: 1px solid var(--border);
      border-radius: 0;
      overflow-y: auto;
    }
  }
</style>
