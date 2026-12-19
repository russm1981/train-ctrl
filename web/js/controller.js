// Layout controller: works out where trains are from sensor messages, sets signal aspects,
// drives points, and routes waiting trains. It only uses MQTT messages, so the same code
// runs against the simulation and against real modules.
import { PIECES } from './pieces.js';
import { buildSections } from './layout.js';
import { moduleHw, modId } from './hw.js';
import { parse } from './bus.js';

const COLOURS = { R: 'FF0000', A: 'FF7A00', G: '00E040', X: '000000' };
const SERVO_TIMEOUT = 4;   // s

export class Controller {
  constructor(bus, track, layout, opts = {}) {
    this.bus = bus;
    this.track = track;
    this.layout = layout;
    this.now = opts.clock || (() => performance.now() / 1000);
    this.autoRoute = true;
    this.hold = !!opts.hold;    // all signals red until the operator has marked where trains are
    this.listeners = [];
    this.switches = new Map();
    for (const pc of layout.pieces) if (PIECES[pc.t].isSwitch) this.switches.set(pc.id, { pos: pc.st || 0, moving: false });
    this.states = (id) => this.switches.get(id)?.pos || 0;
    this.lastSent = new Map();
    this.modState = new Map();   // module id -> {online, hello, st}
    this.build();
    this.unsubs = [
      bus.subscribe('train/module/+/det', (t, p) => this.onDet(t.split('/')[2], parse(p))),
      bus.subscribe('train/module/+/tag', (t, p) => this.onTag(t.split('/')[2], parse(p))),
      bus.subscribe('train/module/+/servo', (t, p) => this.onServo(t.split('/')[2], parse(p))),
      bus.subscribe('train/module/+/hello', (t, p) => this.onHello(t.split('/')[2], parse(p))),
      bus.subscribe('train/module/+/st', (t, p) => this.mod(t.split('/')[2]).st = parse(p)),
      bus.subscribe('train/module/+/ota', (t, p) => { const m = parse(p); this.mod(t.split('/')[2]).ota = m; if (m.err) this.log(`update ${t.split('/')[2]}: ${m.err}`, 'warn'); }),
      bus.subscribe('train/module/+/online', (t, p) => { this.mod(t.split('/')[2]).online = p === '1'; }),
    ];
    this.timer = setInterval(() => this.update(), 200);
  }

  dispose() { clearInterval(this.timer); this.unsubs.forEach((u) => u()); }
  on(fn) { this.listeners.push(fn); }
  log(msg, level = 'info') { for (const fn of this.listeners) fn({ type: 'log', msg, level }); }
  mod(id) { if (!this.modState.has(id)) this.modState.set(id, {}); return this.modState.get(id); }

  // Build sites, sensors, heads and sections from the layout.
  build() {
    this.sites = [];
    this.sensorMap = new Map();
    this.heads = [];
    this.servoLinks = new Map();   // pieceId -> {mod, i, invert}
    for (const m of this.layout.modules) {
      const id = modId(m), hw = moduleHw(this.track, m);
      hw.sites.forEach((s, si) => {
        const key = `${id}:${si}`;
        this.sites.push({ key, mod: id, si, center: s.center, pair: s.pair, nfc: s.nfc, sensors: s.sensors, on: new Set(), src: null, dst: null });
        s.sensors.forEach((i, w) => this.sensorMap.set(`${id}:${i}`, { key, which: s.pair ? w : null }));
      });
      hw.heads.forEach((h) => this.heads.push({ key: `${id}:${h.chain}:${h.offset}`, mod: id, chain: h.chain, offset: h.offset, head: h.head, aspect: 'R' }));
      (m.servos || []).forEach((sv, i) => this.servoLinks.set(sv.piece, { mod: id, i, invert: !!sv.invert }));
      this.mod(id).pixels = hw.chainPixels;
    }
    this.siteByKey = new Map(this.sites.map((s) => [s.key, s]));
    this.sec = buildSections(this.track, this.sites.map((s) => ({ key: s.key, ...s.center })));
    this.occ = Array(this.sec.count).fill(0);
    this.since = Array(this.sec.count).fill(0);
    this.names = Array.from({ length: this.sec.count }, () => []);
    this.detOn = new Map();
    for (const s of this.sites) {
      const k = `${s.center.id}:${s.center.p}`;
      if (!this.detOn.has(k)) this.detOn.set(k, []);
      this.detOn.get(k).push(s);
    }
    this.headsOn = new Map();
    for (const h of this.heads) {
      const k = `${h.head.at.id}:${h.head.at.p}`;
      if (!this.headsOn.has(k)) this.headsOn.set(k, []);
      this.headsOn.get(k).push(h);
    }
    this.lastSent.clear();
  }

