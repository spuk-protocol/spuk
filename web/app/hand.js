// A dark hand behind the glass. The pointer is the tip of its index finger.
// Pressing brings it sharp against the glass and leaves a print.
const D = Math.min(window.devicePixelRatio || 1, 1.5);
// Hand shape drawn in code: organic palm, tapered fingers.
// Fingers: base x, y, radius, then tip x, y, radius (thumb to little).
const FINGERS = [
  [-36,66,30, -116,4,15],
  [-36,-4,18, -62,-118,11.5],
  [-6,-14,19, -10,-142,12],
  [24,-8,18, 40,-128,11.5],
  [46,14,15, 84,-84,10],
];
// Palm, thumb and wrist as one outline each, so there are no lumps where separate pieces would meet.
const PALM = new Path2D(`M -54 -4 C -56 12 -54 26 -58 36 C -66 33 -73 28 -78 22 Q -88 6 -97 0 L -105 -6 C -115 -16 -131 -7 -129 7
  C -128 17 -121 22 -114 28 Q -108 43 -96 46 Q -87 56 -79 70 C -68 92 -50 102 -38 117 C -31 128 -29 142 -30 162
  C -33 212 -41 280 -45 370 L 53 370 C 49 280 40 212 36 162 C 35 142 37 126 45 112 C 60 90 66 52 61 14
  Q 48 -4 40 -2 Q 32 -20 24 -14 Q 10 -30 -6 -22 Q -22 -30 -36 -14 Q -48 -16 -54 -4 Z`);
// pointing: thumb tucked along the side, three low knuckles
const FIST = new Path2D(`M -53 -8 C -55 12 -58 24 -66 38 C -77 55 -76 78 -62 89 C -52 99 -42 107 -37 118
  C -31 129 -29 143 -30 162 C -33 212 -41 280 -45 370 L 53 370 C 49 280 41 214 38 166 C 37 144 43 128 53 114
  C 68 94 73 68 67 46 C 70 34 64 24 55 23 C 56 9 46 2 35 7 C 34 -8 20 -13 10 -5 C 6 -16 -11 -15 -18 -2 L -36 -10 Z`);
const TIP = [FINGERS[1][3], FINGERS[1][4]];
const S = 0.9, W = 340, H = 460, OX = 110, OY = 90;   // the index fingertip sits at OX,OY in the canvas

// a rounded, tapered piece between two circles
function bone(ctx, x1, y1, r1, x2, y2, r2) {
  const along = Math.atan2(y2 - y1, x2 - x1), side = Math.acos((r1 - r2) / Math.hypot(x2 - x1, y2 - y1));
  ctx.beginPath();
  ctx.arc(x1, y1, r1, along + side, along - side + Math.PI * 2);
  ctx.arc(x2, y2, r2, along - side, along + side);
  ctx.fill();
}
// A finger is thick at each joint and slimmer between them: [place along it, width factor].
const JOINTS = [[0, 1], [0.24, 0.93], [0.45, 1.1], [0.6, 0.9], [0.73, 1.03], [0.86, 0.9], [1, 0.98]];
function finger(ctx, x1, y1, r1, x2, y2, r2) {
  const at = ([p, k]) => [x1 + (x2 - x1) * p, y1 + (y2 - y1) * p, (r1 + (r2 - r1) * p) * k];
  for (let i = 1; i < JOINTS.length; i++) bone(ctx, ...at(JOINTS[i - 1]), ...at(JOINTS[i]));
}
// soft = 0 is pressed flat on the glass, 1 is a little behind it
function draw(ctx, pose, jit, arm = true, soft = 0) {
  const point = pose === 'point';
  const blur = (px) => { ctx.filter = 'blur(' + (1 + px + 3 * soft) * D + 'px)'; };
  ctx.save();
  if (point) { ctx.translate(...TIP); ctx.rotate(-0.3); ctx.translate(-TIP[0], -TIP[1]); }   // the wrist leans away
  ctx.fillStyle = '#fff';   // blended with "difference": the inverse of the page, so near black
  // crisp down to the wrist; further down the arm only loses opacity, its edge stays sharp
  const fade = ctx.createLinearGradient(0, arm ? 140 : 100, 0, arm ? 240 : 135);
  fade.addColorStop(0, '#fff'); fade.addColorStop(1, 'rgba(255,255,255,0)');
  blur(point ? 3 : 1);
  ctx.fillStyle = fade; ctx.fill(point ? FIST : PALM); ctx.fillStyle = '#fff';
  FINGERS.forEach(([x1, y1, r1, x2, y2, r2], i) => {
    const j = jit ? jit[i] : 0;
    if (point && i === 1) {   // the index gets sharper towards its tip
      const at = (t) => [x1 + (x2 - x1) * 1.12 * t, y1 + (y2 - y1) * 1.12 * t, r1 + (r2 - r1) * t];
      [[0, 0.4, 5], [0.35, 0.7, 2.5], [0.65, 0.95, 0]].forEach(([from, to, px]) => { blur(px); bone(ctx, ...at(from), ...at(to)); });
      return;
    }
    if (point || i === 0) return;   // the thumb and the folded fingers are part of the outline
    finger(ctx, x1, y1, r1, x2 + j, y2, r2);
  });
  ctx.restore();
  ctx.filter = 'none';
}

