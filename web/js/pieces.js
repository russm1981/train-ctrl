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
straight('LX', 16, 'Straight 53401 + road plates', { bl: '53401', cat: 'crossings', label: 'Level crossing', isLevelCrossing: true, servoSpot: [20, -12] });   // beside the barrier post

const curve = (id, r, part, extra = {}) =>
  def(id, { name: `Curve R${r}`, group: 'Curves', r, part, conns: [[0, 0, 180]],
    paths: [{ from: 0, segs: [['A', r, 22.5]] }], ...extra });

curve('C40', 40, '53400', { bl: '53400', cat: 'lego' });
for (const r of [56, 72, 88, 104, 120]) curve(`C${r}`, r, `R${r} (BrickTracks)`, { third: true, cat: 'curves' });

// LEGO switch 53404 (right) / 53407 (left, = mirrored).
// Straight route 32 studs; diverging route is two reversed R40 arcs (36.87 deg out, 14.37 back),
// ending at (32.69, 12.96) at 22.5 deg, so switch + R40 return curve gives 16-stud track spacing.
def('SW', { name: 'Switch', group: 'Switches', part: '53404 (R) / 53407 (L)', bl: '53404', blL: '53407', isSwitch: true, cat: 'lego',
  servoSpot: [10, -8],   // beside the points, on the side away from the diverging route
  conns: [[0, 0, 180], [32, 0, 0]],
  paths: [
    { from: 0, to: 1, segs: [['L', 32]] },
    { from: 0, segs: [['A', 40, 36.8699], ['A', 40, -14.3699]] },
  ] });

def('X90', { name: 'Crossing 90°', group: 'Specials', part: '32087 (9V) / BrickTracks X', third: true, isCrossing: true, cat: 'specials', label: 'Crossing 90°',
  conns: [[0, 0, 180], [16, 0, 0], [8, -8, 270], [8, 8, 90]],
  paths: [{ from: 0, to: 1, segs: [['L', 16]] }, { from: 2, to: 3, segs: [['L', 16]] }] });

export const PIECES = lib;

// Palette: LEGO first, then third-party pieces by kind.
export const PALETTE = [
  { title: 'LEGO', items: [['S16'], ['C40', true], ['C40', false], ['SW', true], ['SW', false]] },
  { title: 'Stations and crossings', items: [['PLATFORM'], ['LX']] },
  { title: 'Third party · straights', items: [['S8'], ['S4']] },
  { title: 'Third party · wide curves', items: [56, 72, 88, 104, 120].flatMap((r) => [[`C${r}`, true], [`C${r}`, false]]) },
  { title: 'Third party · specials', items: [['X90']] },
];

// World position of a piece's servo spot (switches and level crossings), or null.
export function servoSpot(pc) {
  const d = lib[pc.t];
  if (!d.servoSpot) return null;
  return toWorld(pc, d.servoSpot[0], d.servoSpot[1], 0);
}

export function bricklinkUrl(pieceId, mirrored) {
  const p = lib[pieceId];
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
  return lib[pc.t].conns.map(([x, y, h], k) => ({ ...toWorld(pc, x, y, h), id: pc.id, k }));
}

// Pose at distance s (from path start) along path pi of a placed piece.
export function pathPose(pc, pi, s) {
  const p = lib[pc.t].paths[pi], c = lib[pc.t].conns[p.from];
  const l = walkSegs({ x: c[0], y: c[1], h: c[2] + 180 }, p.segs, Math.max(0, Math.min(p.len, s)));
  return toWorld(pc, l.x, l.y, l.h);
}

export function pathPoints(pc, pi, step = 1) {
  const len = lib[pc.t].paths[pi].len, n = Math.max(1, Math.ceil(len / step)), pts = [];
  for (let i = 0; i <= n; i++) pts.push(pathPose(pc, pi, (len * i) / n));
  return pts;
}

// Place piece type t (mirrored m) so that its connector k meets target connector {x,y,h}.
export function placeAt(t, m, k, target) {
  const [lx, ly0, lh0] = lib[t].conns[k];
  const ly = m ? -ly0 : ly0, lh = m ? -lh0 : lh0;
  const r = norm(target.h + 180 - lh);
  const c = Math.cos(r * RAD), s = Math.sin(r * RAD);
  return { t, m: !!m, r, x: target.x - (lx * c - ly * s), y: target.y - (lx * s + ly * c) };
}
