import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

const RENDER = 1440, RENDER_W = 3000;        // largest backing size of one tile (px)

// ---- GLASS SETTINGS (tweak here) ----
const BODY_TINT     = 0xf5f5f5;  // glass body colour; darker reads stronger
const BODY_DISTANCE = 5;         // smaller means a denser glass body
const GLASS_THICK   = 0.5;       // strength of refraction
const EDGE_DARKNESS = 0x262626;  // dark studio strips, they draw the glass edges
const ENV_BOOST     = 1.25;      // brightness of reflections
/* ============================================================
   SVG ICONS (stroke): filled into <svg data-icon="...">
   ============================================================ */


/* ============================================================
   PURE MATH: sweep a cross section along a curve
   ============================================================ */
/*PURE-START*/
const V = {
  sub:(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]],
  mul:(a,s)=>[a[0]*s,a[1]*s,a[2]*s],
  dot:(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2],
  cross:(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],
  len:a=>Math.hypot(a[0],a[1],a[2]),
  norm:a=>{const l=Math.hypot(a[0],a[1],a[2])||1;return [a[0]/l,a[1]/l,a[2]/l];},
  rot:(v,k,ang)=>{ // Rodrigues
    const c=Math.cos(ang),s=Math.sin(ang),kv=V.cross(k,v),kd=V.dot(k,v)*(1-c);
    return [v[0]*c+kv[0]*s+k[0]*kd, v[1]*c+kv[1]*s+k[1]*kd, v[2]*c+kv[2]*s+k[2]*kd];
  }
};
const sgn = x => x < 0 ? -1 : 1;

function sweepData({ path, closed = true, seg = 300, rad = 32, section, twist = null, up = [0,0,1] }) {
  const N = closed ? seg : seg + 1, eps = 1e-3;
  const wrap = t => closed ? ((t % 1) + 1) % 1 : Math.min(1, Math.max(0, t));
  const P = [], T = [];
  for (let i = 0; i < N; i++) {
    const t = i / seg;
    P.push(path(wrap(t)));
    T.push(V.norm(V.sub(path(wrap(t + eps)), path(wrap(t - eps)))));
  }
  let n0 = V.cross(T[0], up);
  if (V.len(n0) < 1e-4) n0 = V.cross(T[0], [0,1,0]);
  n0 = V.norm(n0);
  const Nn = [n0];
  for (let i = 1; i < N; i++) {
    const n = Nn[i-1];
    Nn.push(V.norm(V.sub(n, V.mul(T[i], V.dot(n, T[i])))));
  }
  if (closed) { // spread the leftover twist so the seam is smooth
    let n = Nn[N-1];
    n = V.norm(V.sub(n, V.mul(T[0], V.dot(n, T[0]))));
    const ang = Math.atan2(V.dot(V.cross(n, n0), T[0]), V.dot(n, n0));
    for (let i = 0; i < N; i++) Nn[i] = V.rot(Nn[i], T[i], ang * i / N);
  }
  const D = [], E = [];
  const pos = new Float32Array(N * rad * 3);
  let k = 0;
  for (let i = 0; i < N; i++) {
    const t = i / seg, B = V.cross(T[i], Nn[i]);
    const a = twist ? twist(t) : 0, ca = Math.cos(a), sa = Math.sin(a);
    const d = [Nn[i][0]*ca + B[0]*sa, Nn[i][1]*ca + B[1]*sa, Nn[i][2]*ca + B[2]*sa];
    const e = [-Nn[i][0]*sa + B[0]*ca, -Nn[i][1]*sa + B[1]*ca, -Nn[i][2]*sa + B[2]*ca];
    D.push(d); E.push(e);
    for (let j = 0; j < rad; j++) {
      const [u, v] = section((j / rad) * Math.PI * 2, t);
      pos[k++] = P[i][0] + d[0]*u + e[0]*v;
      pos[k++] = P[i][1] + d[1]*u + e[1]*v;
      pos[k++] = P[i][2] + d[2]*u + e[2]*v;
    }
  }
  const rings = closed ? N : N - 1, idx = [];
  for (let i = 0; i < rings; i++) {
    const i2 = (i + 1) % N;
    for (let j = 0; j < rad; j++) {
      const j2 = (j + 1) % rad;
      const a = i*rad + j, b = i2*rad + j, c = i2*rad + j2, d = i*rad + j2;
      idx.push(a, b, d, b, c, d);
    }
  }
  const sample = (t, u, v) => {
    const i = Math.min(N - 1, Math.round(wrap(t) * seg) % N);
    return [P[i][0] + D[i][0]*u + E[i][0]*v, P[i][1] + D[i][1]*u + E[i][1]*v, P[i][2] + D[i][2]*u + E[i][2]*v];
  };
  return { pos, idx: new Uint32Array(idx), sample };
}

const circ = r => p => [Math.cos(p) * r, Math.sin(p) * r];
const sup = (w, h, n = 3) => p => {
  const c = Math.cos(p), s = Math.sin(p);
  return [sgn(c) * Math.pow(Math.abs(c), 2 / n) * w, sgn(s) * Math.pow(Math.abs(s), 2 / n) * h];
};
const capped = (sec, pw = 0.22) => (p, t) => {
  const k = Math.pow(Math.max(0, Math.sin(Math.PI * t)), pw), [u, v] = sec(p, t);
  return [u * k, v * k];
};
const circlePath = (R, plane = 'xy') => t => {
  const a = t * Math.PI * 2, c = Math.cos(a) * R, s = Math.sin(a) * R;
  return plane === 'xy' ? [c, s, 0] : [c, 0, s];
};
/*PURE-END*/
export { sweepData, sup };

/* ============================================================
   RENDERER, ENVIRONMENT, MATERIAL (shared by all assets)
   ============================================================ */
