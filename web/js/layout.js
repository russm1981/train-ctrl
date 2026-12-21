// Layout model: placed pieces, how they connect, and walking along the track.
import { PIECES, worldConns, placeAt, pathPose, pathPoints, angDiff, servoSpots } from './pieces.js';

export const LINK_TOL = 0.35;      // studs
export const LINK_ANGLE_TOL = 2;   // degrees

export function emptyLayout() {
  return { version: 3, name: 'My layout', pieces: [], modules: [], trains: [], platformSegs: [], stations: [], settings: { opMode: 'auto' }, nextId: 1 };
}

export class Track {
  constructor(layout) { this.layout = layout; this.rebuild(); }

  get pieces() { return this.layout.pieces; }
  piece(id) { return this.byId.get(id); }
  def(id) { return PIECES[this.byId.get(id).t]; }

  // Recompute connector links. Call after any piece change.
  rebuild() {
    this._samples = null;
    this.byId = new Map(this.pieces.map((p) => [p.id, p]));
    this.conns = new Map();   // "id:k" -> world connector
    this.link = new Map();    // "id:k" -> {id,k}
    const grid = new Map();
    const key = (x, y) => `${Math.round(x)},${Math.round(y)}`;
    for (const pc of this.pieces) {
      for (const c of worldConns(pc)) {
        this.conns.set(`${c.id}:${c.k}`, c);
        const gx = Math.round(c.x), gy = Math.round(c.y);
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
          for (const o of grid.get(`${gx + dx},${gy + dy}`) || []) {
            if (o.id === c.id) continue;
            if (Math.hypot(o.x - c.x, o.y - c.y) > LINK_TOL) continue;
            if (Math.abs(Math.abs(angDiff(o.h, c.h)) - 180) > LINK_ANGLE_TOL) continue;
            this.link.set(`${c.id}:${c.k}`, { id: o.id, k: o.k });
            this.link.set(`${o.id}:${o.k}`, { id: c.id, k: c.k });
          }
        }
        const g = key(c.x, c.y);
        if (!grid.has(g)) grid.set(g, []);
        grid.get(g).push(c);
      }
    }
  }

  // ---- physical clashes ------------------------------------------------------
  samples(id) {
    if (!this._samples) this._samples = new Map();
    if (!this._samples.has(id)) {
      const pc = this.byId.get(id);
      const pts = PIECES[pc.t].paths.flatMap((_, i) => pathPoints(pc, i, 1));
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of pts) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
      this._samples.set(id, { pts, box: { x0, y0, x1, y1 } });
    }
    return this._samples.get(id);
  }

  // Pieces that physically overlap piece `id` (track is 8 studs wide). Pieces joined to it
  // may touch near the joint; anything else closer than CLEAR studs centre to centre clashes.
  clashes(id, among = null) {
    const CLEAR = 7.2, JOINT = 5;
    const a = this.samples(id), out = [];
    const joints = PIECES[this.byId.get(id).t].conns.map((_, k) => ({ k, l: this.linked(id, k), c: this.conns.get(`${id}:${k}`) })).filter((j) => j.l);
    for (const pc of this.pieces) {
      if (pc.id === id || (among && !among.has(pc.id))) continue;
      const b = this.samples(pc.id);
      if (b.box.x0 > a.box.x1 + CLEAR || b.box.x1 < a.box.x0 - CLEAR || b.box.y0 > a.box.y1 + CLEAR || b.box.y1 < a.box.y0 - CLEAR) continue;
      const shared = joints.filter((j) => j.l.id === pc.id).map((j) => j.c);
      let hit = false;
      for (const p of a.pts) {
        if (shared.some((c) => Math.hypot(p.x - c.x, p.y - c.y) < JOINT)) continue;
        for (const q of b.pts) {
          if (Math.abs(p.x - q.x) > CLEAR || Math.abs(p.y - q.y) > CLEAR) continue;
          if (shared.some((c) => Math.hypot(q.x - c.x, q.y - c.y) < JOINT)) continue;
          if (Math.hypot(p.x - q.x, p.y - q.y) < CLEAR) { hit = true; break; }
        }
        if (hit) break;
      }
      if (hit) out.push(pc.id);
    }
    return out;
  }

  // Every clashing pair in the layout, for flagging old layouts.
  allClashes() {
    const bad = new Set();
    for (const pc of this.pieces) for (const o of this.clashes(pc.id)) { bad.add(pc.id); bad.add(o); }
    return bad;
  }

  openConns() {
    return [...this.conns.entries()].filter(([k]) => !this.link.has(k)).map(([, c]) => c);
  }

  linked(id, k) { return this.link.get(`${id}:${k}`) || null; }

  add(t, m, k, target) {
    const pc = { id: this.layout.nextId++, ...placeAt(t, m, k, target) };
    if (PIECES[t].isSwitch) pc.st = 0;
    this.pieces.push(pc);
    this.rebuild();
    return pc;
  }

  addFree(t, x, y, r = 0, m = false) {
    const pc = { id: this.layout.nextId++, t, x, y, r, m };
    if (PIECES[t].isSwitch) pc.st = 0;
    this.pieces.push(pc);
    this.rebuild();
    return pc;
  }

  remove(id) {
    this.layout.pieces = this.pieces.filter((p) => p.id !== id);
    this.rebuild();
  }

  // All pieces connected to id (for moving a group).
  component(id) {
    const seen = new Set([id]), stack = [id];
    while (stack.length) {
      const cur = stack.pop();
      PIECES[this.byId.get(cur).t].conns.forEach((_, k) => {
        const l = this.linked(cur, k);
        if (l && !seen.has(l.id)) { seen.add(l.id); stack.push(l.id); }
      });
    }
    return seen;
  }

  pathLen(id, p) { return this.def(id).paths[p].len; }
  // Servo spots of a piece: [{x,y,i,label}]; servoSpotOf(pc, i) is one of them (or null).
  servoSpotsOf(pc) { return servoSpots(typeof pc === 'object' ? pc : this.piece(pc)); }
  servoSpotOf(pc, i = 0) { return this.servoSpotsOf(pc)[i] || null; }
  pose(pos) { return pathPose(this.piece(pos.id), pos.p, pos.s); }

  // Which path to take when entering piece id through connector k.
  // states: function(pieceId) -> switch state; at a connector where several paths start,
  // state n takes the n-th of them (see pathState in pieces.js)
  enter(id, k, states) {
    const d = this.def(id);
    let cands = d.paths.map((p, i) => ({ p, i })).filter(({ p }) => p.from === k || p.to === k);
    if (!cands.length) return null;
    let c = cands[0];
    if (cands.length > 1) c = cands[Math.min(cands.length - 1, states(id) || 0)] || cands[0];
    const dir = c.p.from === k ? 1 : -1;
    return { id, p: c.i, dir, s: dir > 0 ? 0 : c.p.len };
  }

  // The connector a moving position leaves through, and the next path beyond it.
  next(id, p, dir, states) {
    const path = this.def(id).paths[p];
    const k = dir > 0 ? path.to : path.from;
    const l = this.linked(id, k);
    if (!l) return null;
    return this.enter(l.id, l.k, states);
  }

  // Walk from pos {id,p,s,dir} for up to maxDist. Returns spans in order:
  // [{id,p,dir,s0,s1,d0}] where d0 is the distance from the start to s0.
  route(pos, maxDist, states) {
    const spans = [];
    let cur = { ...pos }, d = 0, guard = 0;
    while (d < maxDist && guard++ < 500) {
      const len = this.pathLen(cur.id, cur.p);
      const end = cur.dir > 0 ? len : 0;
      const room = Math.abs(end - cur.s);
      const take = Math.min(room, maxDist - d);
      spans.push({ id: cur.id, p: cur.p, dir: cur.dir, s0: cur.s, s1: cur.s + cur.dir * take, d0: d });
      d += take;
      if (d >= maxDist) return { spans, end: 'max', dist: d };
      const nx = this.next(cur.id, cur.p, cur.dir, states);
      if (!nx) return { spans, end: 'dead', dist: d };
      cur = nx;
    }
    return { spans, end: 'max', dist: d };
  }

  // Move a position by dist along the track (used for placing sensor pairs).
  offset(pos, dist, states) {
    const dir = dist >= 0 ? 1 : -1;
    const r = this.route({ ...pos, dir }, Math.abs(dist), states);
    const last = r.spans[r.spans.length - 1];
    return { id: last.id, p: last.p, s: last.s1 };
  }

  // Nearest point on any track path to (x,y), searched at 1 stud steps then refined.
  nearest(x, y, maxD = 8, filter) {
    let best = null;
    for (const pc of this.pieces) {
      if (filter && !filter(pc)) continue;
      PIECES[pc.t].paths.forEach((path, pi) => {
        const n = Math.ceil(path.len);
        for (let i = 0; i <= n; i++) {
          const s = (path.len * i) / n;
          const q = pathPose(pc, pi, s);
          const dd = Math.hypot(q.x - x, q.y - y);
          if (dd < maxD && (!best || dd < best.d)) best = { id: pc.id, p: pi, s, d: dd };
        }
      });
    }
    if (!best) return null;
    let step = 0.5;
    while (step > 0.05) {
      for (const ds of [-step, step]) {
        const s = Math.max(0, Math.min(this.pathLen(best.id, best.p), best.s + ds));
        const q = pathPose(this.piece(best.id), best.p, s);
        const dd = Math.hypot(q.x - x, q.y - y);
        if (dd < best.d) { best.s = s; best.d = dd; }
      }
      step /= 2;
    }
    return best;
  }

  bounds() {
    if (!this.pieces.length) return { x0: -100, y0: -60, x1: 100, y1: 60 };
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const c of this.conns.values()) {
      x0 = Math.min(x0, c.x); y0 = Math.min(y0, c.y); x1 = Math.max(x1, c.x); y1 = Math.max(y1, c.y);
    }
    return { x0: x0 - 20, y0: y0 - 20, x1: x1 + 20, y1: y1 + 20 };
  }

  billOfMaterials() {
    const bom = new Map();
    for (const pc of this.pieces) {
      const d = PIECES[pc.t];
      if (d.flex) {   // flexible runs are bought as segments
        if (!bom.has('FLEX')) bom.set('FLEX', { key: 'FLEX', t: 'FX:0', m: false, name: 'Flexible track segment', part: '88492c00', third: false, n: 0 });
        bom.get('FLEX').n += d.flex;
        continue;
      }
      const key = d.handed ? `${pc.t}${pc.m ? 'L' : 'R'}` : pc.t;
      const name = d.handed ? `${d.name} ${pc.m ? 'left' : 'right'}` : d.name;
      if (!bom.has(key)) bom.set(key, { key, t: pc.t, m: pc.m, name, part: d.part, third: !!d.third, n: 0 });
      bom.get(key).n++;
    }
    return [...bom.values()];
  }
}

