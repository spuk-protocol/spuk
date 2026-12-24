/* HERO: glass torus with 3 ribbons (from SPUK Hero) */
import * as THREE from 'three';
import { sweepData, sup } from './tiles';
import { WAVE_VERTEX, WAVE_FRAGMENT } from './waves';

/* ============================================================
   SETTINGS: change here
   ============================================================ */
const CONFIG = {
  ribbons: 3,            // number of glass ribbons
  ringRadius: 1.5,       // ring radius
  ribbonWidth: 0.36,     // ribbon width
  ribbonThickness: 0.12, // ribbon thickness
  tilt: 0.62,            // tilt of each ribbon (radians)
  twist: 1,              // number of ribbon twists (integer)
  bubblesPerRibbon: 18,  // air bubbles inside the glass
  autoRotate: 0.18,      // auto rotation speed (0 = off)
  offsetXDesktop: 1.55,  // shift to the right on wide screens (0 = centre)
  glassTint: 0xffffff,   // glass colour (clear white)
  bgTop: '#fcfcfc',      // background gradient, top
  bgBottom: '#fafafa'    // background gradient, bottom
};

/* ============================================================
   SETUP
   ============================================================ */
const hero   = document.getElementById('hero');
const canvas = document.getElementById('c-hero');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
} catch (e) {
  console.warn('WebGL is not available, using the CSS fallback.', e);
  hero.classList.add('nogl');
  document.querySelectorAll('.slot').forEach(s => s.classList.add('cv', 'nogl'));
  document.getElementById('loader')?.classList.add('done');
}