let renderer, envTex, glass, frosted, frostedLight, bubbleMat, bubbleGeo, darkMat, grayMat, darkGlass;

function initGL() {
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(1);
  renderer.setSize(RENDER_W, RENDER, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.0;

  // soft studio: light gray gradient dome and THIN light strips (bright and dark)
  const env = new THREE.Scene();
  const dg = new THREE.SphereGeometry(20, 48, 24), pp = dg.attributes.position, cols = [];
  const cTop = new THREE.Color(0xf8f8f8), cBot = new THREE.Color(0xb9b9b9), tmp = new THREE.Color();
  for (let i = 0; i < pp.count; i++) { tmp.copy(cBot).lerp(cTop, (pp.getY(i) / 20 + 1) / 2); cols.push(tmp.r, tmp.g, tmp.b); }
  dg.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  env.add(new THREE.Mesh(dg, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
  const bright = (c, k) => new THREE.MeshBasicMaterial({ color: new THREE.Color(c).multiplyScalar(k), side: THREE.DoubleSide });
  const panel = (w, h, mat, p) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat); m.position.set(...p); m.lookAt(0,0,0); env.add(m); };
  for (let k = 0; k < 8; k++) {                       // thin bright strips
    const a = (k / 8) * Math.PI * 2 + 0.2;
    panel(0.55, 18, bright(0xffffff, 8), [Math.cos(a) * 13, 1.5, Math.sin(a) * 13]);
  }
  for (let k = 0; k < 6; k++) {                       // thin dark strips -> silver lines on the edges
    const a = (k / 6) * Math.PI * 2 + 0.55;
    panel(0.7, 18, bright(EDGE_DARKNESS, 1), [Math.cos(a) * 12.5, 0, Math.sin(a) * 12.5]);
  }
  panel(12, 6,  bright(0xffffff, 4.5), [ 6, 11,  7]); // top softbox
  panel(14, 2.5, bright(0xffffff, 5),  [ 0,  4,-12]); // back light
  panel(18, 3,  bright(EDGE_DARKNESS, 1), [0, -9, -4]);
  const pm = new THREE.PMREMGenerator(renderer);
  envTex = pm.fromScene(env, 0.02).texture;
  pm.dispose();

  glass = new THREE.MeshPhysicalMaterial({
    color: 0xffffff, metalness: 0, roughness: 0,
    transmission: 1, thickness: GLASS_THICK, ior: 1.5,
    attenuationColor: new THREE.Color(BODY_TINT), attenuationDistance: BODY_DISTANCE,
    specularIntensity: 1, clearcoat: 1, clearcoatRoughness: 0.02,
    envMapIntensity: ENV_BOOST, side: THREE.DoubleSide
  });
  if ('dispersion' in glass) glass.dispersion = 0;

  frosted = new THREE.MeshPhysicalMaterial({
    color: 0xffffff, roughness: 0.35, metalness: 0, transparent: true, opacity: 0.28,
    envMapIntensity: 1.6, side: THREE.DoubleSide, depthWrite: false
  });
  frostedLight = frosted.clone(); frostedLight.opacity = 0.12;
  darkMat = new THREE.MeshStandardMaterial({ color: 0x6f6f6f, metalness: 0.35, roughness: 0.22, envMapIntensity: 1.2 });
  grayMat = new THREE.MeshStandardMaterial({ color: 0x9f9f9f, roughness: 0.3, metalness: 0.05, transparent: true, opacity: 0.85, envMapIntensity: 1 });
  darkGlass = new THREE.MeshPhysicalMaterial({ color: 0x181818, metalness: 0.35, roughness: 0.14, clearcoat: 1, clearcoatRoughness: 0.03, envMapIntensity: 1.5 });
  bubbleMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.05, metalness: 0.1, transparent: true, opacity: 0.3, envMapIntensity: 3
  });
  bubbleGeo = new THREE.SphereGeometry(1, 14, 10);
}

/* ============================================================
   GEOMETRY HELPERS
   ============================================================ */
function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

function ribbon(opts, mat = glass) {
  const s = sweepData(opts);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(s.pos, 3));
  geo.setIndex(new THREE.BufferAttribute(s.idx, 1));
  geo.computeVertexNormals();
  const m = new THREE.Mesh(geo, mat);
  m.userData.sample = s.sample;
  return m;
}

function bubbles(parent, sampler, n, seed = 1, rmin = 0.012, rmax = 0.04) {
  const r = rng(seed);
  for (let i = 0; i < n; i++) {
    const b = new THREE.Mesh(bubbleGeo, bubbleMat);
    b.position.set(...sampler(r));
    b.scale.setScalar((rmin + r() * (rmax - rmin)) * 1.3);
    parent.add(b);
  }
}
const alongRibbon = (mesh, w, h) => r => mesh.userData.sample(r(), (r() - .5) * w * 1.5, (r() - .5) * h * 1.3);

function lensGeo(R, H, n = 3, segs = 48) { // glass disc: flat top and bottom, rounded edge
  const pts = [];
  for (let k = 0; k <= segs; k++) {
    const a = -Math.PI / 2 + Math.PI * k / segs, c = Math.cos(a), s = Math.sin(a);
    pts.push(new THREE.Vector2(Math.pow(Math.abs(c), 2 / n) * R, sgn(s) * Math.pow(Math.abs(s), 2 / n) * H));
  }
  return new THREE.LatheGeometry(pts, 96);
}
const box = (w, h, d, r, mat = glass) => new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 6, r), mat);

/* ============================================================
   ASSET CATALOGUE: every function returns a THREE.Group
   ============================================================ */
const A = {};

// Thick rotating ring (hero)
A.hero = () => {
  const g = new THREE.Group();
  const m = ribbon({ path: circlePath(1.2), seg: 420, rad: 48, section: sup(0.5, 0.46, 2.2), twist: t => t * Math.PI * 2 });
  g.add(m); bubbles(m, alongRibbon(m, .5, .46), 34, 11, .01, .035);
  return g;
};