const layer = document.createElement('div');
layer.className = 'hand-layer';
document.body.appendChild(layer);
const make = (cls, tag = 'canvas') => {
  const el = document.createElement(tag);
  el.className = cls; el.setAttribute('aria-hidden', 'true');
  layer.appendChild(el);
  return el;
};
const size = (c, w, h) => { c.width = w * D; c.height = h * D; c.style.width = `${w}px`; c.style.height = `${h}px`; };

const prints = make('hand-prints'), hand = make('hand'), dot = make('hand-dot', 'div');
const hc = hand.getContext('2d'), pc = prints.getContext('2d');
size(hand, W, H);
hand.style.transformOrigin = `${OX}px ${OY}px`;
document.body.classList.add('has-hand');

let pose = '', drawn = '', down = false;
const at = (ctx) => { ctx.setTransform(D, 0, 0, D, 0, 0); ctx.translate(OX, OY); ctx.scale(S, S); ctx.translate(-TIP[0], -TIP[1]); };
const blank = (w, h) => Object.assign(document.createElement('canvas'), { width: w * D, height: h * D });

// The blur filters are slow, so each look is painted once and copied after that.
const looks = {};
function look(name, isDown) {
  const key = name + isDown;
  if (looks[key]) return looks[key];
  const sharp = blank(W, H), sc = sharp.getContext('2d');
  at(sc); draw(sc, name, null);
  if (isDown) return (looks[key] = sharp);
  // At rest the hand is just behind the glass: a dark halo around it, soft at the edges.
  const soft = (looks[key] = blank(W, H)), c = soft.getContext('2d');
  c.globalAlpha = 0.1; c.filter = 'blur(' + 16 * D + 'px)'; c.drawImage(sharp, 0, 0);
  c.globalAlpha = 1; c.filter = 'blur(' + 1.5 * D + 'px)'; c.drawImage(sharp, 0, 0);
  return soft;
}
function setPose(next) {
  pose = next;
  if (drawn === pose + down) return;
  drawn = pose + down;
  hc.clearRect(0, 0, hand.width, hand.height);
  hc.drawImage(look(pose, down), 0, 0);
}
const press = (on) => { down = on; setPose(pose); if (shown) show(true); };

setPose('open');

