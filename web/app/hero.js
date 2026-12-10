/* HERO: glass torus with 3 ribbons (from SPUK Hero) */
import * as THREE from 'three';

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
  bgTop: '#f3f3f4',      // background gradient, top
  bgBottom: '#d9dadd'    // background gradient, bottom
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
  console.warn('WebGL tidak tersedia, memakai fallback CSS.', e);
  hero.classList.add('nogl');
  document.getElementById('loader')?.classList.add('done');
}

if (renderer) {
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.0;

  const scene  = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(33, 1, 0.1, 100);
  camera.position.set(0, 0.35, 6.6);
  camera.lookAt(0, 0, 0);

  /* ---------- Background: gray gradient and diagonal light beams ---------- */
  function makeBackground() {
    const W = 1024, H = 1024;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d');

    const base = g.createLinearGradient(0, 0, 0, H);
    base.addColorStop(0, CONFIG.bgTop);
    base.addColorStop(1, CONFIG.bgBottom);
    g.fillStyle = base; g.fillRect(0, 0, W, H);

    // soft light beam (a long rotated ellipse)
    function beam(cx, cy, rot, len, thick, alpha) {
      g.save();
      g.translate(cx, cy); g.rotate(rot); g.scale(1, thick / len);
      const r = g.createRadialGradient(0, 0, 0, 0, 0, len);
      r.addColorStop(0, `rgba(255,255,255,${alpha})`);
      r.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = r;
      g.beginPath(); g.arc(0, 0, len, 0, Math.PI * 2); g.fill();
      g.restore();
    }
    beam(W * 0.78, H * 0.30, -0.42, 620, 70, 0.75);
    beam(W * 0.30, H * 0.08, -0.55, 520, 60, 0.55);
    beam(W * 0.62, H * 0.62, -0.30, 700, 90, 0.35);

    // subtle vignette
    const v = g.createRadialGradient(W/2, H/2, H*0.35, W/2, H/2, H*0.85);
    v.addColorStop(0, 'rgba(0,0,0,0)');
    v.addColorStop(1, 'rgba(60,64,70,0.18)');
    g.fillStyle = v; g.fillRect(0, 0, W, H);

    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }
  scene.background = makeBackground();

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
    panel(5, 14, bright(0x1b1d20, 1),  [-12, 0, -2]);
    panel(4, 12, bright(0x2a2d31, 1),  [ 11, -1, -6]);
    panel(16, 3, bright(0x22252a, 1),  [  0, -9, -4]);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const rt = pmrem.fromScene(env, 0.02);
    pmrem.dispose();
    return rt.texture;
  }
  scene.environment = makeEnvironment();

  /* ---------- Glass ribbon geometry ---------- */
  // One ribbon = a superellipse cross section swept around a circle, with a twist.
  function ribbonFrame(th, twist, phase) {
    const c = Math.cos(th), s = Math.sin(th);
    const a = twist * th + phase, ca = Math.cos(a), sa = Math.sin(a);
    return {
      c, s,
      d: [ca * c,  ca * s,  sa],   // width direction
      e: [-sa * c, -sa * s, ca]    // thickness direction
    };
  }

  function ribbonGeometry({ R, w, h, twist, phase, seg = 420, rad = 44, n = 3.4 }) {
    const pos = new Float32Array(seg * rad * 3);
    let k = 0;
    for (let i = 0; i < seg; i++) {
      const th = (i / seg) * Math.PI * 2;
      const f = ribbonFrame(th, twist, phase);
      for (let j = 0; j < rad; j++) {
        const p = (j / rad) * Math.PI * 2;
        const cp = Math.cos(p), sp = Math.sin(p);
        const u = Math.sign(cp) * Math.pow(Math.abs(cp), 2 / n) * w;
        const v = Math.sign(sp) * Math.pow(Math.abs(sp), 2 / n) * h;
        pos[k++] = R * f.c + f.d[0] * u + f.e[0] * v;
        pos[k++] = R * f.s + f.d[1] * u + f.e[1] * v;
        pos[k++] = f.d[2] * u + f.e[2] * v;
      }
    }
    const idx = [];
    for (let i = 0; i < seg; i++) {
      const i2 = (i + 1) % seg;
      for (let j = 0; j < rad; j++) {
        const j2 = (j + 1) % rad;
        const a = i * rad + j, b = i2 * rad + j, c = i2 * rad + j2, d = i * rad + j2;
        idx.push(a, b, d, b, c, d);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return geo;
  }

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
  if ('dispersion' in glass) glass.dispersion = 0.05; // a little rainbow at the edges (three r163+)

  const bubbleMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.05, metalness: 0.1,
    transparent: true, opacity: 0.55, envMapIntensity: 2
  });
  const bubbleGeo = new THREE.SphereGeometry(1, 12, 10);

  /* ---------- Assemble the object ---------- */
  const hole = new THREE.Group();   // the whole sculpture
  scene.add(hole);

  const spin = new THREE.Group();   // rotated by the animation
  hole.add(spin);

  const ribbons = [];
  for (let i = 0; i < CONFIG.ribbons; i++) {
    const phase = (i / CONFIG.ribbons) * Math.PI * 2;
    const geo = ribbonGeometry({
      R: CONFIG.ringRadius, w: CONFIG.ribbonWidth, h: CONFIG.ribbonThickness,
      twist: CONFIG.twist, phase
    });
    const mesh = new THREE.Mesh(geo, glass);
    const pivot = new THREE.Group();
    pivot.rotation.z = (i / CONFIG.ribbons) * Math.PI * 2;
    mesh.rotation.x = CONFIG.tilt;
    pivot.add(mesh);
    spin.add(pivot);
    ribbons.push({ pivot, mesh });

    // small bubbles inside the ribbon
    for (let b = 0; b < CONFIG.bubblesPerRibbon; b++) {
      const th = Math.random() * Math.PI * 2;
      const f = ribbonFrame(th, CONFIG.twist, phase);
      const u = (Math.random() - 0.5) * CONFIG.ribbonWidth * 1.5;
      const v = (Math.random() - 0.5) * CONFIG.ribbonThickness * 1.1;
      const bm = new THREE.Mesh(bubbleGeo, bubbleMat);
      bm.position.set(
        CONFIG.ringRadius * f.c + f.d[0] * u + f.e[0] * v,
        CONFIG.ringRadius * f.s + f.d[1] * u + f.e[1] * v,
        f.d[2] * u + f.e[2] * v
      );
      bm.scale.setScalar(0.006 + Math.random() * 0.014);
      mesh.add(bm);
    }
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
    const w = hero.clientWidth, h = hero.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    const wide = camera.aspect > 1.15;
    camera.fov = wide ? 33 : 40;
    camera.updateProjectionMatrix();
    place();
  }

  // 0 while loading (ring in the middle, around the logo), 1 in its place on the page.
  const loader = document.getElementById('loader');
  const intro = !!loader && hero.clientWidth > 0 && !reduceMotion;
  let settle = intro ? 0 : 1, settling = !intro, settleStart = null;
  let appear = intro ? 0 : 1, appearStart = null; // the ring grows in while the cover fades
  function place() {
    const wide = camera.aspect > 1.15;
    const e = settle * settle * (3 - 2 * settle);
    hole.position.set(wide ? CONFIG.offsetXDesktop * e : 0, wide ? 0 : -1.7 * e, 0);
    const grow = 1 - (1 - appear) ** 3;
    hole.scale.setScalar((wide ? 1 : 0.72) * (0.78 + 0.22 * grow));
    floor.position.x = hole.position.x;
    floor.position.y = hole.position.y - 1.95 * hole.scale.x;
    floor.scale.setScalar(hole.scale.x);
  }
  layout();
  new ResizeObserver(layout).observe(hero);

  /* ---------- Interaction: drag and cursor parallax ---------- */
  let dragging = false, lastX = 0, lastY = 0;
  let dragY = 0, dragX = 0, velY = 0;
  let mx = 0, my = 0;

  canvas.addEventListener('pointerdown', e => {
    dragging = true; lastX = e.clientX; lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', e => {
    if (dragging) {
      const dx = e.clientX - lastX, dy = e.clientY - lastY;
      lastX = e.clientX; lastY = e.clientY;
      velY = dx * 0.006;
      dragY += velY;
      dragX = Math.max(-0.9, Math.min(0.9, dragX + dy * 0.004));
    }
  });
  const endDrag = () => { dragging = false; };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  window.addEventListener('pointermove', e => {
    mx = (e.clientX / window.innerWidth) * 2 - 1;
    my = (e.clientY / window.innerHeight) * 2 - 1;
  });

  /* ---------- Animation ---------- */
  const clock = new THREE.Clock();
  let visible = true;
  new IntersectionObserver(([en]) => { visible = en.isIntersecting; }, { threshold: 0 }).observe(hero);

  let auto = 0;
  function frame() {
    requestAnimationFrame(frame);
    if (!visible) return;
    const t = clock.getElapsedTime();
    if (appear < 1) {
      appearStart ??= t;
      appear = Math.min(1, (t - appearStart) / 1.8);
      place();
    }
    if (settling && settle < 1) {
      settleStart ??= t;
      settle = Math.min(1, (t - settleStart) / 1.1); // seconds, at any frame rate
      place();
    }

    if (!reduceMotion) auto += CONFIG.autoRotate * 0.016;
    if (!dragging) { velY *= 0.94; dragY += velY * 0.5; }

    spin.rotation.y += ((auto + dragY) - spin.rotation.y) * 0.08;
    spin.rotation.x += ((-0.18 + dragX + my * 0.12) - spin.rotation.x) * 0.06;
    spin.rotation.z = Math.sin(t * 0.4) * 0.05 + mx * 0.05;

    if (!reduceMotion) {
      ribbons.forEach((r, i) => { r.mesh.rotation.z = Math.sin(t * 0.35 + i * 2.1) * 0.12; });
      hole.children[0].position.y = Math.sin(t * 0.8) * 0.05;
      floor.material.opacity = 0.9 + Math.sin(t * 0.8) * 0.1;
    }
    floor.rotation.z = t * 0.03;

    renderer.render(scene, camera);
  }
  frame();
  // The first frame is drawn: uncover the ring, then move it into place.
  if (intro) {
    // One painted frame first, so that the cover has something to fade into.
    requestAnimationFrame(() => loader.classList.add('see'));
    setTimeout(() => { settling = true; loader.classList.add('done'); }, 2400);
  } else loader?.classList.add('done');
}