// Plain thick torus
A.torus = () => {
  const g = new THREE.Group();
  const m = ribbon({ path: circlePath(1.15), seg: 300, rad: 40, section: sup(0.34, 0.3, 2.1) });
  g.add(m); bubbles(m, alongRibbon(m, .34, .3), 14, 5);
  return g;
};

// Three wrapping glass ribbons
A.ringTri = () => {
  const g = new THREE.Group();
  for (let i = 0; i < 3; i++) {
    const ph = i / 3 * Math.PI * 2;
    const m = ribbon({ path: circlePath(1.3), seg: 400, rad: 44, section: sup(0.4, 0.13, 3.2), twist: t => t * Math.PI * 2 + ph });
    const pv = new THREE.Group();
    pv.rotation.z = ph; m.rotation.x = 0.62;
    pv.add(m); g.add(pv);
    bubbles(m, alongRibbon(m, .4, .13), 12, 20 + i, .008, .022);
  }
  return g;
};

// Two interlocked rings
function linkedPair(R, off, tilt, w, h) {
  const g = new THREE.Group();
  const a = ribbon({ path: circlePath(R), seg: 300, rad: 40, section: sup(w, h, 2.4) });
  const b = ribbon({ path: circlePath(R), seg: 300, rad: 40, section: sup(w, h, 2.4) });
  a.position.x = -off / 2; b.position.x = off / 2; b.rotation.x = tilt;
  g.add(a, b);
  bubbles(a, alongRibbon(a, w, h), 10, 31, .01, .028);
  bubbles(b, alongRibbon(b, w, h), 10, 32, .01, .028);
  return g;
}
A.linked = () => linkedPair(1.0, 0.9, Math.PI / 2.2, 0.2, 0.15);
A.poe    = () => linkedPair(1.25, 1.05, 1.15, 0.2, 0.17);

// Segmented ring (4 arcs)
A.ringSeg = () => {
  const g = new THREE.Group();
  for (let k = 0; k < 4; k++) {
    const a0 = k * Math.PI / 2 + 0.14, a1 = (k + 1) * Math.PI / 2 - 0.14;
    const m = ribbon({
      path: t => { const a = a0 + (a1 - a0) * t; return [Math.cos(a) * 1.2, Math.sin(a) * 1.2, 0]; },
      closed: false, seg: 60, rad: 36, section: capped(sup(0.3, 0.26, 2.4), 0.18)
    });
    g.add(m); bubbles(m, alongRibbon(m, .3, .26), 5, 40 + k, .01, .025);
  }
  return g;
};

// Trefoil knot
A.trefoil = () => {
  const g = new THREE.Group();
  const m = ribbon({
    path: t => { const u = t * Math.PI * 2, r = 2 + Math.cos(3 * u); return [r * Math.cos(2 * u) * .5, r * Math.sin(2 * u) * .5, Math.sin(3 * u) * .55]; },
    seg: 700, rad: 36, section: sup(0.2, 0.16, 2.2)
  });
  g.add(m); bubbles(m, alongRibbon(m, .2, .16), 18, 50, .008, .022);
  return g;
};

// Three stacked flat rings
A.ringStack = () => {
  const g = new THREE.Group();
  [-0.42, 0, 0.42].forEach((y, i) => {
    const m = ribbon({ path: circlePath(1.15 + (i === 1 ? .1 : 0), 'xz'), seg: 260, rad: 40, section: sup(0.24, 0.11, 2.4) });
    m.position.y = y; m.rotation.y = i * 0.5;
    g.add(m); bubbles(m, alongRibbon(m, .24, .11), 6, 60 + i, .008, .02);
  });
  return g;
};

// Glass disc button (for icons)
A.disc = () => {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(lensGeo(1, 0.24, 3.4), glass));
  return g;
};

// Architecture: 4 tiered discs
A.arch = () => {
  const g = new THREE.Group();
  const spec = [[0.7, 0.07, 1.25], [1.2, 0.08, 0.42], [1.75, 0.09, -0.42], [2.3, 0.1, -1.3]];
  spec.forEach(([R, H, y]) => {
    const m = new THREE.Mesh(lensGeo(R, H, 2.4), glass); m.position.y = y; g.add(m);
    const ring = ribbon({ path: circlePath(R * 0.72, 'xz'), seg: 160, rad: 20, section: sup(0.05, 0.02, 2) });
    ring.position.y = y + H * 0.95; g.add(ring);
  });
  return g;
};

// Glass chain (4 interlocked links)
A.chain = () => {
  const g = new THREE.Group();
  const L = 0.9, r = 0.45, tube = 0.17, per = 2 * L + 2 * Math.PI * r;
  const stadium = u => {
    let s = u * per;
    if (s < L) return [-L/2 + s, -r, 0]; s -= L;
    if (s < Math.PI * r) { const a = -Math.PI/2 + s / r; return [L/2 + Math.cos(a) * r, Math.sin(a) * r, 0]; } s -= Math.PI * r;
    if (s < L) return [L/2 - s, r, 0]; s -= L;
    const a = Math.PI/2 + s / r; return [-L/2 + Math.cos(a) * r, Math.sin(a) * r, 0];
  };
  const step = L + 2 * r - 2 * tube;
  for (let i = 0; i < 4; i++) {
    const m = ribbon({ path: stadium, seg: 260, rad: 32, section: circ(tube) });
    m.position.x = (i - 1.5) * step; m.rotation.x = (i % 2) * Math.PI / 2;
    g.add(m); bubbles(m, alongRibbon(m, tube * 2, tube * 2), 6, 70 + i, .008, .022);
  }
  g.rotation.z = -0.75;
  const wrap = new THREE.Group(); wrap.add(g); return wrap;
};

