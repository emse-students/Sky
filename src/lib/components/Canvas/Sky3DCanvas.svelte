<script lang="ts">
  /**
   * The star map, in both of its views (owner, 2026-12-09: the flat view of the 3D sky became the
   * map itself). Flat, it is the sky seen from straight above with no depth: the map students know,
   * drawn by the 3D renderer. The map's 2D/3D button lifts it into space (x, y from the layout, depth
   * from the promotion, see `sky3d.ts`) and flattens it back. Everything around it is the map's:
   * the search, the person sheet, the focus chip, the buttons and the selection are the same
   * stores, and the camera moves they ask for (`mapActions`) reach this view through the driver it
   * registers.
   *
   * - The switch is ONE motion, in this one component: the sky lifts while the camera tilts, and
   *   flattens while it comes back over the selected star's neighbourhood (or what it looked at).
   * - Flat, the gestures are a map's: drag (or right drag) pans, the wheel and a pinch zoom, the
   *   arrows pan; nothing turns.
   * - A click on a star selects it and the camera flies to its neighbourhood, which stays bright
   *   while the rest dims (owner, 2026-12-09: better than the old map, which hid the rest); a click
   *   on empty sky deselects, a tap toggles the controls. Colours are the map legend's.
   * - Names: the selected star, its neighbourhood and, once zoomed in enough, the stars nearest the
   *   camera (the centre of the screen, flat), placed so no two overlap; the hovered star's on top.
   * - In 3D, controls follow SolidWorks (owner, 2026-12-08): middle drag turns, Ctrl + middle pans,
   *   Shift + middle zooms, the wheel zooms to the cursor, a middle click on a star makes it the
   *   centre of rotation, a middle double click or F shows the whole sky; arrows turn by 15 degrees
   *   (Shift: 90), Ctrl + arrows pan, Z / Shift + Z zoom out / in. A left drag turns too and a
   *   right drag pans (a touchpad has no middle button). Touch: one finger turns, two zoom and pan.
   * - Rendering is on demand: frames only while something moves.
   *
   * three.js is imported here only. The view's flat equivalent is mirrored into `cameraStore`, which
   * the starfield's parallax reads and the next mount starts from.
   */
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import type { Person } from '#lib/types/graph.js';
  import {
    findNeighborsWithinHops,
    focusDepth,
    graphStore,
    selectedPersonId,
    selectStar,
  } from '#lib/stores/graphStore.js';
  import { cameraStore } from '#lib/stores/cameraStore.js';
  import { chromeHidden } from '#lib/stores/mapChrome.js';
  import {
    autoRotate,
    mapView,
    sky3dDriver,
    starView,
    wholeSkyView,
    type Sky3DDriver,
  } from '#lib/stores/mapActions.js';
  import {
    FOV_DEGREES,
    easeInOut,
    indicesOf,
    placeLabels as keepReadable,
    starPositions3D,
    topDownCamera,
    viewFromTopDown,
    ViewSwitch,
    type LabelCandidate,
    type SkyMotion,
    type LabelKind,
    type Vec3,
  } from '#lib/utils/sky3d.js';
  import { computePromoBounds, promoColor } from '#lib/utils/promoColor.js';
  import { getPersonName } from '#lib/utils/format.js';
  import type { View } from '#lib/utils/camera.js';
  import { m } from '#lib/paraglide/messages.js';

  type Three = typeof import('three');

  let host: HTMLDivElement;
  let canvas: HTMLCanvasElement;
  let unsupported = $state(false);
  let labels = $state<LabelCandidate[]>([]);

  /** Tilt of the camera from straight-down once the sky has lifted (radians). */
  const LIFTED_POLAR = (55 * Math.PI) / 180;
  /** "Straight down": the camera's up is the time axis, so exactly 0 would be degenerate. */
  const TOP_POLAR = 0.0005;
  /** The camera looks north from the south, so the 2D map's top stays at the screen's top. */
  const SOUTH = -Math.PI / 2;
  /** At most this many names of the selection's neighbourhood, and of the nearest stars. */
  const MAX_FAMILY_LABELS = 40;
  const MAX_NEAR_LABELS = 15;
  /**
   * On-screen length, in px, a link (180 units) must reach before the stars nearest the centre are
   * named: zoomed out, a dozen names over a whole sky would only cover it.
   */
  const NEAR_LABELS_FROM_LINK_PX = 36;
  /**
   * Size of a star's glow, in world units, so stars grow as one zooms in, as in space; flat, never
   * below a few screen pixels, or a zoomed-out sky is dust. A floor, not a constant: at the whole
   * sky's zoom stars are a few pixels apart, and a constant 24 px glow merged them into one haze
   * (measured 2026-12-09).
   */
  const STAR_WORLD = 160;
  const STAR_MIN_PX = 8;
  const HALO_WORLD = 260;
  const HALO_MIN_PX = 20;
  /** How dim a star or link outside the selection's neighbourhood is, against its own colour. */
  const DIM = 0.16;
  /** Colours of the 2D legend (`MapControls`): selected star, official link, adoption. */
  const SELECTED = 0xfbbf24;
  const OFFICIAL_RGB: [number, number, number] = [100 / 255, 150 / 255, 1];
  const ADOPTION_RGB: [number, number, number] = [150 / 255, 100 / 255, 1];

  /** A soft round glow, drawn once on a small canvas: no image file, nothing for the CSP to allow. */
  function glowTexture(THREE: Three): import('three').CanvasTexture {
    const size = 64;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const g = c.getContext('2d')!;
    const r = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    r.addColorStop(0, 'rgba(255,255,255,1)');
    r.addColorStop(0.3, 'rgba(255,255,255,0.7)');
    r.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = r;
    g.fillRect(0, 0, size, size);
    return new THREE.CanvasTexture(c);
  }

  /** True when a key press belongs to a text field rather than to the sky. */
  function typing(e: KeyboardEvent): boolean {
    const t = e.target as HTMLElement | null;
    return !!t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));
  }

  onMount(() => {
    let disposed = false;
    let cleanup = (): void => {};

    void (async () => {
      const THREE = await import('three');
      const { OrbitControls } = await import('three/examples/jsm/controls/OrbitControls.js');
      if (disposed) return;

      let renderer: import('three').WebGLRenderer;
      try {
        // Transparent: the map's animated starfield stays behind, in both views.
        renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
      } catch (e) {
        console.warn('[Sky3D] WebGL unavailable:', e);
        unsupported = true;
        return;
      }
      // Released even if the setup below throws; replaced by the full cleanup once it completes.
      cleanup = () => {
        renderer.dispose();
        renderer.forceContextLoss();
      };
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(host.clientWidth, host.clientHeight, false);
      renderer.setClearColor(0x000000, 0);
      const scene = new THREE.Scene();

      // ---- The stars ---------------------------------------------------------------------
      const graph = get(graphStore);
      const stars = starPositions3D(graph.people, graph.positions);
      const n = stars.length;
      const index = new Map(stars.map((s, i) => [s.id, i]));
      const byId = new Map<string, Person>(graph.people.map((p) => [p.id, p]));
      const names = stars.map((s) => {
        const p = byId.get(s.id);
        return p ? getPersonName(p) : '';
      });
      const bounds = computePromoBounds(stars.map((s) => byId.get(s.id)?.level ?? null));
      const base = new Float32Array(n * 3);
      const tint = new THREE.Color();
      stars.forEach((s, i) => {
        tint.setStyle(promoColor(byId.get(s.id)?.level ?? null, bounds));
        base.set([tint.r, tint.g, tint.b], i * 3);
      });
      console.debug(`[Sky3D] ${n} stars, ${graph.relations.length} links`);

      const starXYZ = new Float32Array(n * 3);
      const starRGB = new Float32Array(base);
      const starGeometry = new THREE.BufferGeometry();
      starGeometry.setAttribute('position', new THREE.BufferAttribute(starXYZ, 3));
      starGeometry.setAttribute('color', new THREE.BufferAttribute(starRGB, 3));
      const texture = glowTexture(THREE);
      const starMaterial = new THREE.PointsMaterial({
        size: STAR_WORLD,
        map: texture,
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const starPoints = new THREE.Points(starGeometry, starMaterial);
      scene.add(starPoints);

      // The selected star's halo, in the legend's gold.
      const haloXYZ = new Float32Array(3);
      const haloGeometry = new THREE.BufferGeometry();
      haloGeometry.setAttribute('position', new THREE.BufferAttribute(haloXYZ, 3));
      const haloMaterial = new THREE.PointsMaterial({
        size: HALO_WORLD,
        map: texture,
        color: SELECTED,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const halo = new THREE.Points(haloGeometry, haloMaterial);
      halo.visible = false;
      scene.add(halo);

      // ---- The links: official solid, adoption dashed, as in the 2D legend --------------------
      const official: [number, number][] = [];
      const adoption: [number, number][] = [];
      for (const r of graph.relations) {
        const a = index.get(r.id1);
        const b = index.get(r.id2);
        if (a !== undefined && b !== undefined) {
          (r.type === 'adoption' ? adoption : official).push([a, b]);
        }
      }
      const makeLinks = (
        pairs: [number, number][],
        rgb: [number, number, number],
        dashed: boolean
      ) => {
        const xyz = new Float32Array(pairs.length * 6);
        const colours = new Float32Array(pairs.length * 6);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(xyz, 3));
        geometry.setAttribute('color', new THREE.BufferAttribute(colours, 3));
        const common = {
          vertexColors: true,
          transparent: true,
          opacity: 0.55,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
        };
        const material = dashed
          ? new THREE.LineDashedMaterial({ ...common, dashSize: 60, gapSize: 40 })
          : new THREE.LineBasicMaterial(common);
        const lines = new THREE.LineSegments(geometry, material);
        scene.add(lines);
        return { pairs, rgb, xyz, colours, geometry, material, lines, dashed };
      };
      const linkSets = [
        makeLinks(official, OFFICIAL_RGB, false),
        makeLinks(adoption, ADOPTION_RGB, true),
      ];

      // Bounds of the sky, for the whole-sky view.
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const s of stars) {
        minX = Math.min(minX, s.x);
        maxX = Math.max(maxX, s.x);
        minY = Math.min(minY, s.y);
        maxY = Math.max(maxY, s.y);
      }

      // ---- Highlight of the selection's neighbourhood -----------------------------------------
      let selectedIndex: number | null = null;
      let family: ReadonlySet<number> = indicesOf([], new Map());
      const placeHalo = (): void => {
        if (selectedIndex === null) {
          halo.visible = false;
          return;
        }
        haloXYZ.set(starXYZ.subarray(selectedIndex * 3, selectedIndex * 3 + 3));
        haloGeometry.attributes.position.needsUpdate = true;
        haloGeometry.computeBoundingSphere();
        halo.visible = true;
      };
      const highlight = (): void => {
        const id = get(selectedPersonId);
        selectedIndex = id !== null ? (index.get(id) ?? null) : null;
        family =
          id !== null && selectedIndex !== null
            ? indicesOf(findNeighborsWithinHops(id, graph.relations, get(focusDepth)), index)
            : indicesOf([], index);
        const all = selectedIndex === null;
        for (let i = 0; i < n; i++) {
          const k = all || family.has(i) ? 1 : DIM;
          starRGB[i * 3] = base[i * 3] * k;
          starRGB[i * 3 + 1] = base[i * 3 + 1] * k;
          starRGB[i * 3 + 2] = base[i * 3 + 2] * k;
        }
        starGeometry.attributes.color.needsUpdate = true;
        for (const set of linkSets) {
          const [r, g, bl] = set.rgb;
          set.pairs.forEach(([a, b], j) => {
            const k = all || (family.has(a) && family.has(b)) ? 1 : DIM;
            set.colours.set([r * k, g * k, bl * k, r * k, g * k, bl * k], j * 6);
          });
          set.geometry.attributes.color.needsUpdate = true;
        }
        placeHalo();
      };

      // ---- Lift: 0 is the flat 2D map, 1 the full depth ---------------------------------------
      // The sky lifts AROUND the depth of the star the 2D map was focused on, which stays where it
      // is: lifting around the middle promotion sent a recent star straight past the camera.
      let lift = 0;
      let reference = 0;
      const depthOf = (i: number, at: number): number => (stars[i].z - reference) * at;
      const applyLift = (): void => {
        stars.forEach((s, i) => starXYZ.set([s.x, s.y, depthOf(i, lift)], i * 3));
        starGeometry.attributes.position.needsUpdate = true;
        starGeometry.computeBoundingSphere();
        for (const set of linkSets) {
          set.pairs.forEach(([a, b], k) => {
            set.xyz.set(starXYZ.subarray(a * 3, a * 3 + 3), k * 6);
            set.xyz.set(starXYZ.subarray(b * 3, b * 3 + 3), k * 6 + 3);
          });
          set.geometry.attributes.position.needsUpdate = true;
          set.geometry.computeBoundingSphere();
          if (set.dashed) set.lines.computeLineDistances();
        }
        placeHalo();
      };
      const starAt = (i: number): Vec3 => ({
        x: starXYZ[i * 3],
        y: starXYZ[i * 3 + 1],
        z: starXYZ[i * 3 + 2],
      });

      // ---- Camera: spherical around the target, the time axis (z) as up -----------------------
      const tanHalf = Math.tan((FOV_DEGREES * Math.PI) / 360);
      const vp = () => ({ width: host.clientWidth, height: host.clientHeight });
      const camera = new THREE.PerspectiveCamera(
        FOV_DEGREES,
        host.clientWidth / host.clientHeight,
        5,
        1e7
      );
      camera.up.set(0, 0, 1);
      const controls = new OrbitControls(camera, canvas);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.zoomToCursor = true;
      controls.minDistance = 150;
      controls.screenSpacePanning = true;
      controls.autoRotateSpeed = 0.6;
      // Zooming out stops a little past the whole sky: farther, there is only empty space to see.
      controls.maxDistance =
        3 * Math.max(400, (Math.hypot(maxX - minX, maxY - minY) * 0.625) / tanHalf);
      /** Flat: a map's gestures, nothing turns. Lifted: the SolidWorks mapping (see the header). */
      let flat = true;
      const applyControls = (): void => {
        controls.enableRotate = !flat;
        controls.mouseButtons = flat
          ? { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN }
          : { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.PAN };
        controls.touches = flat
          ? { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN }
          : { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
      };

      interface Pose {
        target: Vec3;
        distance: number;
        polar: number;
        azimuth: number;
      }
      const pose = (): Pose => {
        const t = controls.target;
        const dx = camera.position.x - t.x;
        const dy = camera.position.y - t.y;
        const dz = camera.position.z - t.z;
        const distance = Math.hypot(dx, dy, dz);
        return {
          target: { x: t.x, y: t.y, z: t.z },
          distance,
          polar: Math.acos(Math.max(-1, Math.min(1, dz / distance))),
          azimuth: Math.atan2(dy, dx),
        };
      };
      const setPose = (p: Pose): void => {
        controls.target.set(p.target.x, p.target.y, p.target.z);
        const s = Math.sin(p.polar);
        camera.position.set(
          p.target.x + p.distance * s * Math.cos(p.azimuth),
          p.target.y + p.distance * s * Math.sin(p.azimuth),
          p.target.z + p.distance * Math.cos(p.polar)
        );
        camera.lookAt(controls.target);
      };
      /** `to` plus a whole number of turns, so the camera takes the short way round. */
      const nearAngle = (from: number, to: number): number =>
        to + Math.round((from - to) / (2 * Math.PI)) * 2 * Math.PI;

      // ---- Frame loop, on demand ----------------------------------------------------------------
      let frame = 0;
      const request = (): void => {
        if (!frame && !disposed) frame = requestAnimationFrame(draw);
      };

      // ---- Tweens (camera pose and lift), driven by the frame loop -----------------------------
      interface Tween {
        from: Pose;
        to: Pose;
        liftFrom: number;
        liftTo: number;
        start: number;
        ms: number;
        /** Settles the tween's promise: true when it reached its end, false when cut short. */
        done: (arrived: boolean) => void;
      }
      let tween: Tween | null = null;
      /** The star the camera is flying to frame, so a second ask for it does not restart the flight. */
      let framing: number | null = null;
      /** The switch between the views (`ViewSwitch`): while a motion runs, nothing else moves. */
      const views = new ViewSwitch('2d');
      const fly = (to: Partial<Pose>, ms: number, liftTo = lift): Promise<boolean> =>
        new Promise((resolve) => {
          tween?.done(false);
          framing = null;
          const from = pose();
          const full: Pose = { ...from, ...to };
          full.azimuth = nearAngle(from.azimuth, full.azimuth);
          tween = {
            from,
            to: full,
            liftFrom: lift,
            liftTo,
            start: performance.now(),
            ms,
            done: resolve,
          };
          request();
        });
      const stepTween = (now: number): void => {
        if (!tween) return;
        const t = tween.ms > 0 ? Math.min(1, (now - tween.start) / tween.ms) : 1;
        const e = easeInOut(t);
        const mix = (a: number, b: number) => a + (b - a) * e;
        const { from, to } = tween;
        setPose({
          target: {
            x: mix(from.target.x, to.target.x),
            y: mix(from.target.y, to.target.y),
            z: mix(from.target.z, to.target.z),
          },
          distance: mix(from.distance, to.distance),
          polar: mix(from.polar, to.polar),
          azimuth: mix(from.azimuth, to.azimuth),
        });
        const nextLift = tween.liftFrom + (tween.liftTo - tween.liftFrom) * e;
        if (nextLift !== lift) {
          lift = nextLift;
          applyLift();
        }
        if (t >= 1) {
          const done = tween.done;
          tween = null;
          framing = null;
          done(true);
        }
      };

      /** Distance at which a sphere of `radius` fills the view's height with a margin. */
      const distanceToShow = (radius: number): number => Math.max(400, (radius * 1.25) / tanHalf);

      /** The pose showing exactly the flat map's `view` from straight above. */
      const flatPose = (view: View): Pose => {
        const top = topDownCamera(view, vp());
        return { target: top.target, distance: top.eye.z, polar: TOP_POLAR, azimuth: SOUTH };
      };
      /** What the camera shows, as the flat map's view: the point it looks at, at its distance. */
      const currentView = (): View => {
        const p = pose();
        return viewFromTopDown({ ...p.target, z: 0 }, p.distance, vp());
      };

      const wholeSkyPose = (): Partial<Pose> => {
        const radius = Math.max(1, Math.hypot(maxX - minX, maxY - minY) / 2);
        return {
          target: { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: 0 },
          distance: distanceToShow(radius),
          polar: LIFTED_POLAR,
          azimuth: SOUTH,
        };
      };

      /** Radius of the selection's neighbourhood around star `i`, at the given lift. */
      const familyRadius = (i: number, at: number): number => {
        let radius = 300;
        for (const j of family) {
          radius = Math.max(
            radius,
            Math.hypot(
              stars[j].x - stars[i].x,
              stars[j].y - stars[i].y,
              depthOf(j, at) - depthOf(i, at)
            )
          );
        }
        return radius;
      };

      /**
       * Frame star `i`'s neighbourhood. Flat, the camera goes over `view` (the map's own framing,
       * which leaves room for the sheet and the top bar); lifted, it flies to the neighbourhood in
       * space. `instant` puts it there on this frame (the landing on one's own star).
       */
      const frameIndex = (i: number, view: View | null = null, instant = false): void => {
        if (views.busy || framing === i) return;
        if (flat) {
          if (!view) return;
          if (instant) {
            tween?.done(false);
            tween = null;
            setPose(flatPose(view));
            request();
            return;
          }
          void fly(flatPose(view), 900, 0);
          framing = i;
          return;
        }
        const centre = starAt(i);
        const radius = familyRadius(i, lift);
        const now = pose();
        void fly(
          {
            target: centre,
            distance: distanceToShow(radius),
            // A view from straight above shows no depth: tilt it on arrival.
            polar: now.polar < 0.35 ? LIFTED_POLAR : now.polar,
          },
          900
        );
        framing = i;
      };

      // ---- Labels -------------------------------------------------------------------------------
      let hovered: number | null = null;
      const projected = new THREE.Vector3();
      const toScreen = (p: Vec3): { x: number; y: number } | null => {
        projected.set(p.x, p.y, p.z).project(camera);
        if (projected.z > 1 || projected.z < -1) return null;
        const { width, height } = vp();
        const x = ((projected.x + 1) / 2) * width;
        const y = ((1 - projected.y) / 2) * height;
        if (x < -50 || x > width + 50 || y < -20 || y > height + 20) return null;
        return { x, y };
      };

      /** Names to show this frame (see `placeLabels` in sky3d.ts). */
      const placeLabels = (): void => {
        const wanted: { i: number; kind: LabelKind }[] = [];
        if (selectedIndex !== null) wanted.push({ i: selectedIndex, kind: 'selected' });
        if (hovered !== null) wanted.push({ i: hovered, kind: 'hover' });
        const eye = camera.position;
        const dist = (i: number) =>
          Math.hypot(
            starXYZ[i * 3] - eye.x,
            starXYZ[i * 3 + 1] - eye.y,
            starXYZ[i * 3 + 2] - eye.z
          );
        if (selectedIndex !== null) {
          [...family]
            .filter((i) => i !== selectedIndex)
            .sort((a, b) => dist(a) - dist(b))
            .slice(0, MAX_FAMILY_LABELS)
            .forEach((i) => wanted.push({ i, kind: 'family' }));
        }
        // The nearest stars in view (among the bright ones when something is selected), once a link
        // is long enough on screen for names to fit.
        const reach = pose().distance * 1.1;
        const pxPerUnit = vp().height / (2 * pose().distance * tanHalf);
        const zoomedIn = pxPerUnit * 180 >= NEAR_LABELS_FROM_LINK_PX;
        const near: { i: number; d: number }[] = [];
        for (let i = 0; zoomedIn && i < n; i++) {
          if (selectedIndex !== null && !family.has(i)) continue;
          const d = dist(i);
          if (d < reach) near.push({ i, d });
        }
        near
          .sort((a, b) => a.d - b.d)
          .slice(0, MAX_NEAR_LABELS * 3)
          .forEach(({ i }) => wanted.push({ i, kind: 'near' }));

        const candidates: LabelCandidate[] = [];
        for (const { i, kind } of wanted) {
          const at = toScreen(starAt(i));
          if (at) candidates.push({ key: i, text: names[i], x: at.x, y: at.y, kind });
        }
        labels = keepReadable(candidates, MAX_NEAR_LABELS);
      };

      function draw(now: number): void {
        frame = 0;
        stepTween(now);
        const damping = tween ? false : controls.update();
        // A point's screen size is size * (height / 2) / depth (three.js's PointsMaterial), so at
        // the depth looked at one pixel is 2 * distance / height units. The floor fades as the sky lifts.
        const unitsPerPx = (2 * pose().distance) / vp().height;
        const floor = (world: number, px: number) => Math.max(world, px * unitsPerPx * (1 - lift));
        starMaterial.size = floor(STAR_WORLD, STAR_MIN_PX);
        haloMaterial.size = floor(HALO_WORLD, HALO_MIN_PX);
        renderer.render(scene, camera);
        placeLabels();
        cameraStore.jumpTo(currentView());
        if (tween || damping || controls.autoRotate) request();
      }
      controls.addEventListener('change', request);
      // The first gesture stops the slow turn.
      controls.addEventListener('start', () => autoRotate.set(false));

      // ---- Picking ------------------------------------------------------------------------------
      const raycaster = new THREE.Raycaster();
      const pointer = new THREE.Vector2();
      const pick = (clientX: number, clientY: number): number | null => {
        const rect = canvas.getBoundingClientRect();
        pointer.set(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1
        );
        raycaster.setFromCamera(pointer, camera);
        // The pick tolerance grows with distance so a far star stays clickable.
        raycaster.params.Points = { threshold: pose().distance * 0.015 };
        const hits = raycaster.intersectObject(starPoints);
        // When stars are dimmed, prefer one of the bright neighbourhood.
        const bright = hits.find(
          (h) => h.index !== undefined && (selectedIndex === null || family.has(h.index))
        );
        return (bright ?? hits[0])?.index ?? null;
      };

      // ---- Mouse and touch: the SolidWorks mapping on top of OrbitControls ----------------------
      let down: { x: number; y: number; button: number; type: string } | null = null;
      /** Pointers on the canvas now; a gesture that ever had two is a pinch, never a tap. */
      let pointers = 0;
      let multi = false;
      let lastMiddleClick = 0;
      const onDownCapture = (e: PointerEvent): void => {
        // Runs before OrbitControls reads the button: the modifier picks what a middle drag does.
        if (e.button === 1 && !flat) {
          controls.mouseButtons.MIDDLE = e.ctrlKey
            ? THREE.MOUSE.PAN
            : e.shiftKey
              ? THREE.MOUSE.DOLLY
              : THREE.MOUSE.ROTATE;
        }
        // A primary pointer starts a new gesture: a count left over by an up the canvas never saw
        // (released outside it) cannot turn every later tap into a pinch.
        pointers = e.isPrimary ? 1 : pointers + 1;
        multi = pointers > 1;
        down = multi ? null : { x: e.clientX, y: e.clientY, button: e.button, type: e.pointerType };
      };
      const onUp = (e: PointerEvent): void => {
        const start = down;
        down = null;
        pointers = Math.max(0, pointers - 1);
        if (multi) {
          if (pointers === 0) multi = false;
          return;
        }
        if (views.busy || !start || Math.hypot(e.clientX - start.x, e.clientY - start.y) > 5)
          return;
        const hit = pick(e.clientX, e.clientY);
        if (start.button === 1) {
          const now = performance.now();
          if (now - lastMiddleClick < 350) {
            lastMiddleClick = 0;
            showWholeSky();
            return;
          }
          lastMiddleClick = now;
          // SolidWorks: a middle click on an entity makes it the centre of rotation.
          if (hit !== null && !flat) void fly({ target: starAt(hit) }, 400);
          return;
        }
        if (start.button !== 0) return;
        if (hit !== null) {
          selectStar(stars[hit].id);
        } else if (start.type === 'touch') {
          chromeHidden.update((hidden) => !hidden);
        } else {
          selectedPersonId.set(null);
        }
      };
      const onMove = (e: PointerEvent): void => {
        if (e.pointerType !== 'mouse' || e.buttons !== 0) return;
        const hit = pick(e.clientX, e.clientY);
        if (hit !== hovered) {
          hovered = hit;
          canvas.style.cursor = hit === null ? '' : 'pointer';
          request();
        }
      };
      // The middle button's own browser behaviour (autoscroll) would fight the drag.
      const onMouseDown = (e: MouseEvent): void => {
        if (e.button === 1) e.preventDefault();
      };
      const onContextMenu = (e: MouseEvent): void => e.preventDefault();
      const onCancel = (): void => {
        down = null;
        pointers = Math.max(0, pointers - 1);
        if (pointers === 0) multi = false;
      };
      canvas.addEventListener('pointerdown', onDownCapture, { capture: true });
      canvas.addEventListener('pointerup', onUp);
      canvas.addEventListener('pointercancel', onCancel);
      canvas.addEventListener('pointermove', onMove);
      canvas.addEventListener('mousedown', onMouseDown);
      canvas.addEventListener('contextmenu', onContextMenu);

      // ---- Keyboard: the SolidWorks view keys ---------------------------------------------------
      const onKey = (e: KeyboardEvent): void => {
        // Ctrl is only the pan modifier of the arrows: Ctrl + F and Ctrl + Z stay the browser's.
        // Keys pressed in the person sheet scroll it, they do not turn the sky.
        if (typing(e) || e.metaKey || e.altKey || views.busy) return;
        if (e.ctrlKey && !e.key.startsWith('Arrow')) return;
        if ((e.target as Element | null)?.closest?.('[role="dialog"]')) return;
        const p = pose();
        const step = e.shiftKey ? Math.PI / 2 : Math.PI / 12;
        const panStep = p.distance * tanHalf * 0.4;
        const right = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0);
        const up = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 1);
        const moved = (v: import('three').Vector3, k: number): Vec3 => ({
          x: p.target.x + v.x * k,
          y: p.target.y + v.y * k,
          z: p.target.z + v.z * k,
        });
        let to: Partial<Pose>;
        // Flat, the arrows pan the map: there is nothing to turn.
        const pan = e.ctrlKey || flat;
        switch (e.key) {
          case 'ArrowLeft':
            to = pan ? { target: moved(right, -panStep) } : { azimuth: p.azimuth - step };
            break;
          case 'ArrowRight':
            to = pan ? { target: moved(right, panStep) } : { azimuth: p.azimuth + step };
            break;
          case 'ArrowUp':
            to = pan
              ? { target: moved(up, panStep) }
              : { polar: Math.max(TOP_POLAR, p.polar - step) };
            break;
          case 'ArrowDown':
            to = pan
              ? { target: moved(up, -panStep) }
              : { polar: Math.min(Math.PI - TOP_POLAR, p.polar + step) };
            break;
          case 'z':
          case 'Z':
            to = { distance: e.shiftKey ? p.distance / 1.25 : p.distance * 1.25 };
            break;
          case 'f':
          case 'F':
            e.preventDefault();
            showWholeSky();
            return;
          default:
            return;
        }
        e.preventDefault();
        autoRotate.set(false);
        void fly(to, 250);
      };
      window.addEventListener('keydown', onKey);

      const onResize = (): void => {
        camera.aspect = host.clientWidth / host.clientHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(host.clientWidth, host.clientHeight, false);
        request();
      };
      window.addEventListener('resize', onResize);

      // ---- The switch between the views, one motion each way ----------------------------------
      /** The whole sky: flat, the map's own fit (clear of the top bar); lifted, from an angle. */
      function showWholeSky(view: View | null = wholeSkyView()): void {
        if (views.busy) return;
        if (flat) {
          if (view) void fly(flatPose(view), 800, 0);
        } else {
          void fly(wholeSkyPose(), 800);
        }
      }
      /** Start the motion `ViewSwitch` asks for, if any. */
      const run = (motion: SkyMotion | null): void => {
        if (motion === 'rise') rise();
        else if (motion === 'settle') settle();
      };
      /** A motion reached its end: the new view's controls, then whatever was asked meanwhile. */
      const arrived = (reached: boolean): void => {
        // Cut short only at unmount: the component is going, there is nothing to hand over.
        if (!reached) return;
        const next = views.arrived();
        flat = views.view === '2d';
        applyControls();
        controls.enabled = true;
        run(next);
      };
      /** Lift the sky around the selected star's depth while the camera tilts. */
      function rise(): void {
        controls.enabled = false;
        reference = selectedIndex !== null ? stars[selectedIndex].z : 0;
        applyLift();
        // Lifted, a neighbourhood spreads in depth too: step back enough to keep it all in view.
        const now = pose().distance;
        const distance =
          selectedIndex !== null
            ? Math.max(now, distanceToShow(familyRadius(selectedIndex, 1)))
            : now;
        void fly({ polar: LIFTED_POLAR, distance }, 1100, 1).then(arrived);
      }
      /**
       * Flatten the sky back onto the map (owner, 2026-12-08): over the selected star's
       * neighbourhood, else over what the camera looked at.
       */
      function settle(): void {
        autoRotate.set(false);
        controls.enabled = false;
        const id = get(selectedPersonId);
        const view = (id !== null && starView(id)) || currentView();
        void fly(flatPose(view), 900, 0).then(arrived);
      }

      // ---- Start: the map's last view, flat; lifted at once when the 3D view is the one asked ---
      const cam = get(cameraStore);
      setPose(flatPose({ x: cam.x, y: cam.y, zoom: cam.zoom }));
      highlight();
      applyLift();
      applyControls();
      run(views.want(get(mapView)));
      request();

      // ---- What the map's stores ask of this view -----------------------------------------------
      let lastSelected = get(selectedPersonId);
      const unsubscribers = [
        selectedPersonId.subscribe((id) => {
          highlight();
          // The auto-zoom: a NEW selection is framed; deselecting does not move the camera.
          if (id !== null && id !== lastSelected) {
            const i = index.get(id);
            if (i !== undefined) frameIndex(i, starView(id));
          }
          lastSelected = id;
          request();
        }),
        focusDepth.subscribe(() => {
          highlight();
          request();
        }),
        autoRotate.subscribe((on) => {
          controls.autoRotate = on;
          request();
        }),
        // The 2D/3D button. The first call carries the value already asked for above: no motion.
        mapView.subscribe((v) => run(views.want(v))),
      ];

      const driver: Sky3DDriver = {
        frameStar(personId, view, instant) {
          const i = index.get(personId);
          if (i === undefined) return false;
          frameIndex(i, view, instant);
          return true;
        },
        showWholeSky,
        zoomBy(factor) {
          if (!views.busy)
            void fly(
              {
                distance: Math.min(
                  controls.maxDistance,
                  Math.max(controls.minDistance, pose().distance / factor)
                ),
              },
              300
            );
        },
      };
      sky3dDriver.set(driver);

      cleanup = () => {
        sky3dDriver.set(null);
        autoRotate.set(false);
        for (const u of unsubscribers) u();
        tween?.done(false);
        cancelAnimationFrame(frame);
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('resize', onResize);
        canvas.removeEventListener('pointerdown', onDownCapture, { capture: true });
        canvas.removeEventListener('pointerup', onUp);
        canvas.removeEventListener('pointercancel', onCancel);
        canvas.removeEventListener('pointermove', onMove);
        canvas.removeEventListener('mousedown', onMouseDown);
        canvas.removeEventListener('contextmenu', onContextMenu);
        controls.dispose();
        for (const d of [starGeometry, starMaterial, haloGeometry, haloMaterial, texture]) {
          d.dispose();
        }
        for (const set of linkSets) {
          set.geometry.dispose();
          set.material.dispose();
        }
        renderer.dispose();
        // dispose() keeps the WebGL context: each round trip would take one more, up to the cap.
        renderer.forceContextLoss();
      };
    })().catch((e: unknown) => {
      console.error('[Sky3D] the 3D view failed to start:', e);
      unsupported = true;
      cleanup();
    });

    return () => {
      disposed = true;
      cleanup();
    };
  });
</script>

<div class="sky3d" bind:this={host}>
  <canvas bind:this={canvas} aria-label={m.sky3d_canvas_label()}></canvas>
  {#each labels as l (l.key)}
    <span class="name {l.kind}" style:transform="translate({l.x}px, {l.y}px)">{l.text}</span>
  {/each}
  {#if unsupported}
    <p class="notice">{m.sky3d_unsupported()}</p>
  {/if}
</div>

<style>
  /* Above the animated starfield (z-index 0), which would otherwise take every pointer event. */
  .sky3d {
    position: fixed;
    inset: 0;
    z-index: 1;
    overflow: hidden;
    touch-action: none;
  }
  canvas {
    display: block;
    width: 100%;
    height: 100%;
  }
  /* Under the star, centred, like a map label. */
  .name {
    position: absolute;
    left: 0;
    top: 0;
    pointer-events: none;
    white-space: nowrap;
    font-size: 12px;
    line-height: 1;
    translate: -50% 10px;
    color: rgba(226, 232, 240, 0.85);
    text-shadow: 0 0 4px #05060f;
  }
  /* Clear of the gold halo, which would otherwise wash the name out. */
  .name.selected {
    translate: -50% 16px;
    color: #fbbf24;
    font-weight: 600;
    text-shadow:
      0 0 3px #05060f,
      0 0 6px #05060f;
  }
  .name.hover {
    color: #fff;
  }
  .name.near {
    color: rgba(226, 232, 240, 0.6);
  }
  .notice {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: #c8cbe0;
  }
</style>