// One print is painted on the first click and reused; the print layer is only as big as the window.
let fade = 0, mark, markScroll = 0;
function makeMark() {
  const c = blank(W, H), m = c.getContext('2d');
  at(m);
  draw(m, 'open', FINGERS.map(() => (Math.random() - 0.5) * 20), false);
  m.globalCompositeOperation = 'destination-out';   // fine grain, like skin on glass
  m.filter = 'none'; m.fillStyle = 'rgba(0,0,0,.85)';
  for (let i = 0; i < 700; i++) { m.beginPath(); m.arc((Math.random() - 0.5) * 300, (Math.random() - 0.5) * 520, Math.random() * 2 + 0.5, 0, 7); m.fill(); }
  for (let i = 0; i < 90; i++) m.fillRect((Math.random() - 0.5) * 340, (Math.random() - 0.6) * 400, 1 + Math.random() * 1.6, 20 + Math.random() * 70);
  return c;
}
const wipe = () => pc.clearRect(0, 0, prints.width, prints.height);
const follow = () => { prints.style.transform = `translateY(${markScroll - scrollY}px)`; };
function stamp(x, y) {
  const w = innerWidth, h = innerHeight;
  // shortcut: prints from an earlier scroll position are dropped, keep several layers if they must survive scrolling
  if (prints.width !== Math.round(w * D) || prints.height !== Math.round(h * D)) size(prints, w, h);
  else if (scrollY !== markScroll) { pc.setTransform(1, 0, 0, 1, 0, 0); wipe(); }
  markScroll = scrollY;
  pc.setTransform(D, 0, 0, D, 0, 0);
  pc.translate(x, y); pc.rotate((Math.random() - 0.5) * 0.4);
  pc.drawImage(mark ||= makeMark(), -OX, -OY, W, H);
  pc.setTransform(1, 0, 0, 1, 0, 0);
  prints.style.opacity = '';
  follow();
  clearTimeout(fade);
  fade = setTimeout(() => { prints.style.opacity = 0; fade = setTimeout(wipe, 1300); }, 6000);
}

let x = innerWidth * 0.66, y = innerHeight * 0.45, last = x, tilt = 0, shown = false, touched = -1e9;
function place() {
  hand.style.transform = `translate3d(${x - OX}px,${y - OY}px,0) rotate(${tilt}rad)`;
  dot.style.transform = `translate3d(${x}px,${y}px,0)`;
}
function show(on) {
  shown = on;
  hand.style.opacity = on ? 1 : 0; dot.style.opacity = on ? 1 : 0;
}
function move(e) {
  x = e.clientX; y = e.clientY; touched = performance.now();
  const el = e.target instanceof Element ? e.target : null;
  // typing fields keep the normal caret, without a hand over the text
  show(!el?.closest('input,textarea,select'));
  setPose(el?.closest('a,button,summary,label') ? 'point' : 'open');
  place();
}
addEventListener('pointermove', move, { passive: true });
addEventListener('pointerdown', (e) => {
  move(e);
  if (!shown) return;
  press(true);
  stamp(e.clientX, e.clientY);
});
const up = (e) => { press(false); if (e.pointerType === 'touch') show(false); };
addEventListener('pointerup', up);
addEventListener('pointercancel', up);
document.documentElement.addEventListener('pointerleave', () => show(false));
addEventListener('scroll', follow, { passive: true });
addEventListener('route', () => { clearTimeout(fade); wipe(); });

// Left alone, the hand keeps moving by itself behind the glass.
function wander(now) {
  if (document.activeElement?.matches('input,textarea,select')) return;
  const tx = innerWidth * (0.62 + 0.2 * Math.sin(now / 2300) + 0.06 * Math.sin(now / 870));
  const ty = innerHeight * (0.32 + 0.14 * Math.cos(now / 1700) + 0.05 * Math.sin(now / 610));
  x += (tx - x) * 0.025; y += (ty - y) * 0.025;
  if (!shown) { show(true); setPose('open'); }
  dot.style.opacity = 0;   // the dot marks your pointer only
}

// the wrist trails the movement; it turns around the fingertip, so the tip never leaves the pointer
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  (function loop(now = 0) {
    if (now - touched > 2500) wander(now);
    const lean = Math.max(-0.3, Math.min(0.3, (x - last) * 0.012));
    last = x;
    tilt += (lean - tilt) * 0.1;
    if (shown) place();
    requestAnimationFrame(loop);
  })();
}