// Glass cube with a frosted core
A.cube = () => {
  const g = new THREE.Group();
  g.add(box(1.5, 1.5, 1.5, 0.12));
  const inner = box(0.78, 0.78, 0.78, 0.06, frostedLight); inner.rotation.set(.4, .6, .1);
  g.add(inner);
  bubbles(g, r => [(r() - .5) * 1.1, (r() - .5) * 1.1, (r() - .5) * 1.1], 8, 80, .01, .026);
  return g;
};

// Large glass block
A.block = () => {
  const g = new THREE.Group();
  const b = box(2.4, 1.5, 1.7, 0.07); b.rotation.set(0.1, 0.5, 0.05);
  g.add(b);
  return g;
};

// Sealed escrow: three stacked plates
A.escrow = () => {
  const g = new THREE.Group();
  [-0.42, 0, 0.42].forEach((y, i) => {
    const s = box(1.55, 0.28, 1.55, 0.07); s.position.y = y; s.rotation.y = (i - 1) * 0.32;
    g.add(s);
  });
  bubbles(g, r => [(r() - .5) * 1.2, (r() - .5) * 1.0, (r() - .5) * 1.2], 8, 90, .01, .024);
  return g;
};

// Glass sphere with bubbles (shielded balance)
A.sphere = () => {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.SphereGeometry(1, 72, 48), glass));
  const shell = new THREE.Mesh(new THREE.SphereGeometry(0.66, 40, 28), frostedLight); g.add(shell);
  bubbles(g, r => { const v = new THREE.Vector3(r()-.5, r()-.5, r()-.5).normalize().multiplyScalar(0.25 + r() * 0.62); return v.toArray(); }, 26, 100, .02, .075);
  return g;
};
A.bigSphere = () => {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.SphereGeometry(1.5, 80, 56), glass));
  bubbles(g, r => { const v = new THREE.Vector3(r()-.5, r()-.5, r()-.5).normalize().multiplyScalar(0.5 + r() * 0.85); return v.toArray(); }, 18, 110, .02, .07);
  return g;
};

// Tilted stacked lenses (reputation)
A.lenses = () => {
  const g = new THREE.Group();
  const radii = [1.05, 1.35, 1.6, 1.4, 1.1];
  radii.forEach((R, i) => {
    const m = new THREE.Mesh(lensGeo(R, 0.1, 2.3), glass);
    m.position.set((i - 2) * 0.1, (i - 2) * 0.5, 0);
    m.rotation.set(0.05 * i, i * 0.35, (i - 2) * 0.04);
    g.add(m);
  });
  g.rotation.z = -0.45;
  const w = new THREE.Group(); w.add(g); return w;
};

// DNA helix
A.dna = () => {
  const g = new THREE.Group();
  const H = 4.4, R = 0.72, turns = 2.4;
  const helix = ph => t => { const a = turns * Math.PI * 2 * t + ph; return [Math.cos(a) * R, (t - .5) * H, Math.sin(a) * R]; };
  const strand = ph => ribbon({ path: helix(ph), closed: false, seg: 240, rad: 24, section: capped(circ(0.095), 0.2) });
  const s1 = strand(0), s2 = strand(Math.PI);
  g.add(s1, s2);
  const h1 = helix(0), h2 = helix(Math.PI);
  const rungMat = glass, Y = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < 15; i++) {
    const t = (i + 0.5) / 15, a = new THREE.Vector3(...h1(t)), b = new THREE.Vector3(...h2(t));
    const dir = b.clone().sub(a), len = dir.length();
    const c = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, len, 12), rungMat);
    c.position.copy(a).add(b).multiplyScalar(0.5);
    c.quaternion.setFromUnitVectors(Y, dir.normalize());
    g.add(c);
  }
  bubbles(g, r => { const t = r(), p = h1(t); return [p[0] * (.7 + r() * .5), p[1], p[2] * (.7 + r() * .5)]; }, 10, 120, .01, .03);
  g.rotation.z = -0.8;
  const w = new THREE.Group(); w.add(g); return w;
};

// Spring / coil
A.coil = () => {
  const g = new THREE.Group();
  const R = 0.8, turns = 3.6, H = 3.2;
  const m = ribbon({
    path: t => { const a = turns * Math.PI * 2 * t; return [Math.cos(a) * R, (t - .5) * H, Math.sin(a) * R]; },
    closed: false, seg: 300, rad: 28, section: capped(circ(0.15), 0.2)
  });
  g.add(m); bubbles(m, alongRibbon(m, .3, .3), 8, 130, .01, .024);
  return g;
};

// Endless wave ribbon (background): variants 1 to 4
A.wave = (v = 1) => {
  const g = new THREE.Group();
  const P = [
    null,
    { amp: 0.62, depth: 0.55, tw: 1.0, w: 0.95 },
    { amp: 0.45, depth: 0.7,  tw: 1.4, w: 0.8 },
    { amp: 0.8,  depth: 0.4,  tw: 0.7, w: 1.0 },
    { amp: 0.55, depth: 0.8,  tw: 2.0, w: 0.7 }
  ][v];
  const m = ribbon({
    path: t => { const a = t * Math.PI * 2; return [(t - 0.5) * 7, P.amp * Math.sin(a), P.depth * Math.cos(a)]; },
    closed: false, seg: 260, rad: 40, section: capped(sup(P.w, 0.06, 2.4), 0.12),
    twist: t => t * Math.PI * P.tw
  });
  g.add(m);
  bubbles(m, alongRibbon(m, P.w, .06), 40, 140 + v, .01, .04);
  bubbles(g, r => [(r() - .5) * 6.5, (r() - .5) * 2.2, (r() - .5) * 1.4], 10, 150 + v, .03, .09);
  return g;
};

/* ============================================================
   NEW ASSETS: Privacy System Board
   ============================================================ */
