// LEGO track piece library and path geometry.
// Units are studs (1 stud = 8 mm). Screen coordinates: x right, y down.
// Heading h is in degrees: 0 = +x, 90 = +y. A positive arc angle turns right (clockwise on screen).

export const STUD_MM = 8;
const RAD = Math.PI / 180;

export const norm = (h) => ((h % 360) + 360) % 360;
export const angDiff = (a, b) => { const d = norm(a - b); return d > 180 ? d - 360 : d; };

export function segLen(seg) {
  return seg[0] === 'L' ? seg[1] : Math.abs(seg[1] * seg[2] * RAD);
}

// Advance a pose {x,y,h} by distance d along one segment.
function advance(p, seg, d) {
  if (seg[0] === 'L') return { x: p.x + d * Math.cos(p.h * RAD), y: p.y + d * Math.sin(p.h * RAD), h: p.h };
  const r = seg[1], sign = Math.sign(seg[2]);
  const dh = (d / r) / RAD * sign;
  const cx = p.x + r * Math.cos((p.h + 90 * sign) * RAD), cy = p.y + r * Math.sin((p.h + 90 * sign) * RAD);
  const a = (p.h - 90 * sign + dh) * RAD;
  return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a), h: p.h + dh };
}

export function segsLength(segs) { return segs.reduce((t, s) => t + segLen(s), 0); }

// Pose at distance s along segs, starting from pose p0.
export function walkSegs(p0, segs, s) {
  let p = { ...p0 }, left = s;
  for (const seg of segs) {
    const L = segLen(seg);
    if (left <= L) return advance(p, seg, left);
    p = advance(p, seg, L);
    left -= L;
  }
  return p;
}

// --- library -------------------------------------------------------------
// Each piece: connectors [x,y,h] (h points out of the piece) and paths between them.
// A path is walked from conns[from] with heading conns[from].h + 180.
const lib = {};

function def(id, o) {
  o.id = id;
  o.paths.forEach((p) => {
    const c = o.conns[p.from];
    const end = walkSegs({ x: c[0], y: c[1], h: c[2] + 180 }, p.segs, Infinity);
    p.len = segsLength(p.segs);
    if (p.to === undefined) {                       // derive the end connector
      o.conns.push([end.x, end.y, norm(end.h)]);
      p.to = o.conns.length - 1;
    }
  });
  lib[id] = o;
}

const straight = (id, n, part, extra = {}) =>
  def(id, { name: `Straight ${n}`, group: 'Straights', len: n, part, conns: [[0, 0, 180], [n, 0, 0]],
    paths: [{ from: 0, to: 1, segs: [['L', n]] }], ...extra });

straight('S16', 16, '53401', { bl: '53401', cat: 'lego', label: 'Straight' });
straight('S8', 8, 'Half straight (BrickTracks / 4DBrix)', { third: true, cat: 'straights', label: 'S8 half' });
straight('S4', 4, 'Quarter straight (BrickTracks)', { third: true, cat: 'straights', label: 'S4 quarter' });
// Level crossing: a straight with road plates either side and a barrier servo beside it.
// Two half-barriers, one each side of the track, each with its own servo beside its post.
straight('LX', 16, 'Straight 53401 + road plates', { bl: '53401', cat: 'crossings', label: 'Level crossing', isLevelCrossing: true,
  servos: [{ at: [0.2, -9], label: 'Barrier A' }, { at: [15.8, 9], label: 'Barrier B' }] });   // at each barrier's post

const curve = (id, r, part, extra = {}) =>
  def(id, { name: `Curve R${r}`, group: 'Curves', r, part, conns: [[0, 0, 180]],
    paths: [{ from: 0, segs: [['A', r, 22.5]] }], ...extra });

curve('C40', 40, '53400', { bl: '53400', cat: 'lego' });
for (const r of [56, 72, 88, 104, 120]) curve(`C${r}`, r, `R${r} (BrickTracks)`, { third: true, cat: 'curves' });

// LEGO switch 53404 (right) / 53407 (left, = mirrored).
// Straight route 32 studs; diverging route is two reversed R40 arcs (36.87 deg out, 14.37 back),
// ending at (32.69, 12.96) at 22.5 deg, so switch + R40 return curve gives 16-stud track spacing.
const SW_DIV = [['A', 40, 36.8699], ['A', 40, -14.3699]];
const mirrorSegs = (segs) => segs.map(([k, a, b]) => (k === 'A' ? [k, a, -b] : [k, a]));
// An S-bend of two reversed R40 arcs that steps across to the next track 16 studs over in 48 studs.
const S_BEND = [['A', 40, 36.8699], ['A', 40, -36.8699]];