// --- sections: track split at detection points ----------------------------------
// points: [{key, id, p, s}] detection points (site centres).
// Returns { sectionAt(id,p,s), neighbours(key) -> {before, after}, count, spans: [[{id,p,s0,s1}]] }
export function buildSections(track, points) {
  const cuts = new Map();   // "id:p" -> sorted s list
  for (const pt of points) {
    const k = `${pt.id}:${pt.p}`;
    if (!cuts.has(k)) cuts.set(k, []);
    cuts.get(k).push(pt.s);
  }
  for (const v of cuts.values()) v.sort((a, b) => a - b);

  // sub-segments: "id:p:j" for j = 0..cuts
  const parent = new Map();
  const find = (a) => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  const segRange = new Map();
  const junction = new Map();  // connector junction key -> [subseg]

  for (const pc of track.pieces) {
    const d = PIECES[pc.t];
    d.paths.forEach((path, pi) => {
      const c = cuts.get(`${pc.id}:${pi}`) || [];
      const edges = [0, ...c, path.len];
      for (let j = 0; j < edges.length - 1; j++) {
        const key = `${pc.id}:${pi}:${j}`;
        parent.set(key, key);
        segRange.set(key, { id: pc.id, p: pi, s0: edges[j], s1: edges[j + 1] });
      }
      const ends = [[path.from, `${pc.id}:${pi}:0`], [path.to, `${pc.id}:${pi}:${edges.length - 2}`]];
      for (const [k, seg] of ends) {
        const l = track.linked(pc.id, k);
        const jk = l ? [`${pc.id}:${k}`, `${l.id}:${l.k}`].sort()[0] : `${pc.id}:${k}`;
        if (!junction.has(jk)) junction.set(jk, []);
        junction.get(jk).push(seg);
      }
    });
    if (d.isCrossing) {   // a train on a crossing blocks every route through the middle
      const mid = d.paths.map((path, pi) => `${pc.id}:${pi}:${(cuts.get(`${pc.id}:${pi}`) || []).filter((s) => s < path.len / 2).length}`);
      for (let i = 1; i < mid.length; i++) union(mid[0], mid[i]);
    }
  }
  for (const segs of junction.values()) for (let i = 1; i < segs.length; i++) union(segs[0], segs[i]);

  const ids = new Map(), spans = [];
  for (const key of parent.keys()) {
    const r = find(key);
    if (!ids.has(r)) { ids.set(r, spans.length); spans.push([]); }
    spans[ids.get(r)].push(segRange.get(key));
  }
  const sectionAt = (id, p, s) => {
    const c = cuts.get(`${id}:${p}`) || [];
    const j = c.filter((x) => x <= s).length;
    return ids.get(find(`${id}:${p}:${j}`));
  };
  const neighbours = {};
  for (const pt of points) {
    const c = cuts.get(`${pt.id}:${pt.p}`);
    const j = c.indexOf(pt.s);
    neighbours[pt.key] = {
      before: ids.get(find(`${pt.id}:${pt.p}:${j}`)),
      after: ids.get(find(`${pt.id}:${pt.p}:${j + 1}`)),
    };
  }
  return { sectionAt, neighbours, count: spans.length, spans };
}