const slab = (w, h, d, r, mat = glass) => new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 6, r), mat);
const tubeAlong = (pts, r = 0.05) => {
  const c = new THREE.CatmullRomCurve3(pts.map(p => new THREE.Vector3(...p)));
  return ribbon({ path: t => c.getPoint(t).toArray(), closed: false, seg: 140, rad: 16, section: capped(circ(r), 0.12) });
};
const wrapG = g => { const w = new THREE.Group(); w.add(g); return w; };

// Hero: thick ring with a flowing ribbon below
A.heroRing = () => {
  const g = new THREE.Group();
  const ring = ribbon({ path: circlePath(1.45), seg: 480, rad: 52, section: sup(0.5, 0.5, 2.3), twist: t => t * Math.PI * 2 });
  ring.rotation.set(0.35, 0.2, 0.15);
  g.add(ring); bubbles(ring, alongRibbon(ring, .5, .5), 36, 201, .01, .035);
  [[-2.0, -0.6, 1.2, 0.0], [-2.4, -1.0, 1.0, 1.7], [-1.35, 0.9, 1.1, 3.1]].forEach(([y, z, f, ph], i) => {
    const w = ribbon({
      path: t => { const a = t * Math.PI * 2 * f + ph; return [(t - 0.5) * 8, y + 0.4 * Math.sin(a), z + 0.5 * Math.cos(a)]; },
      closed: false, seg: 240, rad: 36, section: capped(sup(0.5, 0.035, 2.4), 0.12), twist: t => t * Math.PI * 1.4
    });
    g.add(w); bubbles(w, alongRibbon(w, .5, .035), 12, 210 + i, .008, .03);
  });
  return g;
};

// Stacked square plates
A.plates = () => {
  const g = new THREE.Group();
  [-0.6, -0.2, 0.2, 0.6].forEach((y, i) => {
    const s = slab(1.9, 0.085, 1.9, 0.04); s.position.y = y; s.rotation.y = Math.PI / 4 + (i - 1.5) * 0.06; g.add(s);
  });
  return g;
};

// Privacy by Default: sphere with a keyhole
A.keySphere = () => {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.SphereGeometry(1.5, 80, 56), glass));
  const hole = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.25, 0.1, 40), new THREE.MeshBasicMaterial({ color: 0xffffff })); hole.rotation.x = Math.PI / 2; hole.position.set(0, 0.2, 0);
  const sh = new THREE.Shape(); sh.moveTo(-0.11, 0.1); sh.lineTo(0.11, 0.1); sh.lineTo(0.2, -0.5); sh.lineTo(-0.2, -0.5); sh.closePath();
  const tr = new THREE.Mesh(new THREE.ExtrudeGeometry(sh, { depth: 0.1, bevelEnabled: false }), new THREE.MeshBasicMaterial({ color: 0xffffff })); tr.position.z = -0.05;
  g.add(hole, tr);
  bubbles(g, r => { const v = new THREE.Vector3(r()-.5, r()-.5, r()-.5).normalize().multiplyScalar(0.8 + r() * 0.5); return v.toArray(); }, 10, 220, .015, .05);
  return g;
};

// Agent Economy: organic shape like liquid glass
A.blob = () => {
  let geo = new THREE.SphereGeometry(1.3, 160, 110);
  geo.deleteAttribute('normal'); geo.deleteAttribute('uv');
  geo = mergeVertices(geo, 1e-4);
  const p = geo.attributes.position, v = new THREE.Vector3(), n = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i); n.copy(v).normalize();
    const f = 1 + 0.30 * Math.sin(2.2 * n.x + 1.3) * Math.sin(1.8 * n.y + 0.4) + 0.2 * Math.sin(2.8 * n.z + n.x * 1.5) + 0.1 * Math.sin(5 * n.y + 3 * n.x);
    v.copy(n).multiplyScalar(1.3 * f); v.y *= 0.8; p.setXYZ(i, v.x, v.y, v.z);
  }
  geo.computeVertexNormals();
  const g = new THREE.Group(); g.add(new THREE.Mesh(geo, glass));
  bubbles(g, r => { const q = new THREE.Vector3(r()-.5, (r()-.5) * .8, r()-.5).normalize().multiplyScalar(0.3 + r() * 0.8); return q.toArray(); }, 14, 230, .015, .05);
  return g;
};

// Document / task card
A.docCard = () => {
  const g = new THREE.Group();
  g.add(slab(1.5, 2.0, 0.08, 0.07));
  [[0.6, 0.8], [0.35, 1.0], [0.1, 1.0], [-0.15, 1.0], [-0.4, 0.6]].forEach(([y, w], i) => {
    const l = slab(w, 0.04, 0.02, 0.01, grayMat); l.position.set(-0.5 + w / 2 - (i ? 0 : 0.0) + 0.1, y, 0.05); g.add(l);
  });
  return wrapG(g);
};

// Stacked ID cards (Agent Registry)
A.idCards = () => {
  const g = new THREE.Group();
  for (let i = 2; i >= 0; i--) { const c = slab(1.7, 1.15, 0.07, 0.08); c.position.set(i * 0.28, i * 0.22, -i * 0.3); g.add(c); }
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.17, 24, 18), grayMat); head.position.set(-0.45, 0.14, 0.07);
  const body = new THREE.Mesh(new THREE.SphereGeometry(0.3, 24, 18), grayMat); body.scale.set(1, 0.6, 0.25); body.position.set(-0.45, -0.17, 0.07);
  g.add(head, body);
  [[0.1, 0.6], [-0.1, 0.45]].forEach(([y, w]) => { const l = slab(w, 0.04, 0.02, 0.01, grayMat); l.position.set(0.1 + w / 2 - 0.15, y + 0.1, 0.06); g.add(l); });
  return wrapG(g);
};