// Switches. Each path belongs to a switch state (pathState); a servo is thrown in the states listed in `on`.
// Where more than one path starts at a connector, the order of those paths is the order of the states.
def('SW', { name: 'Switch', group: 'Switches', part: '53404 (R) / 53407 (L)', bl: '53404', blL: '53407', isSwitch: true, handed: true, cat: 'lego',
  states: ['straight', 'diverging'],
  servos: [{ at: [8, -8], label: 'Points', on: [1] }],
  conns: [[0, 0, 180], [32, 0, 0]],
  paths: [
    { from: 0, to: 1, segs: [['L', 32]] },
    { from: 0, segs: SW_DIV },
  ] });

def('SW3', { name: 'Three-way switch', group: 'Switches', part: 'Three-way switch (third party)', third: true, isSwitch: true, cat: 'specials', label: 'Three-way',
  states: ['straight', 'right', 'left'],
  servos: [{ at: [6, -9], label: 'Right points', on: [1] }, { at: [12, 9], label: 'Left points', on: [2] }],
  conns: [[0, 0, 180], [32, 0, 0]],
  paths: [
    { from: 0, to: 1, segs: [['L', 32]] },
    { from: 0, segs: SW_DIV },
    { from: 0, segs: mirrorSegs(SW_DIV) },
  ] });

def('WYE', { name: 'Wye switch', group: 'Switches', part: 'Y switch (third party)', third: true, isSwitch: true, cat: 'specials', label: 'Wye',
  states: ['right', 'left'],
  servos: [{ at: [4, -9], label: 'Points', on: [1] }],
  conns: [[0, 0, 180]],
  paths: [
    { from: 0, segs: [['A', 40, 22.5]] },
    { from: 0, segs: [['A', 40, -22.5]] },
  ] });

// Crossovers between two parallel tracks 16 studs apart.
def('XO', { name: 'Crossover', group: 'Switches', part: 'Single crossover (third party)', third: true, isSwitch: true, handed: true, cat: 'specials', label: 'Crossover',
  states: ['straight', 'crossover'],
  servos: [{ at: [8, -8], label: 'Points A', on: [1] }, { at: [40, 24], label: 'Points B', on: [1] }],
  conns: [[0, 0, 180], [48, 0, 0], [0, 16, 180], [48, 16, 0]],
  paths: [
    { from: 0, to: 1, segs: [['L', 48]] },
    { from: 2, to: 3, segs: [['L', 48]] },
    { from: 0, to: 3, segs: S_BEND },
  ] });

def('DXO', { name: 'Double crossover', group: 'Switches', part: 'Double (scissors) crossover (third party)', third: true, isSwitch: true, isCrossing: true, cat: 'specials', label: 'Double crossover',
  states: ['straight', 'crossover'],
  servos: [{ at: [8, -8], label: 'Points A', on: [1] }, { at: [40, -8], label: 'Points B', on: [1] }, { at: [8, 24], label: 'Points C', on: [1] }, { at: [40, 24], label: 'Points D', on: [1] }],
  conns: [[0, 0, 180], [48, 0, 0], [0, 16, 180], [48, 16, 0]],
  paths: [
    { from: 0, to: 1, segs: [['L', 48]] },
    { from: 2, to: 3, segs: [['L', 48]] },
    { from: 0, to: 3, segs: S_BEND },
    { from: 2, to: 1, segs: mirrorSegs(S_BEND) },
  ] });

def('X90', { name: 'Crossing 90°', group: 'Specials', part: '32087 (9V) / BrickTracks X', third: true, isCrossing: true, cat: 'specials', label: 'Crossing 90°',
  conns: [[0, 0, 180], [16, 0, 0], [8, -8, 270], [8, 8, 90]],
  paths: [{ from: 0, to: 1, segs: [['L', 16]] }, { from: 2, to: 3, segs: [['L', 16]] }] });

{ const c = 8 * Math.SQRT1_2;
  def('X45', { name: 'Crossing 45°', group: 'Specials', part: 'Diamond crossing 45° (third party)', third: true, isCrossing: true, handed: true, cat: 'specials', label: 'Crossing 45°',
    conns: [[0, 0, 180], [16, 0, 0], [8 - c, -c, 225], [8 + c, c, 45]],
    paths: [{ from: 0, to: 1, segs: [['L', 16]] }, { from: 2, to: 3, segs: [['L', 16]] }] }); }