  // ---- occupancy -----------------------------------------------------------
  setOccupied(sec, n, name) {
    if (sec == null || sec < 0) return;
    if (n > 0 && !this.occ[sec]) this.since[sec] = this.now();
    this.occ[sec] = Math.max(0, n);
    this.names[sec] = n > 0 ? Array.from({ length: n }, (_, i) => this.names[sec][i] || name || '?') : [];
  }
  enter(dst, src) {
    if (!this.occ[dst]) this.since[dst] = this.now();
    this.occ[dst]++;
    const name = src != null && this.names[src].length ? this.names[src][0] : '?';
    this.names[dst].push(name);
  }
  leave(src) {
    if (this.occ[src] > 0) this.occ[src]--;
    this.names[src].shift();
  }

  onDet(id, m) {
    const ref = this.sensorMap.get(`${id}:${m.i}`);
    if (!ref) return;
    const site = this.siteByKey.get(ref.key);
    const wasBusy = site.on.size > 0;
    if (m.on) site.on.add(m.i); else site.on.delete(m.i);
    const busy = site.on.size > 0;
    const nb = this.sec.neighbours[site.key];
    if (!wasBusy && busy) {
      let dir = 0;
      if (ref.which !== null) dir = ref.which === 0 ? 1 : -1;
      else {
        const ob = this.occ[nb.before] > 0, oa = this.occ[nb.after] > 0;
        dir = ob && !oa ? 1 : oa && !ob ? -1 : 0;
      }
      if (dir) {
        site.src = dir > 0 ? nb.before : nb.after;
        site.dst = dir > 0 ? nb.after : nb.before;
        this.enter(site.dst, site.src);
      } else {
        site.src = null; site.dst = null;
        for (const s of [nb.before, nb.after]) if (!this.occ[s]) this.setOccupied(s, 1, '?');
        this.log(`site ${site.key}: direction unknown, both sides marked occupied`, 'warn');
      }
      this.update();
    } else if (wasBusy && !busy) {
      if (site.src != null) this.leave(site.src);
      site.src = null;
      this.update();
    }
  }

  onTag(id, m) {
    const site = this.siteByKey.get(`${id}:${m.site}`);
    const train = this.layout.trains.find((t) => t.uid === m.uid);
    const name = train ? train.name : m.uid;
    if (site && site.dst != null && this.names[site.dst].length) this.names[site.dst][this.names[site.dst].length - 1] = name;
    this.log(`${name} seen at ${id} site ${m.site}`);
  }

  // ---- points --------------------------------------------------------------
  setSwitch(pieceId, pos, why = '') {
    const sw = this.switches.get(pieceId);
    if (!sw || sw.moving) return false;
    if (sw.pos === pos) return true;
    const link = this.servoLinks.get(pieceId);
    if (!link) {                      // points with no servo: just record the new state
      sw.pos = pos;
      for (const fn of this.listeners) fn({ type: 'manualSwitch', piece: pieceId, pos });
      return true;
    }
    sw.moving = true; sw.target = pos; sw.started = this.now();
    this.bus.publish(`train/module/${link.mod}/cmd/servo`, { i: link.i, pos: pos ^ (link.invert ? 1 : 0) });
    this.log(`points ${pieceId} → ${pos ? 'diverging' : 'straight'}${why ? ` (${why})` : ''}`);
    return true;
  }

  onServo(id, m) {
    if (!m.done) return;
    for (const [pieceId, link] of this.servoLinks) {
      if (link.mod === id && link.i === m.i) {
        const sw = this.switches.get(pieceId);
        sw.pos = (m.pos ?? 0) ^ (link.invert ? 1 : 0);
        sw.moving = false;
        this.update();
      }
    }
  }

  onHello(id, m) {
    this.mod(id).hello = m;
    // module (re)booted: its signals are dark, resend everything
    for (const k of [...this.lastSent.keys()]) if (k.startsWith(`${id}:`)) this.lastSent.delete(k);
    this.update();
  }