// Reputation card with a medal
A.repCards = () => {
  const g = new THREE.Group();
  for (let i = 2; i >= 0; i--) { const c = slab(1.8, 1.2, 0.07, 0.08); c.position.set(i * 0.3, i * 0.24, -i * 0.32); g.add(c); }
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.26, 0.04, 16, 40), grayMat); ring.position.set(0.35, -0.15, 0.07);
  const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.19, 0.03, 32), grayMat); disc.rotation.x = Math.PI / 2; disc.position.set(0.35, -0.15, 0.06);
  g.add(ring, disc);
  [[0.3, 0.9], [0.08, 0.6]].forEach(([y, w]) => { const l = slab(w, 0.04, 0.02, 0.01, grayMat); l.position.set(-0.35 + w / 2, y, 0.06); g.add(l); });
  return wrapG(g);
};

// Cluster of glass cubes
function cubeCluster(n) {
  const g = new THREE.Group();
  const P = [[-0.55, -0.35, 0, 0.8], [0.55, -0.4, 0.1, 0.8], [0, 0.45, -0.1, 0.8], [-0.2, -0.95, 0.5, 0.55], [0.85, 0.3, 0.3, 0.5]];
  for (let i = 0; i < n; i++) {
    const [x, y, z, s] = P[i], c = slab(s, s, s, s * 0.1); c.position.set(x, y, z); c.rotation.set(0.15 * i, 0.4 + i * 0.5, 0.1 * i); g.add(c);
  }
  return g;
}
A.cluster3 = () => cubeCluster(3);
A.cluster5 = () => cubeCluster(5);

// Two overlapping glass spheres
A.twoSpheres = () => {
  const g = new THREE.Group();
  [-0.55, 0.55].forEach(x => { const s = new THREE.Mesh(new THREE.SphereGeometry(0.9, 64, 44), glass); s.position.x = x; g.add(s); });
  bubbles(g, r => [(r() - .5) * 2, (r() - .5) * 1, (r() - .5) * 1], 8, 240, .012, .035);
  return g;
};

// Infinity ribbon (Channels)
A.infinity = () => {
  const g = new THREE.Group();
  const m = ribbon({
    path: t => { const u = t * Math.PI * 2; return [Math.cos(u) * 1.9, Math.sin(2 * u) * 0.55, Math.sin(u) * 0.5]; },
    seg: 480, rad: 44, section: sup(0.46, 0.05, 2.6), twist: t => t * Math.PI * 2
  });
  g.add(m); bubbles(m, alongRibbon(m, .46, .05), 26, 250, .008, .03);
  return g;
};

// Stack of glass coins (Shielded Balances)
A.coins = () => {
  const g = new THREE.Group();
  [[-0.7, 0.1, 6], [0.55, -0.2, 4], [0.1, 0.55, 3]].forEach(([x, z, n]) => {
    for (let k = 0; k < n; k++) { const c = new THREE.Mesh(lensGeo(0.6, 0.065, 6, 24), glass); c.position.set(x, k * 0.16 - 0.4, z); c.rotation.y = k * 0.3; g.add(c); }
  });
  return g;
};

// Sealed escrow: sphere with a cube inside
A.escrowSphere = () => {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.SphereGeometry(1.5, 80, 56), glass));
  const base = new THREE.Mesh(lensGeo(1.35, 0.09, 3.2), glass); base.position.y = -1.62; g.add(base);
  const c1 = slab(0.95, 0.95, 0.95, 0.09, frostedLight); c1.rotation.set(0.5, 0.7, 0.2); g.add(c1);
  const c2 = slab(0.95, 0.95, 0.95, 0.09, grayMat); c2.material = grayMat.clone(); c2.material.opacity = 0.18; c2.rotation.set(0.5, 0.7, 0.2); g.add(c2);
  bubbles(g, r => { const v = new THREE.Vector3(r()-.5, r()-.5, r()-.5).normalize().multiplyScalar(1 + r() * 0.3); return v.toArray(); }, 12, 260, .015, .05);
  return g;
};

// Architecture: Buyer/Seller -> SpukEscrow -> Escrow/Verification/Settlement
A.archFlow = () => {
  const g = new THREE.Group();
  [0.95, -0.95].forEach(y => { const s = new THREE.Mesh(new THREE.SphereGeometry(0.5, 48, 32), glass); s.position.set(-4.3, y, 0); g.add(s); });
  [-0.12, 0.12].forEach((y, i) => { const s = slab(1.9, 0.12, 1.9, 0.06); s.position.y = y; s.rotation.y = Math.PI / 4; g.add(s); });
  const ring = ribbon({ path: circlePath(0.5, 'xz'), seg: 160, rad: 28, section: sup(0.11, 0.1, 2.2) }); ring.position.y = 0.3; g.add(ring);
  g.add(tubeAlong([[-3.8, .95, 0], [-3, .95, 0], [-2.3, .55, 0], [-1.7, .1, 0], [-1.1, .08, 0]]));
  g.add(tubeAlong([[-3.8, -.95, 0], [-3, -.95, 0], [-2.3, -.55, 0], [-1.7, -.1, 0], [-1.1, -.08, 0]]));
  g.add(tubeAlong([[1.1, .08, 0], [1.9, .08, 0], [2.4, .7, 0], [3.1, 1.25, 0]]));
  g.add(tubeAlong([[1.1, 0, 0], [3.1, 0, 0]]));
  g.add(tubeAlong([[1.1, -.08, 0], [1.9, -.08, 0], [2.4, -.7, 0], [3.1, -1.25, 0]]));
  [1.25, 0, -1.25].forEach(y => { const c = slab(2.1, 0.9, 0.14, 0.16); c.position.set(4.2, y, 0); g.add(c); });
  // Slightly denser glass, so this thin diagram reads clearly on white.
  const clear = glass.clone(); clear.attenuationColor.set(0xd2d2d2); clear.attenuationDistance = 1.2;
  g.traverse(m => { if (m.material === glass) m.material = clear; });
  return g;
};