// Work out, for every switch path, which state selects it.
for (const d of Object.values(lib)) finish(d);
function finish(d) {
  if (!d.isSwitch) return;
  d.pathState = d.paths.map(() => 0);
  d.conns.forEach((_, k) => {
    const at = d.paths.map((p, i) => ({ p, i })).filter(({ p }) => p.from === k || p.to === k);
    if (at.length > 1) at.forEach(({ i }, n) => { d.pathState[i] = n; });
  });
  d.facing = d.conns.map((_, k) => d.paths.filter((p) => p.from === k || p.to === k).length > 1);
  d.nStates = d.states.length;
}

// --- LEGO flexible track (88492c00) ---------------------------------------------
// Each segment is 4 studs long and can bend a little either way; four straight ones make a 16-stud
// straight, four bent ones an R40 curve (5.625 deg each). A run of n segments is one placed piece
// whose type key holds the bend of every segment, e.g. "FX:0,2.5,-2.5,0".
export const FLEX_LEN = 4;
export const FLEX_MAX = 7.5;   // most a segment turns, degrees (an R40 curve needs 5.625)
export const flexKey = (bends) => `FX:${bends.map((b) => +b.toFixed(2)).join(',')}`;
const flexSeg = (b) => (Math.abs(b) < 1e-3 ? ['L', FLEX_LEN] : ['A', FLEX_LEN / (Math.abs(b) * RAD), b]);

function defineFlex(t) {
  const bends = t.slice(3).split(',').map(Number);
  if (!bends.length || bends.some((b) => !Number.isFinite(b))) return;
  def(t, { name: `Flexible track ×${bends.length}`, group: 'Flexible', part: `88492c00 ×${bends.length}`, bl: '88492c00', cat: 'lego', label: `Flexible ×${bends.length}`,
    flex: bends.length, bends, conns: [[0, 0, 180]], paths: [{ from: 0, segs: bends.map(flexSeg) }] });
}

// Piece types by key. Flexible runs are made the first time they are asked for.
export const PIECES = new Proxy(lib, {
  get(target, k) {
    if (typeof k === 'string' && k.startsWith('FX:') && !(k in target)) defineFlex(k);
    return target[k];
  },
});

// Bends for a run of flexible track from open end a to open end b ({x, y, h}, h pointing out of each),
// or the closest it gets. Returns { n, bends, pos, ang, ok } (pos/ang: how far off the far end lands).
export function solveFlex(a, b, { maxN = 24 } = {}) {
  const want = { x: b.x, y: b.y, h: b.h + 180 };
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const end = (bends) => walkSegs({ x: a.x, y: a.y, h: a.h }, bends.map(flexSeg), Infinity);
  const resid = (u) => {
    const p = end(u.map((v) => FLEX_MAX * Math.tanh(v)));
    return [p.x - want.x, p.y - want.y, angDiff(p.h, want.h) * 0.25];
  };
  let best = null;
  const n0 = Math.max(1, Math.floor(dist / FLEX_LEN));
  for (let n = n0; n <= Math.min(maxN, n0 + 6); n++) {
    for (const start of [0, 0.4, -0.4]) {
      let u = Array.from({ length: n }, (_, i) => start * Math.cos((Math.PI * (i + 0.5)) / n));
      let r = resid(u), f = r.reduce((t, v) => t + v * v, 0), lam = 1e-2;
      for (let it = 0; it < 80 && f > 1e-6; it++) {
        // Levenberg-Marquardt with a numeric Jacobian (3 x n)
        const J = u.map((_, j) => { const v = u.slice(); v[j] += 1e-4; return resid(v).map((x, i) => (x - r[i]) / 1e-4); });
        const A = u.map((_, i) => u.map((__, j) => J[i].reduce((t, _x, k) => t + J[i][k] * J[j][k], 0) + (i === j ? lam : 0)));
        const g = u.map((_, i) => J[i].reduce((t, _x, k) => t + J[i][k] * r[k], 0));
        const step = solveLin(A, g.map((x) => -x));
        if (!step) break;
        const v = u.map((x, i) => x + step[i]), rv = resid(v), fv = rv.reduce((t, x) => t + x * x, 0);
        if (fv < f) { u = v; r = rv; f = fv; lam = Math.max(1e-6, lam / 3); } else lam *= 4;
        if (lam > 1e6) break;
      }
      const bends = u.map((v) => +(FLEX_MAX * Math.tanh(v)).toFixed(2));
      const p = end(bends), pos = Math.hypot(p.x - want.x, p.y - want.y), ang = Math.abs(angDiff(p.h, want.h));
      const cand = { n, bends, pos, ang, ok: pos <= 0.3 && ang <= 1.5 };
      if (!best || (cand.ok && !best.ok) || (cand.ok === best.ok && pos + ang * 0.25 < best.pos + best.ang * 0.25)) best = cand;
      if (cand.ok) return cand;
    }
  }
  return best;
}