  // ---- signals ---------------------------------------------------------------
  // Walk from a head in its direction. Returns the sections it protects and what is beyond.
  block(h, states = this.states) {
    const r = this.track.route({ ...h.head.at, dir: h.head.dir }, 800, states);
    const sections = new Set(), facing = [];
    let crossed = false, against = false, moving = false, next = null;
    for (let si = 0; si < r.spans.length && !next; si++) {
      const sp = r.spans[si];
      const def = this.track.def(sp.id);
      if (def.isSwitch) {
        const sw = this.switches.get(sp.id);
        if (sw.moving) moving = true;
        const path = def.paths[sp.p];
        const entryK = sp.dir > 0 ? path.from : path.to;
        if (si > 0 && entryK !== 0 && states(sp.id) !== sp.p) against = sp.id;
        if (entryK === 0) facing.push(sp.id);
      }
      const lo = Math.min(sp.s0, sp.s1), hi = Math.max(sp.s0, sp.s1), k = `${sp.id}:${sp.p}`;
      const evs = [];
      for (const s of this.detOn.get(k) || []) if (s.center.s >= lo && s.center.s <= hi) evs.push({ kind: 'det', s: s.center.s, site: s });
      for (const o of this.headsOn.get(k) || []) if (o !== h && o.head.dir === sp.dir && o.head.at.s >= lo && o.head.at.s <= hi) evs.push({ kind: 'sig', s: o.head.at.s, h: o });
      evs.forEach((e) => { e.d = sp.d0 + Math.abs(e.s - sp.s0); });
      evs.sort((a, b) => a.d - b.d);
      for (const e of evs) {
        if (e.d < 0.01) continue;
        if (e.kind === 'det') {
          crossed = true;
          const nb = this.sec.neighbours[e.site.key];
          sections.add(sp.dir > 0 ? nb.after : nb.before);
        } else if (crossed) { next = e.h; break; }
      }
    }
    return { sections, against, moving, next, dead: !next && r.end === 'dead', facing };
  }

  update() {
    const now = this.now();
    for (const [id, sw] of this.switches) {
      if (sw.moving && now - sw.started > SERVO_TIMEOUT) { sw.moving = false; this.log(`points ${id}: servo did not confirm`, 'warn'); }
    }
    // pass 1: red/proceed
    for (const h of this.heads) {
      const b = this.block(h);
      h.blk = b;
      h.occupied = [...b.sections].some((s) => this.occ[s] > 0);
      h.red = b.against || b.moving || h.occupied;
      h.approach = this.sec.sectionAt(h.head.at.id, h.head.at.p, h.head.at.s);
    }
    // pass 2: caution if the next signal is red or the line ends
    for (const h of this.heads) {
      let a = this.hold || h.red ? 'R' : h.blk.dead || (h.blk.next && h.blk.next.red) ? 'A' : 'G';
      if (h.head.lights === 2 && a === 'A') a = 'G';
      h.aspect = a;
    }
    if (this.autoRoute && !this.hold) this.route();
    this.sendPixels();
    for (const fn of this.listeners) fn({ type: 'update' });
  }

  // Set points for trains waiting at red signals, oldest first.
  route() {
    const waiting = this.heads
      .filter((h) => h.red && this.occ[h.approach] > 0)
      .sort((a, b) => this.since[a.approach] - this.since[b.approach]);
    const claimed = new Set();
    for (const h of waiting) {
      const b = h.blk;
      const free = (id) => {
        const sw = this.switches.get(id);
        const sec = this.sec.sectionAt(id, 0, 1);
        return sw && !sw.moving && !claimed.has(id) && !this.occ[sec];
      };
      if (b.against) {
        if (free(b.against)) {
          const def = this.track.def(b.against);
          const needed = this.track.route({ ...h.head.at, dir: h.head.dir }, 800, this.states).spans.find((sp) => sp.id === b.against).p;
          void def;
          if (this.setSwitch(b.against, needed, `route for signal ${h.key}`)) claimed.add(b.against);
        }
        claimed.add(b.against);
        continue;
      }
      if (h.occupied && !b.moving) {
        for (const sid of b.facing) {
          if (!free(sid)) continue;
          const alt = 1 - this.states(sid);
          const st = (id) => (id === sid ? alt : this.states(id));
          const ab = this.block(h, st);
          if (!ab.against && ![...ab.sections].some((s) => this.occ[s] > 0)) {
            if (this.setSwitch(sid, alt, `alternative route for ${h.key}`)) claimed.add(sid);
            break;
          }
        }
      }
    }
  }

  sendPixels() {
    const byChain = new Map();
    for (const h of this.heads) {
      const k = `${h.mod}:${h.chain}`;
      if (!byChain.has(k)) byChain.set(k, Array((this.mod(h.mod).pixels || [])[h.chain] || 0).fill('000000'));
      const arr = byChain.get(k);
      const order = h.head.lights === 2 ? ['R', 'G'] : ['R', 'A', 'G'];
      order.forEach((lamp, i) => { arr[h.offset + i] = lamp === h.aspect ? COLOURS[lamp] : '000000'; });
    }
    for (const [k, arr] of byChain) {
      const sig = arr.join(',');
      if (this.lastSent.get(k) === sig) continue;
      this.lastSent.set(k, sig);
      const [mod, c] = k.split(':');
      this.bus.publish(`train/module/${mod}/cmd/px`, { c: +c, p: arr });
    }
  }
}