if (renderer) {
  document.body.prepend(canvas);   // one canvas behind every page
  renderer.setPixelRatio(Math.min(2, Math.max(1.5, window.devicePixelRatio)));   // supersample: smooth glass edges
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.0;

  const scene  = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(33, 1, 0.1, 100);
  camera.position.set(0, 0.35, 6.6);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();

  /* ---------- Background: moving silhouettes of light, drawn behind the glass ---------- */
  // A screen filling quad, so the waves are also seen through the glass. Colours are written as sRGB.
  const sky = { uTime: { value: 0 }, uScroll: { value: 0 }, uAspect: { value: 1 }, uMouse: { value: new THREE.Vector2() } };
  const backdrop = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    uniforms: sky, depthTest: false, depthWrite: false, toneMapped: false,
    vertexShader: WAVE_VERTEX,
    fragmentShader: WAVE_FRAGMENT
  }));
  backdrop.renderOrder = -1;
  backdrop.frustumCulled = false;
  scene.add(backdrop);

  /* ---------- Studio environment (what the glass reflects) ---------- */
  function makeEnvironment() {
    const env = new THREE.Scene();

    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(20, 32, 16),
      new THREE.MeshBasicMaterial({ color: 0xe4e6e9, side: THREE.BackSide })
    );
    env.add(dome);

    const bright = (c, k) => new THREE.MeshBasicMaterial({ color: new THREE.Color(c).multiplyScalar(k), side: THREE.DoubleSide });
    function panel(w, h, mat, pos) {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
      m.position.set(...pos); m.lookAt(0, 0, 0); env.add(m);
    }
    // bright softbox
    panel(10, 6, bright(0xffffff, 14), [ 8,  8,  6]);
    panel(12, 3, bright(0xffffff, 10), [-9,  5,  4]);
    panel(14, 2, bright(0xffffff, 9),  [ 0, -6,  9]);
    panel(6, 10, bright(0xffffff, 8),  [ 0,  3, -12]);
    // dark panel -> silver, contrasting edges on the glass
    panel(7, 15, bright(0x1b1d20, 1),  [-12, 0, -2]);
    panel(6, 13, bright(0x2a2d31, 1),  [ 11, -1, -6]);
    panel(16, 4, bright(0x22252a, 1),  [  0, -9, -4]);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const rt = pmrem.fromScene(env, 0.02);
    pmrem.dispose();
    return rt.texture;
  }
  scene.environment = makeEnvironment();

  /* ---------- Glass material ---------- */
  const glass = new THREE.MeshPhysicalMaterial({
    color: CONFIG.glassTint,
    metalness: 0,
    roughness: 0,
    transmission: 1,
    thickness: 0.45,
    ior: 1.52,
    attenuationColor: new THREE.Color(0xffffff),
    attenuationDistance: Infinity,
    specularIntensity: 1,
    clearcoat: 1,
    clearcoatRoughness: 0.02,
    envMapIntensity: 1.9,
    side: THREE.DoubleSide
  });
  if ('dispersion' in glass) glass.dispersion = 0; // a little rainbow at the edges (three r163+)

  const bubbleMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.05, metalness: 0.1,
    transparent: true, opacity: 0.55, envMapIntensity: 2
  });
  const bubbleGeo = new THREE.SphereGeometry(1, 12, 10);

  /* ---------- Shapes: every one is 3 ribbons with the same vertex layout, so they morph ---------- */
  const SEG = 420, RAD = 44, TAU = Math.PI * 2;
  const phaseOf = i => (i / CONFIG.ribbons) * TAU;
  const circle = (R, x = 0, y = 0, z = 0, plane = 'xy') => t => {
    const c = Math.cos(t * TAU) * R, s = Math.sin(t * TAU) * R;
    return plane === 'xy' ? [x + c, y + s, z] : plane === 'xz' ? [x + c, y, z + s] : [x, y + s, z + c];
  };
  const card = (w, h, x, y, z) => t => {
    const p = v => Math.sign(v) * Math.abs(v) ** 0.35;
    return [x + p(Math.cos(t * TAU)) * w, y + p(Math.sin(t * TAU)) * h, z];
  };
  function ribbon(path, w, h, twist, matrix) {
    const data = sweepData({ path, seg: SEG, rad: RAD, section: sup(w, h, 3.4), twist });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(data.pos, 3));
    geo.setIndex(new THREE.BufferAttribute(data.idx, 1));
    if (matrix) geo.applyMatrix4(matrix);
    geo.computeVertexNormals();
    return { geo, sample: data.sample };
  }

  // One entry per .slot on the page, in page order. tilt = resting angle, part(i) = ribbon i.
  const SHAPES = [
    { tilt: 0.15, part: i => ribbon(t => [Math.cos(t * TAU) * 1.65, Math.sin(2 * t * TAU) * 0.55 + (i - 1) * 0.36, Math.sin(t * TAU) * 0.5], 0.26, 0.06, u => u * TAU) },
    { tilt: 0.3,  part: i => ribbon(circle(0.85, (i - 1) * 0.95, 0, 0, i === 1 ? 'xz' : 'xy'), 0.2, 0.14) },
    { tilt: 0.25, part: i => ribbon(circle(1.4, 0, 0, 0, ['xy', 'xz', 'yz'][i]), 0.26, 0.07) },
    { tilt: 0.2,  part: i => ribbon(card(1.15, 0.75, (i - 1) * 0.35, (1 - i) * 0.35, (i - 1) * 0.55), 0.14, 0.06) },
    { tilt: 0.55, part: i => ribbon(circle(0.95, 0, (i - 1) * 0.62, 0, 'xz'), 0.38, 0.14) }
  ];

  /* ---------- Assemble the object ---------- */
  const hole = new THREE.Group();   // the whole sculpture
  scene.add(hole);

  const spin = new THREE.Group();   // rotated by the animation
  hole.add(spin);

  const ribbons = [];
  for (let i = 0; i < CONFIG.ribbons; i++) {
    const matrix = new THREE.Matrix4().makeRotationZ(phaseOf(i)).multiply(new THREE.Matrix4().makeRotationX(CONFIG.tilt));
    const base = ribbon(circle(CONFIG.ringRadius), CONFIG.ribbonWidth, CONFIG.ribbonThickness,
      u => CONFIG.twist * u * TAU + phaseOf(i), matrix);
    const targets = SHAPES.map(s => s.part(i).geo);
    base.geo.morphAttributes.position = targets.map(g => g.getAttribute('position'));
    base.geo.morphAttributes.normal = targets.map(g => g.getAttribute('normal'));
    const mesh = new THREE.Mesh(base.geo, glass);
    mesh.frustumCulled = false;
    spin.add(mesh);

    // small bubbles inside the ribbon (ring shape only)
    const air = new THREE.Group();
    mesh.add(air);
    for (let b = 0; b < CONFIG.bubblesPerRibbon; b++) {
      const u = (Math.random() - 0.5) * CONFIG.ribbonWidth * 1.5;
      const v = (Math.random() - 0.5) * CONFIG.ribbonThickness * 1.1;
      const bm = new THREE.Mesh(bubbleGeo, bubbleMat);
      bm.position.set(...base.sample(Math.random(), u, v)).applyMatrix4(matrix);
      bm.scale.setScalar(0.006 + Math.random() * 0.014);
      air.add(bm);
    }
    ribbons.push({ mesh, air });
  }

  /* ---------- Light and floor reflection ---------- */
  function makeFloorTexture() {
    const S = 1024, c = document.createElement('canvas'); c.width = c.height = S;
    const g = c.getContext('2d');
    const cx = S / 2, cy = S / 2;

    // soft shadow
    const sh = g.createRadialGradient(cx, cy, 0, cx, cy, S * 0.30);
    sh.addColorStop(0, 'rgba(70,74,82,0.20)');
    sh.addColorStop(1, 'rgba(70,74,82,0)');
    g.fillStyle = sh; g.fillRect(0, 0, S, S);

    // white glow
    const gl = g.createRadialGradient(cx, cy, 0, cx, cy, S * 0.5);
    gl.addColorStop(0, 'rgba(255,255,255,0.55)');
    gl.addColorStop(0.5, 'rgba(255,255,255,0.18)');
    gl.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gl; g.fillRect(0, 0, S, S);

    // radiating caustic rays
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 46; i++) {
      const ang = rnd() * Math.PI * 2;
      const len = 150 + rnd() * 330;
      const wid = 0.02 + rnd() * 0.07;
      const x1 = cx + Math.cos(ang) * len, y1 = cy + Math.sin(ang) * len;
      const lg = g.createLinearGradient(cx, cy, x1, y1);
      lg.addColorStop(0, `rgba(255,255,255,${0.25 + rnd() * 0.45})`);
      lg.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(cx + Math.cos(ang) * 40, cy + Math.sin(ang) * 40);
      g.lineTo(cx + Math.cos(ang - wid) * len, cy + Math.sin(ang - wid) * len);
      g.lineTo(cx + Math.cos(ang + wid) * len, cy + Math.sin(ang + wid) * len);
      g.closePath(); g.fill();
    }
    // fade the edges
    g.globalCompositeOperation = 'destination-in';
    const m = g.createRadialGradient(cx, cy, S * 0.1, cx, cy, S * 0.5);
    m.addColorStop(0, 'rgba(0,0,0,1)'); m.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = m; g.fillRect(0, 0, S, S);

    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }
  const floorTex = makeFloorTexture();
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(11, 11),
    new THREE.MeshBasicMaterial({ map: floorTex, transparent: true, depthWrite: false, toneMapped: false })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -1.95;
  scene.add(floor);

  /* ---------- Responsive layout ---------- */
  function layout() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.fov = camera.aspect > 1.15 ? 33 : 40;
    camera.updateProjectionMatrix();
  }
  layout();
  new ResizeObserver(layout).observe(canvas);
  window.addEventListener('resize', layout);

  // Loading: the logo spins, turns into the hero's glass object, which opens up and then moves into place.
  const loader = document.getElementById('loader');
  const intro = !!loader && hero.clientWidth > 0 && !reduceMotion;
  const mark = loader?.querySelector('img');
  const ease = x => x * x * x * (x * (x * 6 - 15) + 10); // starts and ends gently
  let introStart = null, frames = 0;
  let grow = intro ? 0.001 : 1;
  let open = intro ? 0 : 1; // 0 as small as the logo and facing the viewer, 1 full size
  let settle = intro ? 0 : 1; // 0 in the middle of the screen, 1 in its place on the page

  /* ---------- Where the object is: driven by the scroll position of the open page ---------- */
  const right = new THREE.Vector3(), up = new THREE.Vector3();
  const smooth = x => x * x * (3 - 2 * x);

  function place() {
    const page = document.querySelector('.page:not([hidden])');
    if (!page) return null;
    const vw = canvas.clientWidth, vh = canvas.clientHeight;
    const wide = camera.aspect > 1.15;
    const perPx = 2 * camera.position.length() * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / vh;
    const end = Math.max(0, document.documentElement.scrollHeight - innerHeight);

    // a stop is the home hero or a .slot. at = scroll position where it is centred (reachable).
    const stops = [];
    if (page.dataset.r === 'home') {
      const hr = hero.getBoundingClientRect();
      stops.push({
        at: 0, shape: 0,
        x: vw / 2 + (wide ? CONFIG.offsetXDesktop / perPx : 0),
        y: hr.top + hr.height / 2 + (wide ? hr.height * 0.035 : 1.7 / perPx),
        scale: wide ? 0.86 : 0.66
      });
    }
    for (const el of page.querySelectorAll('.slot')) {
      const r = el.getBoundingClientRect();
      const y = r.top + r.height / 2;
      const at = stops.length ? Math.min(end, Math.max(0, scrollY + y - vh / 2)) : 0;
      stops.push({ at, shape: +el.dataset.shape, x: r.left + r.width / 2, y, scale: r.width * perPx / 3.7 });
    }
    if (!stops.length) return null;

    let i = 0;
    while (i < stops.length - 2 && scrollY >= stops[i + 1].at) i++;
    const a = stops[i], b = stops[i + 1] || a;
    const f = THREE.MathUtils.clamp((scrollY - a.at) / Math.max(1, b.at - a.at), 0, 1);
    // rest on each stop, move in the middle part of the way
    const k = reduceMotion ? Math.round(f) : smooth(THREE.MathUtils.clamp((f - 0.15) / 0.7, 0, 1));
    const mix = THREE.MathUtils.lerp;
    // after the last stop the object scrolls away with it
    const x = mix(a.x, b.x, k), y = mix(a.y, b.y, k), scale = mix(a.scale, b.scale, k);

    const e = smooth(settle);
    const logo = (mark?.clientWidth || 92) * perPx / 3.7; // as wide as the logo (3.7 units, like a slot)
    right.setFromMatrixColumn(camera.matrixWorld, 0);
    up.setFromMatrixColumn(camera.matrixWorld, 1);
    hole.position.set(0, 0, 0)
      .addScaledVector(right, (x - vw / 2) * perPx * e)
      .addScaledVector(up, (vh / 2 - y) * perPx * e);
    hole.scale.setScalar(mix(logo, scale, smooth(open)) * grow);
    floor.position.set(hole.position.x, hole.position.y - 1.95 * hole.scale.x, hole.position.z);
    floor.scale.setScalar(hole.scale.x);

    return { a: a.shape, b: b.shape, k, off: y < -vh * 0.6 || y > vh * 1.6 };
  }

  /* ---------- Interaction: drag (hero only) and cursor parallax ---------- */
  let dragging = false, lastX = 0, lastY = 0;
  let dragY = 0, dragX = 0, velY = 0;
  let mx = 0, my = 0;

  hero.addEventListener('pointerdown', e => {
    if (e.target.closest('a,button')) return;
    if (e.pointerType === 'mouse') e.preventDefault();
    dragging = true; lastX = e.clientX; lastY = e.clientY;
    hero.setPointerCapture(e.pointerId);
  });
  hero.addEventListener('pointermove', e => {
    if (dragging) {
      const dx = e.clientX - lastX, dy = e.clientY - lastY;
      lastX = e.clientX; lastY = e.clientY;
      velY = dx * 0.006;
      dragY += velY;
      dragX = Math.max(-0.9, Math.min(0.9, dragX + dy * 0.004));
    }
  });
  const endDrag = () => { dragging = false; };
  hero.addEventListener('pointerup', endDrag);
  hero.addEventListener('pointercancel', endDrag);
  window.addEventListener('pointermove', e => {
    mx = (e.clientX / window.innerWidth) * 2 - 1;
    my = (e.clientY / window.innerHeight) * 2 - 1;
  });

  /* ---------- Animation ---------- */
  const clock = new THREE.Clock();
  const free = new THREE.Euler(-0.18, 0, 0), still = new THREE.Euler();
  const qFree = new THREE.Quaternion(), qStill = new THREE.Quaternion();
  const tiltOf = s => s ? SHAPES[s - 1].tilt : 0;
  let auto = 0;
  function frame() {
    requestAnimationFrame(frame);
    const t = clock.getElapsedTime();
    if (intro && settle < 1) { // seconds since the first frame, at any frame rate
      // the first frames are slow (shaders), so the clock starts after them
      if (++frames > 3) introStart ??= t;
      const s = t - (introStart ?? t);
      // Every step overlaps the next, so nothing stops or jumps: the logo turns like a wheel,
      // the object grows out of its middle while it fades, then opens and leaves.
      const step = (from, length) => THREE.MathUtils.clamp((s - from) / length, 0, 1);
      const fade = ease(step(2.1, 0.9));
      if (mark) {
        mark.style.transform = `rotate(${ease(step(0, 3)) * 720}deg) scale(${1 - 0.3 * fade})`;
        mark.style.opacity = 1 - fade;
      }
      grow = Math.max(0.001, ease(step(1.8, 1.1))); // never 0: drawn from the start, so shaders are ready
      open = step(2.3, 2);
      settle = step(3.6, 1.5);
      if (s > 3.6) loader.classList.add('done'); // the page's text comes in as the object leaves
    }
    const closed = 1 - smooth(open);

    sky.uTime.value = reduceMotion ? 0 : t;
    sky.uScroll.value = scrollY / canvas.clientHeight;
    sky.uAspect.value = camera.aspect;
    if (!reduceMotion) sky.uMouse.value.lerp({ x: mx, y: my }, 0.05);
    const at = place();
    const { a, b, k, off } = at || { a: 0, b: 0, k: 0, off: true };
    hole.visible = floor.visible = !off;

    // morph between the shapes of the two stops; shape 0 is the ring itself
    const away = 1 - (a ? 0 : 1 - k) - (b ? 0 : k);
    ribbons.forEach(({ mesh, air }, n) => {
      const w = mesh.morphTargetInfluences;
      w.fill(0);
      if (a) w[a - 1] += 1 - k;
      if (b) w[b - 1] += k;
      air.visible = away < 0.05;
      if (!reduceMotion) mesh.rotation.z = Math.sin(t * 0.35 + n * 2.1) * 0.12 * (1 - away);
    });

    if (!reduceMotion) auto += CONFIG.autoRotate * 0.016;
    if (!dragging) { velY *= 0.94; dragY += velY * 0.5; }
    free.y += ((auto + dragY) - free.y) * 0.08;
    free.x += ((-0.18 + dragX + my * 0.12) - free.x) * 0.06;
    free.z = Math.sin(t * 0.4) * 0.05 + mx * 0.05;

    // the ring spins freely; the other shapes only sway so they stay readable
    still.set(THREE.MathUtils.lerp(tiltOf(a), tiltOf(b), k),
      reduceMotion ? 0 : Math.sin(t * 0.4) * 0.45 + mx * 0.15, 0);
    spin.quaternion.slerpQuaternions(qFree.setFromEuler(free), qStill.setFromEuler(still), away)
      .slerp(camera.quaternion, closed); // at first it faces the viewer, like the logo
    if (open < 1) spin.rotateZ(-ease(open) * TAU); // carries the logo's turn on, once around

    if (!reduceMotion) spin.position.y = Math.sin(t * 0.8) * 0.05 * (1 - closed);
    floor.material.opacity = (0.9 + Math.sin(t * 0.8) * 0.1) * (1 - away) * (1 - closed) * 0.16;   // faint: a bright floor glow looks like a stain on dark blue
    floor.rotation.z = t * 0.03;

    renderer.render(scene, camera);
  }
  frame();
  // The first frame is drawn: fade the cover, so the object is there behind the logo.
  // One painted frame first, so that the cover has something to fade into.
  if (intro) requestAnimationFrame(() => loader.classList.add('see'));
  else loader?.classList.add('done');
}