// --- station platforms --------------------------------------------------------------
// A platform segment sits beside one straight or curve piece: {piece, side, station}, where side is
// +1 (right of the piece's path direction) or -1 (left). Segments beside joined pieces, on the same
// physical side, form one platform. Stations are named groups of platforms.
export const PLATFORM_OK = (t) => /^(S16|S8|S4|C\d+)$/.test(t);

export function platformGroups(track, segs) {
  const key = (s) => `${s.piece}:${s.side}`;
  const byKey = new Map(segs.filter((s) => track.piece(s.piece)).map((s) => [key(s), s]));
  // neighbour on the far side of connector k, if it has a segment on the same physical side
  const neighbour = (s, k) => {
    const l = track.linked(s.piece, k);
    if (!l || !PLATFORM_OK(track.piece(l.id).t)) return null;
    // joining c1 to c0 keeps the path direction; c1-c1 or c0-c0 reverses it, so the side flips
    const side = (k === 1) === (l.k === 0) ? s.side : -s.side;
    return byKey.get(`${l.id}:${side}`) || null;
  };
  const seen = new Set(), groups = [];
  for (const s of byKey.values()) {
    if (seen.has(key(s))) continue;
    // walk to one end, then collect in order
    let start = s, from = null, guard = 0;
    for (;;) {
      const nx = [0, 1].map((k) => neighbour(start, k)).find((n) => n && n !== from && n !== s);
      if (!nx || guard++ > 200 || nx === s) break;
      from = start; start = nx;
    }
    const chain = [start];
    seen.add(key(start));
    let cur = start, prev = null;
    for (;;) {
      const nx = [0, 1].map((k) => neighbour(cur, k)).find((n) => n && n !== prev && !seen.has(key(n)));
      if (!nx) break;
      chain.push(nx); seen.add(key(nx)); prev = cur; cur = nx;
    }
    const len = chain.reduce((t, x) => t + track.pathLen(x.piece, 0), 0);
    const station = chain.find((x) => x.station)?.station || '';
    groups.push({ uid: `pl${Math.min(...chain.map((x) => x.piece))}`, station, chain, len, stops: stopPoints(track, chain) });
  }
  return groups;
}

// Where a train's front should stop at each end of a platform: 6 studs short of the far end.
function stopPoints(track, chain) {
  const ends = [];
  const farConn = (seg, other) => {
    if (!other) return null;
    for (const k of [0, 1]) { const l = track.linked(seg.piece, k); if (!l || l.id !== other.piece) return k; }
    return null;
  };
  const first = chain[0], last = chain[chain.length - 1];
  const kLast = chain.length > 1 ? farConn(last, chain[chain.length - 2]) : 1;
  const kFirst = chain.length > 1 ? farConn(first, chain[1]) : 0;
  for (const [seg, k] of [[last, kLast], [first, kFirst]]) {
    if (k === null) continue;
    const len = track.pathLen(seg.piece, 0);
    const startDir = k === 1 ? -1 : 1;                 // head back into the platform from its end
    const r = track.route({ id: seg.piece, p: 0, s: k === 1 ? len : 0, dir: startDir }, 6, () => 0);
    const sp = r.spans[r.spans.length - 1];
    if (sp) ends.push({ id: sp.id, p: sp.p, s: sp.s1, dir: -sp.dir });
  }
  return ends;
}