// App icons: light tile, dark tile, ring button
A.iconLight = () => {
  const g = new THREE.Group();
  g.add(slab(1.9, 1.9, 0.4, 0.42));
  const r = ribbon({ path: circlePath(0.55), seg: 200, rad: 32, section: sup(0.17, 0.17, 2.2) }); r.position.z = 0.28; g.add(r);
  return g;
};
A.iconDark = () => {
  const g = new THREE.Group();
  g.add(slab(1.9, 1.9, 0.4, 0.42, darkGlass));
  const r = ribbon({ path: circlePath(0.55), seg: 200, rad: 32, section: sup(0.17, 0.17, 2.2) }); r.position.z = 0.28; g.add(r);
  return g;
};
A.ringButton = () => {
  const g = new THREE.Group();
  const r = ribbon({ path: circlePath(0.9), seg: 220, rad: 36, section: sup(0.32, 0.3, 2) }); g.add(r);
  return g;
};

// Very long glass ribbon for a full width background (its ends are off screen)
A.waveWide = () => {
  const g = new THREE.Group();
  [[0, 0, 1.15, 1], [2.3, -0.55, 0.8, -1]].forEach(([ph, dy, w, dir], i) => {
    const m = ribbon({
      path: t => { const a = t * Math.PI * 2 * 1.6 + ph; return [(t - 0.5) * 17, dy + 0.62 * Math.sin(a), 0.5 * Math.cos(a) * dir]; },
      closed: false, seg: 460, rad: 40, section: sup(w, 0.06, 2.4), twist: t => t * Math.PI * 1.7 + ph
    });
    g.add(m);
  });
  return g;
};


/* ============================================================
   TILE ENGINE: one WebGL renderer is shared in turn by every
   element  <div class="cv" data-a="assetName">  and the result is copied
   to the 2D canvas of each tile.
   data-*:  a=asset  v=variant  rx=tilt  sp=rotation speed
                     mode=spin|sway  zoom  ar=width/height ratio  px=canvas width
   ============================================================ */
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const tiles = [];
const statics = new Map();        // static tiles (disc icons) are rendered once, then copied
let glOK = true;
try { initGL(); } catch (e) {
  glOK = false; console.warn('[SPUK] WebGL is not available', e);
  document.querySelectorAll('.cv[data-a]').forEach(c => c.classList.add('nogl'));
}

const TAN15 = Math.tan(THREE.MathUtils.degToRad(15));

function build(t) {
  const obj = A[t.asset](t.v);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(t.bg); scene.environment = envTex;
  const holder = new THREE.Group(), pivot = new THREE.Group();
  holder.add(obj); obj.updateMatrixWorld(true);
  const bb = new THREE.Box3().setFromObject(obj);
  const c = bb.getCenter(new THREE.Vector3()), sz = bb.getSize(new THREE.Vector3());
  obj.position.sub(c); pivot.add(holder); scene.add(pivot);
  // real bounds from the vertices: horizontal radius (objects spin about Y) and height
  let rxz = 0, ymax = 0; const pv = new THREE.Vector3();
  obj.traverse(m => {
    const pa = m.geometry && m.geometry.attributes && m.geometry.attributes.position; if (!pa) return;
    const step = Math.max(1, Math.floor(pa.count / 4000));
    for (let k = 0; k < pa.count; k += step) {
      pv.fromBufferAttribute(pa, k).applyMatrix4(m.matrixWorld).sub(c);
      rxz = Math.max(rxz, Math.hypot(pv.x, pv.z)); ymax = Math.max(ymax, Math.abs(pv.y));
    }
  });
  const hv = Math.cos(t.rx) * ymax + Math.abs(Math.sin(t.rx)) * rxz;
  const dist = t.dist || Math.max(rxz, hv * t.ar) * 1.1 / TAN15 / t.zoom + rxz * 0.6;
  const fov = t.ar === 1 ? 30 : 2 * THREE.MathUtils.radToDeg(Math.atan(TAN15 / t.ar));   // ratios other than 1: rendered at full resolution, not cropped
  const cam = new THREE.PerspectiveCamera(fov, t.ar, 0.1, 200);
  cam.position.set(0, 0, dist); cam.lookAt(0, 0, 0);
  const k1 = new THREE.DirectionalLight(0xffffff, 1.4); k1.position.set(4, 6, 5);
  scene.add(k1);
  return { scene, cam, pivot, obj };
}

// Backing size follows the displayed size times the screen scale (at least 1.5 for smooth edges).
function fit(t) {
  const css = Math.max(t.el.clientWidth, t.el.clientHeight * t.ar);   // canvas uses object-fit: cover
  if (!css) return false;             // page hidden before the observer noticed
  const scale = t.labels.length ? 2 : Math.min(2, Math.max(1.5, devicePixelRatio));   // diagram: thin lines, render at 2x
  const w = Math.round(Math.min(css * scale, RENDER_W, RENDER * t.ar)), h = Math.round(w / t.ar);
  if (w !== t.cw || h !== t.ch) { t.cv.width = t.cw = w; t.cv.height = t.ch = h; }
  return true;
}