function solveLin(A, b) {   // Gaussian elimination with partial pivoting
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  const x = Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) x[r] = (M[r][n] - M[r].slice(r + 1, n).reduce((t, v, i) => t + v * x[r + 1 + i], 0)) / M[r][r];
  return x;
}

// Palette: LEGO first, then third-party pieces by kind.
export const PALETTE = [
  { title: 'LEGO', items: [['S16'], ['C40', true], ['C40', false], ['SW', true], ['SW', false], ['FX:0']] },
  { title: 'Stations and crossings', items: [['PLATFORM'], ['LX']] },
  { title: 'Third party · straights', items: [['S8'], ['S4']] },
  { title: 'Third party · wide curves', items: [56, 72, 88, 104, 120].flatMap((r) => [[`C${r}`, true], [`C${r}`, false]]) },
  { title: 'Third party · switches', items: [['SW3'], ['WYE'], ['XO', false], ['XO', true], ['DXO']] },
  { title: 'Third party · crossings', items: [['X90'], ['X45', false], ['X45', true]] },
];

// World positions of a piece's servo spots: [{x, y, i, label}] (empty for plain track).
export function servoSpots(pc) {
  const d = PIECES[pc.t];
  return (d.servos || []).map((sv, i) => ({ ...toWorld(pc, sv.at[0], sv.at[1], 0), i, label: sv.label }));
}

// Where servo i of a piece sits for switch state st: 1 thrown, 0 normal.
export function servoPosFor(d, i, st) { return d.servos?.[i]?.on?.includes(st) ? 1 : 0; }

// Name of a switch state, e.g. "diverging".
export function stateName(d, st) { return d.states?.[st] ?? String(st); }

// Label for a placed piece, with its hand where it has one.
export function pieceLabel(pc) {
  const d = PIECES[pc.t];
  const base = d.group === 'Curves' ? `R${d.r}` : d.label || d.name;
  return d.handed || d.group === 'Curves' ? `${base} ${pc.m ? 'left' : 'right'}` : base;
}

export function bricklinkUrl(pieceId, mirrored) {
  const p = PIECES[pieceId];
  const part = mirrored && p.blL ? p.blL : p.bl;
  return part ? `https://www.bricklink.com/v2/catalog/catalogitem.page?P=${part}` : null;
}

// --- placed pieces ---------------------------------------------------------
// A placed piece: {id, t, x, y, r, m}. m = mirrored (left-hand curve / switch).
export function toWorld(pc, x, y, h) {
  if (pc.m) { y = -y; h = -h; }
  const c = Math.cos(pc.r * RAD), s = Math.sin(pc.r * RAD);
  return { x: pc.x + x * c - y * s, y: pc.y + x * s + y * c, h: norm(h + pc.r) };
}

export function worldConns(pc) {
  return PIECES[pc.t].conns.map(([x, y, h], k) => ({ ...toWorld(pc, x, y, h), id: pc.id, k }));
}

// Pose at distance s (from path start) along path pi of a placed piece.
export function pathPose(pc, pi, s) {
  const p = PIECES[pc.t].paths[pi], c = PIECES[pc.t].conns[p.from];
  const l = walkSegs({ x: c[0], y: c[1], h: c[2] + 180 }, p.segs, Math.max(0, Math.min(p.len, s)));
  return toWorld(pc, l.x, l.y, l.h);
}

export function pathPoints(pc, pi, step = 1) {
  const len = PIECES[pc.t].paths[pi].len, n = Math.max(1, Math.ceil(len / step)), pts = [];
  for (let i = 0; i <= n; i++) pts.push(pathPose(pc, pi, (len * i) / n));
  return pts;
}

// Place piece type t (mirrored m) so that its connector k meets target connector {x,y,h}.
export function placeAt(t, m, k, target) {
  const [lx, ly0, lh0] = PIECES[t].conns[k];
  const ly = m ? -ly0 : ly0, lh = m ? -lh0 : lh0;
  const r = norm(target.h + 180 - lh);
  const c = Math.cos(r * RAD), s = Math.sin(r * RAD);
  return { t, m: !!m, r, x: target.x - (lx * c - ly * s), y: target.y - (lx * s + ly * c) };
}
