<script lang="ts">
  /**
   * The 3D sky prototype: every star of the map in space (x, y from the 2D layout, depth from the
   * promotion, see `sky3d.ts`), the godparent links between them, and a camera that orbits, zooms
   * and flies to a star on click. Three.js is imported here only, so the main map never loads it.
   *
   * Rendering is ON DEMAND, like the 2D map: a frame is drawn only while the camera moves (a drag,
   * the damping that follows it, or a flight to a star), so a still view keeps the device idle.
   */
  import { onMount } from 'svelte';
  import type { Person, Relation, Position } from '#lib/types/graph.js';
  import { starPositions3D } from '#lib/utils/sky3d.js';
  import { getPersonName } from '#lib/utils/format.js';
  import { m } from '#lib/paraglide/messages.js';

  interface Props {
    people: Person[];
    relations: Relation[];
    positions: Record<string, Position>;
  }

  let { people, relations, positions }: Props = $props();

  let host: HTMLDivElement;
  let canvas: HTMLCanvasElement;
  let unsupported = $state(false);
  let selected = $state<{ name: string; level: number | null } | null>(null);

  /** A soft round glow, drawn once on a small canvas: no image file, nothing for the CSP to allow. */
  function glowTexture(THREE: typeof import('three')): import('three').CanvasTexture {
    const size = 64;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const g = c.getContext('2d')!;
    const r = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    r.addColorStop(0, 'rgba(255,255,255,1)');
    r.addColorStop(0.25, 'rgba(255,240,200,0.85)');
    r.addColorStop(1, 'rgba(255,220,150,0)');
    g.fillStyle = r;
    g.fillRect(0, 0, size, size);
    return new THREE.CanvasTexture(c);
  }

  onMount(() => {
    let disposed = false;
    let cleanup = (): void => {};

    void (async () => {
      const THREE = await import('three');
      const { OrbitControls } = await import('three/examples/jsm/controls/OrbitControls.js');
      if (disposed) {
        return;
      }

      let renderer: import('three').WebGLRenderer;
      try {
        renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
      } catch (e) {
        console.warn('[Sky3D] WebGL unavailable:', e);
        unsupported = true;
        return;
      }
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(host.clientWidth, host.clientHeight, false);

      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x05060f);
      scene.fog = new THREE.FogExp2(0x05060f, 0.000035);

      const stars = starPositions3D(people, positions);
      const index = new Map(stars.map((s, i) => [s.id, i]));
      const byId = new Map(people.map((p) => [p.id, p]));
      console.debug(`[Sky3D] ${stars.length} stars, ${relations.length} links`);

      // Centre the scene on the stars' centroid so the orbit turns around the sky itself.
      const centre = new THREE.Vector3();
      for (const s of stars) {
        centre.add(new THREE.Vector3(s.x, s.y, s.z));
      }
      if (stars.length > 0) {
        centre.divideScalar(stars.length);
      }
      let radius = 1;
      for (const s of stars) {
        radius = Math.max(radius, centre.distanceTo(new THREE.Vector3(s.x, s.y, s.z)));
      }

      const starXYZ = new Float32Array(stars.length * 3);
      stars.forEach((s, i) => {
        starXYZ.set([s.x, s.y, s.z], i * 3);
      });
      const starGeometry = new THREE.BufferGeometry();
      starGeometry.setAttribute('position', new THREE.BufferAttribute(starXYZ, 3));
      const texture = glowTexture(THREE);
      const starMaterial = new THREE.PointsMaterial({
        size: 160,
        map: texture,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        sizeAttenuation: true,
      });
      const starPoints = new THREE.Points(starGeometry, starMaterial);
      scene.add(starPoints);

      // Links, one colour per kind: official godparents and adoptions.
      const linkXYZ: number[] = [];
      const linkRGB: number[] = [];
      const official = new THREE.Color(0x6f8fe8);
      const adoption = new THREE.Color(0xc07be0);
      for (const r of relations) {
        const a = index.get(r.id1);
        const b = index.get(r.id2);
        if (a === undefined || b === undefined) {
          continue;
        }
        const colour = r.type === 'adoption' ? adoption : official;
        linkXYZ.push(...starXYZ.subarray(a * 3, a * 3 + 3), ...starXYZ.subarray(b * 3, b * 3 + 3));
        linkRGB.push(colour.r, colour.g, colour.b, colour.r, colour.g, colour.b);
      }
      const linkGeometry = new THREE.BufferGeometry();
      linkGeometry.setAttribute('position', new THREE.Float32BufferAttribute(linkXYZ, 3));
      linkGeometry.setAttribute('color', new THREE.Float32BufferAttribute(linkRGB, 3));
      const linkMaterial = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.45,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      scene.add(new THREE.LineSegments(linkGeometry, linkMaterial));

      // A far shell of faint background stars (fixed seed: the same sky at every visit).
      let seed = 7;
      const rnd = (): number => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
      };
      const dustXYZ = new Float32Array(3000 * 3);
      for (let i = 0; i < 3000; i++) {
        const u = rnd() * 2 - 1;
        const t = rnd() * Math.PI * 2;
        const d = radius * (3 + rnd() * 3);
        const s = Math.sqrt(1 - u * u);
        dustXYZ.set(
          [centre.x + d * s * Math.cos(t), centre.y + d * s * Math.sin(t), centre.z + d * u],
          i * 3
        );
      }
      const dustGeometry = new THREE.BufferGeometry();
      dustGeometry.setAttribute('position', new THREE.BufferAttribute(dustXYZ, 3));
      const dustMaterial = new THREE.PointsMaterial({
        size: 1.5,
        sizeAttenuation: false,
        color: 0x8890b0,
        transparent: true,
        opacity: 0.7,
        fog: false,
      });
      scene.add(new THREE.Points(dustGeometry, dustMaterial));

      const camera = new THREE.PerspectiveCamera(
        60,
        host.clientWidth / host.clientHeight,
        10,
        radius * 20
      );
      camera.position.copy(centre).add(new THREE.Vector3(0, -radius * 0.5, radius * 1.1));
      const controls = new OrbitControls(camera, renderer.domElement);
      controls.target.copy(centre);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.zoomToCursor = true;
      controls.minDistance = 150;
      controls.maxDistance = radius * 6;
      controls.update();

      // On-demand loop: keep drawing while damping or a flight is still moving the camera.
      let frame = 0;
      let flight: {
        from: import('three').Vector3;
        to: import('three').Vector3;
        eyeFrom: import('three').Vector3;
        eyeTo: import('three').Vector3;
        t: number;
      } | null = null;
      const draw = (): void => {
        frame = 0;
        let moving = controls.update();
        if (flight) {
          flight.t = Math.min(1, flight.t + 1 / 60);
          const e = 1 - Math.pow(1 - flight.t, 3);
          controls.target.lerpVectors(flight.from, flight.to, e);
          camera.position.lerpVectors(flight.eyeFrom, flight.eyeTo, e);
          moving = true;
          if (flight.t >= 1) {
            flight = null;
          }
        }
        renderer.render(scene, camera);
        if (moving) {
          request();
        }
      };
      const request = (): void => {
        if (!frame && !disposed) {
          frame = requestAnimationFrame(draw);
        }
      };
      controls.addEventListener('change', request);

      // A click (not a drag) on a star flies the camera to it.
      const raycaster = new THREE.Raycaster();
      const pointer = new THREE.Vector2();
      let down: { x: number; y: number } | null = null;
      const onDown = (e: PointerEvent): void => {
        down = { x: e.clientX, y: e.clientY };
      };
      const onUp = (e: PointerEvent): void => {
        if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) {
          down = null;
          return;
        }
        down = null;
        const rect = renderer.domElement.getBoundingClientRect();
        pointer.set(
          ((e.clientX - rect.left) / rect.width) * 2 - 1,
          -((e.clientY - rect.top) / rect.height) * 2 + 1
        );
        raycaster.setFromCamera(pointer, camera);
        // The pick tolerance grows with distance so a far star stays clickable.
        raycaster.params.Points = { threshold: camera.position.distanceTo(controls.target) * 0.02 };
        const hit = raycaster.intersectObject(starPoints)[0];
        if (hit?.index === undefined) {
          selected = null;
          return;
        }
        const star = stars[hit.index];
        const person = byId.get(star.id);
        selected = person ? { name: getPersonName(person), level: person.level } : null;
        const to = new THREE.Vector3(star.x, star.y, star.z);
        const offset = camera.position.clone().sub(controls.target).setLength(700);
        flight = {
          from: controls.target.clone(),
          to,
          eyeFrom: camera.position.clone(),
          eyeTo: to.clone().add(offset),
          t: 0,
        };
        console.debug(`[Sky3D] flying to star ${hit.index}`);
        request();
      };
      renderer.domElement.addEventListener('pointerdown', onDown);
      renderer.domElement.addEventListener('pointerup', onUp);

      const onResize = (): void => {
        camera.aspect = host.clientWidth / host.clientHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(host.clientWidth, host.clientHeight, false);
        request();
      };
      window.addEventListener('resize', onResize);
      request();

      cleanup = () => {
        cancelAnimationFrame(frame);
        window.removeEventListener('resize', onResize);
        renderer.domElement.removeEventListener('pointerdown', onDown);
        renderer.domElement.removeEventListener('pointerup', onUp);
        controls.dispose();
        for (const disposable of [
          starGeometry,
          starMaterial,
          texture,
          linkGeometry,
          linkMaterial,
          dustGeometry,
          dustMaterial,
        ]) {
          disposable.dispose();
        }
        renderer.dispose();
      };
    })();

    return () => {
      disposed = true;
      cleanup();
    };
  });
</script>

<div class="sky3d" bind:this={host}>
  <canvas bind:this={canvas} aria-label={m.sky3d_canvas_label()}></canvas>
  {#if unsupported}
    <p class="notice">{m.sky3d_unsupported()}</p>
  {/if}
  {#if selected}
    <div class="label" aria-live="polite">
      <strong>{selected.name}</strong>
      <span>
        {selected.level === null
          ? m.link_promo_unknown()
          : m.common_promo({ level: selected.level })}
      </span>
    </div>
  {/if}
</div>

<style>
  .sky3d {
    position: fixed;
    inset: 0;
    overflow: hidden;
    touch-action: none;
  }
  canvas {
    display: block;
    width: 100%;
    height: 100%;
  }
  .notice {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: var(--text-secondary, #c8cbe0);
  }
  .label {
    position: absolute;
    left: 50%;
    bottom: 1.5rem;
    transform: translateX(-50%);
    display: flex;
    gap: 0.6rem;
    align-items: baseline;
    padding: 0.5rem 0.9rem;
    border-radius: 999px;
    background: rgba(10, 12, 30, 0.75);
    color: #fff;
    pointer-events: none;
  }
</style>