const _v = new THREE.Vector3();
function draw(t, sec) {
  if (!fit(t)) return;
  if (!t.b) t.b = t.cache[t.asset] || (t.cache[t.asset] = build(t));
  const animated = t.speed > 0 || t.mode === 'sway';
  const key = !animated ? [t.asset, t.v, t.rx, t.zoom, t.ar, t.cw, t.bg].join('|') : null;
  const pristine = !t.dx && !t.dy;
  if (key && pristine && statics.has(key)) { t.ctx.drawImage(statics.get(key), 0, 0); t.dirty = false; return; }
  const p = t.b.pivot;
  if (t.mode === 'sway') {
    p.rotation.y = Math.sin(sec * 0.35 + t.seed) * 0.28 + t.dy;
    p.rotation.x = t.rx + Math.sin(sec * 0.27 + t.seed) * 0.05 + t.dx;
  } else {
    p.rotation.y = (t.speed ? sec * t.speed : 0) + t.dy;
    p.rotation.x = t.rx + t.dx;
  }
  renderer.setViewport(0, 0, t.cw, t.ch);
  renderer.render(t.b.scene, t.b.cam);
  t.ctx.drawImage(renderer.domElement, 0, RENDER - t.ch, t.cw, t.ch, 0, 0, t.cw, t.ch);
  if (t.labels.length) {                                   // HTML labels follow the 3D object
    t.labels.forEach(l => {
      _v.set(l.p[0], l.p[1], l.p[2]); t.b.obj.localToWorld(_v); _v.project(t.b.cam);
      l.el.style.left = ((_v.x * 0.5 + 0.5) * 100).toFixed(2) + '%';
      l.el.style.top = ((-_v.y * 0.5 + 0.5) * 100).toFixed(2) + '%';
    });
  }
  if (key && pristine) {
    const c = document.createElement('canvas'); c.width = t.cw; c.height = t.ch;
    c.getContext('2d').drawImage(t.cv, 0, 0); statics.set(key, c);
  }
  t.dirty = false;
}

if (glOK) {
  document.querySelectorAll('.cv[data-a]').forEach(el => {
    const d = el.dataset, ar = +d.ar || 1;
    const cv = document.createElement('canvas');
    cv.setAttribute('aria-hidden', 'true');
    el.appendChild(cv);
    const t = {
      el, cv, ctx: cv.getContext('2d'), cw: 0, ch: 0, ar,
      // dark cards: glass lit on black (black drops out with screen). Elsewhere: white drops out with multiply.
      bg: el.closest('.cell,.crow') ? '#000000' : '#ffffff',
      asset: d.a, v: +d.v || 1, dist: +d.dist || 0,
      speed: reduceMotion ? 0 : (d.sp !== undefined ? +d.sp : 0.25),
      mode: d.mode || 'spin', rx: +d.rx || 0, zoom: +d.zoom || 1,
      visible: false, b: null, cache: {}, dirty: true, last: 0,
      dragging: false, dx: 0, dy: 0, seed: Math.random() * 6,
      labels: [...el.querySelectorAll('.lbl')].map(e => ({ el: e, p: e.dataset.p.split(',').map(Number) }))
    };
    if (t.mode === 'sway' && reduceMotion) t.mode = 'still';
    cv.addEventListener('pointerdown', e => { t.dragging = true; t.lx = e.clientX; t.ly = e.clientY; cv.setPointerCapture(e.pointerId); });
    cv.addEventListener('pointermove', e => {
      if (!t.dragging) return;
      t.dy += (e.clientX - t.lx) * 0.01;
      t.dx = Math.max(-1, Math.min(1, t.dx + (e.clientY - t.ly) * 0.006));
      t.lx = e.clientX; t.ly = e.clientY; t.dirty = true;
    });
    const end = () => { t.dragging = false; };
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
    tiles.push(t);
  });

  const io = new IntersectionObserver(es => es.forEach(e => {
    const t = tiles.find(x => x.el === e.target); if (t) { t.visible = e.isIntersecting; if (t.visible) t.dirty = true; }
  }), { rootMargin: '150px' });
  tiles.forEach(t => io.observe(t.el));
  addEventListener('resize', () => tiles.forEach(t => { t.dirty = true; }));   // still tiles redraw too

  renderer.domElement.addEventListener('webglcontextlost', e => e.preventDefault());
  renderer.domElement.addEventListener('webglcontextrestored', () => tiles.forEach(t => { t.dirty = true; }));

  let cursor = 0;
  (function loop(ts) {
    requestAnimationFrame(loop);
    if (document.hidden) return;
    const sec = ts / 1000;
    let budget = 3;
    for (let k = 0; k < tiles.length && budget > 0; k++) {
      const t = tiles[(cursor + k) % tiles.length];
      if (!t.visible) continue;
      const animated = t.speed > 0 || t.mode === 'sway';
      if (!(animated || t.dirty)) continue;
      if (animated && !t.dirty && ts - t.last < 33) continue;
      try { draw(t, sec); } catch (err) { console.warn('[SPUK] tile failed', t.asset, err); t.visible = false; t.el.classList.add('nogl'); }
      t.last = ts; budget--;
    }
    cursor = (cursor + 1) % tiles.length;
  })(0);

  /* Proof of Entanglement timeline: each step swaps the asset of one tile */
  const POE_ASSETS = ['docCard', 'cluster3', 'twoSpheres', 'escrowSphere', 'plates', 'linked', 'cluster5'];
  const applyStep = i => {
    const t = tiles.find(x => x.el.id === 'poe-tile'); if (!t) return;
    const a = POE_ASSETS[i] || POE_ASSETS[0];
    if (a === t.asset) return;
    t.asset = a; t.b = null; t.dirty = true;
    if (t.cv.animate && !reduceMotion) t.cv.animate([{ opacity: 0, transform: 'scale(.94)' }, { opacity: 1, transform: 'none' }], { duration: 480, easing: 'cubic-bezier(.22,.8,.24,1)' });
  };
  document.addEventListener('poestep', e => applyStep(e.detail));
  applyStep(window.__poeStep || 0);
}

// Reuse: SPUKGlass.build('torus') -> THREE.Group
window.SPUKGlass = { THREE, assets: Object.keys(A), build: (n, v) => A[n](v), materials: () => ({ glass, frosted, bubbleMat }) };
window.SPUK3D = { ready: true, gl: glOK };
