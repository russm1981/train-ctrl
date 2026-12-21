// Simulation: virtual trains on the designed track, and virtual modules that behave like the
// real firmware + bridge + Pi relay (same MQTT topics and payloads).
import { PIECES, servoPosFor } from './pieces.js';
import { moduleHw, modId } from './hw.js';
import { parse } from './bus.js';

export const CAR_LEN = 24;      // studs
export const CAR_GAP = 2;
const ACCEL = 14, DECEL = 22;   // studs/s^2

export const trainLength = (cars) => cars * CAR_LEN + (cars - 1) * CAR_GAP;

// ---------------------------------------------------------------------------
export const hubAddr = (cfg, sim) => cfg.hub || (sim ? `sim-${cfg.uid}` : '');
export const tagOf = (cfg, sim) => cfg.tag || (sim ? `SIM${String(cfg.uid).toUpperCase()}` : '');
const STALL = 15;          // % power below which a LEGO train motor doesn't move the train

export class SimWorld {
  constructor(track, layout) {
    this.track = track;
    this.layout = layout;
    this.switches = new Map();
    for (const pc of layout.pieces) if (PIECES[pc.t].isSwitch) this.switches.set(pc.id, pc.st || 0);
    this.states = (id) => this.switches.get(id) || 0;
    this.spotPos = new Map();   // "pieceId:spot" -> 0/1, where each servo actually is
    this.crossings = new Map(layout.pieces.filter((pc) => pc.t === 'LX').map((pc) => [`lx${pc.id}`, 0]));   // 0 open, 1 barriers down
    this.trains = [];
    this.modules = [];
    this.time = 0;
    this.listeners = [];
    this.spareHubs = ['sim-hub-a1', 'sim-hub-b2', 'sim-hub-c3'];
  }
  on(fn) { this.listeners.push(fn); }
  // A servo has reached a new position: move the barrier, or work out where the points now lie.
  servoMoved(pc, spot, pos) {
    this.spotPos.set(`${pc.id}:${spot}`, pos);
    if (pc.t === 'LX') {
      const all = (PIECES.LX.servos || []).map((_, i) => this.spotPos.get(`${pc.id}:${i}`));
      this.crossings.set(`lx${pc.id}`, all.some((v) => v === 1) ? 1 : 0);
      return;
    }
    const d = PIECES[pc.t];
    if (!d.isSwitch) return;
    const linked = new Set(this.modules.flatMap((m) => (m.mod.servos || []).filter((s) => s.piece === pc.id).map((s) => s.spot || 0)));
    for (let st = 0; st < d.nStates; st++) {
      if ([...linked].every((i) => (this.spotPos.get(`${pc.id}:${i}`) ?? servoPosFor(d, i, this.states(pc.id))) === servoPosFor(d, i, st))) { this.switches.set(pc.id, st); return; }
    }
  }

  emit(ev) { for (const fn of this.listeners) fn(ev); }

  // Simulated Powered Up hubs on the same topics as the Pi's hub service.
  attachBus(bus) {
    this.bus = bus;
    bus.subscribe('train/hub/+/cmd/power', (t, p) => {
      const addr = t.split('/')[2], m = parse(p);
      for (const tr of this.trains) if (hubAddr(tr.cfg, true) === addr) { tr.power = +m.p || 0; tr.cmdAt = this.time; }
    });
    bus.subscribe('train/hubs/cmd/scan', () => {
      const used = new Set(this.layout.trains.map((t) => t.hub));
      setTimeout(() => {
        for (const a of this.spareHubs.filter((h) => !used.has(h))) {
          bus.publish('train/hubs/found', { addr: a, name: 'Train Hub', kind: 'City hub 88009', rssi: -60 - Math.round(Math.random() * 20) });
        }
      }, 900);
    });
  }

  addTrain(cfg) {
    const t = new SimTrain(this, cfg);
    this.trains.push(t);
    return t;
  }
  removeTrain(t) { this.trains = this.trains.filter((x) => x !== t); }

  // Signal heads, with the aspect actually lit on the (simulated) module.
  signalsOn(id, p) {
    const out = [];
    for (const m of this.modules) for (const h of m.hw.heads) {
      if (h.head.at.id === id && h.head.at.p === p) {
        const key = `${m.id}:${h.chain}:${h.offset}`, a = m.aspectOf(h);
        out.push({ s: h.head.at.s, dir: h.head.dir, aspect: a, key, redFor: this.redFor(key, a) });
      }
    }
    return out;
  }

  // How long a head has shown red (or dark). A signal that drops to red as a train's nose reaches it
  // (its detector is at the post) has not been passed at danger: a driver could not have stopped.
  redFor(key, a) {
    this.redAt ||= new Map();
    const red = a === 'R' || a === 'X';
    if (!red) { this.redAt.delete(key); return 0; }
    if (!this.redAt.has(key)) this.redAt.set(key, this.time);
    return this.time - this.redAt.get(key);
  }

  covered(pos) {
    for (const t of this.trains) if (t.covers(pos)) return true;
    return false;
  }

  tagNear(pos, r = 3) {
    const q = this.track.pose(pos);
    for (const t of this.trains) {
      const g = t.tagPose();
      if (g && Math.hypot(g.x - q.x, g.y - q.y) < r) return tagOf(t.cfg, true);
    }
    return null;
  }

  step(dt) {
    this.time += dt;
    for (const t of this.trains) t.step(dt);
    this.checkCollisions();
    for (const m of this.modules) m.tick(this.time);
    for (const m of this.modules) for (const h of m.hw.heads) this.redFor(`${m.id}:${h.chain}:${h.offset}`, m.aspectOf(h));
    if (this.bus && this.time - (this.lastHubSt || -99) > 10) {
      this.lastHubSt = this.time;
      for (const t of this.trains) this.bus.publish(`train/hub/${hubAddr(t.cfg, true)}/state`, { connected: 1, bat: Math.round(t.bat), rssi: -58 }, true);
    }
  }

  checkCollisions() {
    for (let i = 0; i < this.trains.length; i++) for (let j = i + 1; j < this.trains.length; j++) {
      const a = this.trains[i], b = this.trains[j];
      if (a.crashed && b.crashed) continue;
      for (const p of a._cars.flat()) for (const q of b._cars.flat()) {
        if (p.id === q.id && p.p === q.p && p.lo < q.hi && q.lo < p.hi) {
          a.crashed = b.crashed = true; a.v = b.v = 0;
          this.emit({ type: 'collision', a: a.cfg.name, b: b.cfg.name });
          return;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// A train as the hub drives it: power in, motion out. It does not look at signals itself.
export class SimTrain {
  constructor(world, cfg) {
    this.world = world;
    this.cfg = cfg;
    this.len = trainLength(cfg.cars || 3);
    this.v = 0;
    this.power = 0;
    this.cmdAt = 0;
    this.fwd = 1;                  // +1: head of the history is the loco's front
    this.bat = 85 + Math.random() * 10;
    this.bias = 0.92 + Math.random() * 0.16;    // real top speed differs from the nominal one
    this.crashed = false;
    this.placeAt({ ...(cfg.at || { id: world.layout.pieces[0].id, p: 0, s: 1 }), dir: cfg.dir || 1 });
  }

  get track() { return this.world.track; }
  get status() {
    if (this.crashed) return 'collided';
    if (Math.abs(this.power) < STALL) return this.v > 0.5 ? 'braking' : 'stopped';
    return 'moving';
  }

  placeAt(head) {
    this.head = { ...head };
    const back = this.track.route({ ...head, dir: -head.dir }, this.len + 4, this.world.states);
    this.hist = back.spans.map((sp) => ({ id: sp.id, p: sp.p, dir: -sp.dir, a: sp.s1, b: sp.s0 }));
    this._cars = this.carRanges();
  }

  carRanges() {
    const cars = [];
    const n = this.cfg.cars || 3;
    for (let c = 0; c < n; c++) {
      const d0 = c * (CAR_LEN + CAR_GAP), d1 = d0 + CAR_LEN;
      const ranges = [];
      let cum = 0;
      for (const h of this.hist) {
        const L = Math.abs(h.b - h.a);
        const lo = Math.max(d0, cum), hi = Math.min(d1, cum + L);
        if (hi > lo) {
          const sA = h.b - h.dir * (lo - cum), sB = h.b - h.dir * (hi - cum);
          ranges.push({ id: h.id, p: h.p, lo: Math.min(sA, sB), hi: Math.max(sA, sB) });
        }
        cum += L;
        if (cum >= d1) break;
      }
      cars.push(ranges);
    }
    return cars;
  }

  covers(pos) {
    for (const car of this._cars || []) for (const r of car) {
      if (r.id === pos.id && r.p === pos.p && pos.s >= r.lo - 0.5 && pos.s <= r.hi + 0.5) return true;
    }
    return false;
  }

  // the NFC tag sits under the middle of the loco
  tagPose() { return this.poseAtDist(this.fwd > 0 ? CAR_LEN / 2 : this.len - CAR_LEN / 2); }

  poseAtDist(d) {
    let cum = 0;
    for (const h of this.hist) {
      const L = Math.abs(h.b - h.a);
      if (d <= cum + L) return this.track.pose({ id: h.id, p: h.p, s: h.b - h.dir * (d - cum) });
      cum += L;
    }
    return null;
  }

  // Polylines for drawing, one per car; index of the loco car.
  carPolylines() {
    const out = [];
    const n = this.cfg.cars || 3;
    for (let c = 0; c < n; c++) {
      const d0 = c * (CAR_LEN + CAR_GAP), pts = [];
      for (let d = d0; d <= d0 + CAR_LEN + 0.01; d += 3) {
        const q = this.poseAtDist(Math.min(d, d0 + CAR_LEN));
        if (q) pts.push(q);
      }
      out.push(pts);
    }
    return out;
  }
  get locoIndex() { return this.fwd > 0 ? 0 : (this.cfg.cars || 3) - 1; }

  step(dt) {
    const t = this.world.time;
    // like the Pi's hub service: no command for 5 s means the controller has gone, so stop
    if (t - this.cmdAt > 5) this.power = 0;
    const inv = this.cfg.invert ? -1 : 1;
    const p = this.power * inv;
    const want = Math.sign(p);
    if (want && want !== this.fwd && this.v < 0.05) { this.reverse(); this.fwd = want; }
    let target = Math.abs(p) < STALL || this.crashed ? 0 : (Math.abs(p) / 100) * (this.cfg.speed || 34) * this.bias;
    if (want && want !== this.fwd) target = 0;
    if (target > this.v) this.v = Math.min(target, this.v + ACCEL * dt);
    else this.v = Math.max(target, this.v - DECEL * dt);
    this.bat = Math.max(1, this.bat - this.v * dt * 0.0004);
    this.advance(this.v * dt);
    this._cars = this.carRanges();
  }

  advance(dist) {
    while (dist > 1e-6) {
      const len = this.track.pathLen(this.head.id, this.head.p);
      const end = this.head.dir > 0 ? len : 0;
      const room = Math.abs(end - this.head.s);
      const step = Math.min(dist, room);
      this.checkSignals(this.head.s, this.head.s + this.head.dir * step);
      if (dist <= room) {
        this.head.s += this.head.dir * dist;
        this.hist[0].b = this.head.s;
        break;
      }
      this.head.s = end;
      this.hist[0].b = end;
      dist -= room;
      const path = this.track.def(this.head.id).paths[this.head.p];
      const outK = this.head.dir > 0 ? path.to : path.from;
      const l = this.track.linked(this.head.id, outK);
      const nx = l && this.track.enter(l.id, l.k, this.world.states);
      if (!nx) {
        if (this.v > 3) this.world.emit({ type: 'buffer', train: this.cfg.name });
        this.v = 0;
        break;
      }
      const ld = this.track.def(l.id);
      if (ld.isSwitch && !ld.facing[l.k] && this.world.states(l.id) !== ld.pathState[nx.p]) {
        this.world.switches.set(l.id, ld.pathState[nx.p]);   // trailed through: points pushed over
        this.world.emit({ type: 'trailed', piece: l.id, train: this.cfg.name });
      }
      this.head = { id: nx.id, p: nx.p, s: nx.s, dir: nx.dir };
      this.hist.unshift({ id: nx.id, p: nx.p, dir: nx.dir, a: nx.s, b: nx.s });
    }
    let cum = 0, keep = 0;
    for (const h of this.hist) { keep++; cum += Math.abs(h.b - h.a); if (cum > this.len + 2) break; }
    this.hist.length = keep;
  }

  // Report passing a signal at red (SPAD), as a safety check on the controller.
  checkSignals(s0, s1) {
    if (Math.abs(s1 - s0) < 1e-9) return;
    const lo = Math.min(s0, s1), hi = Math.max(s0, s1);
    for (const g of this.world.signalsOn(this.head.id, this.head.p)) {
      if (g.dir === this.head.dir && g.s > lo && g.s <= hi && (g.aspect === 'R' || g.aspect === 'X') && g.redFor > 0.5) {
        this.world.emit({ type: 'spad', train: this.cfg.name, signal: g.key });
      }
    }
  }

  reverse() {
    const tail = this.hist[this.hist.length - 1];
    let cum = 0;
    for (const h of this.hist) cum += Math.abs(h.b - h.a);
    const excess = Math.max(0, cum - this.len);
    const s = tail.a + tail.dir * excess;
    this.placeAt({ id: tail.id, p: tail.p, s, dir: -tail.dir });
    this.v = 0;
  }
}

// ---------------------------------------------------------------------------
// A virtual module. Publishes exactly what the Pi relay publishes for a real one.
export class SimModule {
  constructor(world, bus, mod) {
    this.world = world;
    this.bus = bus;
    this.mod = mod;
    this.id = modId(mod);
    this.hw = moduleHw(world.track, mod);
    this.fw = '0.1.0';
    this.pixels = this.hw.chainPixels.map((n) => Array(n).fill(0));
    this.sens = this.hw.sensors.map(() => ({ occ: false, lastOn: 0, onAt: 0 }));
    this.pairs = this.hw.sites.map(() => ({ first: -1 }));
    this.nfc = { armed: false, clearSince: 0, seen: new Set() };
    this.servoQueue = [];
    this.servoBusy = null;
    this.servoPos = (mod.servos || []).map(() => 0);
    this.bat = 92 + Math.random() * 6;
    this.lastSt = -99;
    this.offlineUntil = 0;
    this.identUntil = 0;
    this.unsub = bus.subscribe(`train/module/${this.id}/cmd/+`, (t, p) => this.onCmd(t.split('/').pop(), parse(p)));
    this.announce();
  }

  dispose() { this.unsub(); }
  pub(sub, payload, retain = false) { this.bus.publish(`train/module/${this.id}/${sub}`, payload, retain); }

  announce() {
    this.pub('online', '1', true);
    this.pub('hello', { fw: this.fw, ir: this.hw.sensors.length, ch: this.hw.chainPixels, sv: 2, nfc: this.hw.nfcSite >= 0 ? 1 : 0, pca: 0, rssi_bridge: -55 }, true);
  }

  // Aspect lit on a head: which lamp is on. Lamps are listed top to bottom.
  aspectOf(h) {
    if (this.world.time < this.offlineUntil) return 'X';
    const px = this.pixels[h.chain] || [];
    const order = h.head.lights === 2 ? ['R', 'G'] : ['R', 'A', 'G'];
    for (let i = 0; i < order.length; i++) if (px[h.offset + i]) return order[i];
    return 'X';
  }
  // Colour a pixel shows right now, including flashing.
  pixelNow(chain, i) {
    const v = (this.pixels[chain] || [])[i] || 0;
    if (!v || !this.flash?.[chain]?.has(i)) return v;
    return Math.floor((this.world.time * 1000) / (this.per?.[chain] || 500)) % 2 ? 0 : v;
  }

  onCmd(t, m) {
    if (this.world.time < this.offlineUntil) return;          // updating: deaf
    if (t === 'px') {
      const c = m.c || 0, o = m.o || 0, px = this.pixels[c];
      if (!px) return;
      (m.p || []).forEach((hex, i) => { if (o + i < px.length) px[o + i] = parseInt(hex, 16) || 0; });
      this.flash ||= [new Set(), new Set()];
      const n = (m.p || []).length;
      for (let k = o; k < o + n; k++) this.flash[c].delete(k);
      for (const k of m.fl || []) this.flash[c].add(k);
      this.per ||= [500, 500];
      this.per[c] = m.per || 500;
    } else if (t === 'servo') {
      if (m.i >= this.servoPos.length) return;
      this.servoQueue = this.servoQueue.filter((q) => q.i !== m.i);
      this.servoQueue.push({ i: m.i, pos: m.pos ? 1 : 0 });
    } else if (t === 'cfg') {
      this.pub('cfg', { ok: 1, reboot: m.set && (m.set.ir || m.set.chain || m.set.nfc) ? 1 : 0 });
    } else if (t === 'ident') {
      this.identUntil = this.world.time + (m.ms || 5000) / 1000;
    } else if (t === 'reboot') {
      this.pixels = this.pixels.map((a) => a.map(() => 0));
      setTimeout(() => this.announce(), 400);
    } else if (t === 'ota') {
      // Real modules leave the radio, fetch the image over Wi-Fi and reboot.
      this.offlineUntil = this.world.time + 8;
      this.pixels = this.pixels.map((a) => a.map(() => 0));
      this.pendingFw = m.version || m.v || '0.2.0';
      this.pub('ota', { started: 1, v: this.pendingFw });
    }
  }

  tick(t) {
    if (this.pendingFw && t >= this.offlineUntil) {
      this.fw = this.pendingFw;
      this.pendingFw = null;
      this.announce();
      this.pub('ota', { ok: 1, fw: this.fw });
    }
    if (t < this.offlineUntil) return;
    const clearMs = 0.25;

    // IR sensors with the same 250 ms clear filter as the firmware
    this.hw.sensors.forEach((s, i) => {
      const st = this.sens[i];
      const raw = this.world.covered(s.pos);
      if (raw) {
        st.lastOn = t;
        if (!st.occ) { st.occ = true; st.onAt = t; this.det(i, true, t); }
      } else if (st.occ && t - st.lastOn > clearMs) {
        st.occ = false;
        st.offAt = st.lastOn;
        this.det(i, false, t);
      }
    });

    // NFC: armed while the reader's site is occupied, disarmed 1 s after it clears
    if (this.hw.nfcSite >= 0) {
      const site = this.hw.sites[this.hw.nfcSite];
      const busy = site.sensors.some((i) => this.sens[i].occ);
      if (busy) { this.nfc.armed = true; this.nfc.clearSince = 0; }
      else if (this.nfc.armed) {
        this.nfc.clearSince ||= t;
        if (t - this.nfc.clearSince > 1) { this.nfc.armed = false; this.nfc.seen.clear(); }
      }
      if (this.nfc.armed) {
        const uid = this.world.tagNear(site.center, 5);
        if (uid && !this.nfc.seen.has(uid)) {
          this.nfc.seen.add(uid);
          this.pub('tag', { site: this.hw.nfcSite, uid });
          this.pub(`site/${this.hw.nfcSite}/tag`, uid);
        }
      }
    }

    // Servos: one at a time, ~0.8 s travel then 0.3 s hold
    if (!this.servoBusy && this.servoQueue.length) {
      const q = this.servoQueue.shift();
      this.servoBusy = { ...q, start: t, flipped: false };
    }
    if (this.servoBusy) {
      const b = this.servoBusy;
      const travel = this.servoPos[b.i] === b.pos ? 0.05 : 0.8;
      if (!b.flipped && t - b.start >= travel) {
        b.flipped = true;
        this.servoPos[b.i] = b.pos;
        const link = this.mod.servos[b.i];
        const pc = link && this.world.track.piece(link.piece);
        if (pc) this.world.servoMoved(pc, link.spot || 0, b.pos ^ (link.invert ? 1 : 0));
      }
      if (t - b.start >= travel + 0.3) {
        this.pub('servo', { i: b.i, pos: b.pos, done: 1 });
        this.pub(`servo/${b.i}/state`, String(b.pos), true);
        this.servoBusy = null;
      }
    }

    if (t - this.lastSt >= 10) {
      this.lastSt = t;
      this.bat = Math.max(5, this.bat - 0.05);
      this.pub('st', { bat: Math.round(this.bat), mv: Math.round(3500 + this.bat * 7), up: Math.round(t), rssi: -52, v5: 1, rssi_bridge: -55 }, true);
    }
  }

  det(i, on, t) {
    this.pub('det', { i, on: on ? 1 : 0, ms: Math.round(t * 1000) });
    this.pub(`sensor/${i}`, on ? 'ON' : 'OFF', true);
    // pair logic, as in detection.cpp
    const siteIdx = this.hw.sensors[i].site, site = this.hw.sites[siteIdx];
    if (!site.pair) return;
    const which = site.sensors.indexOf(i), ps = this.pairs[siteIdx];
    if (on) {
      if (ps.first < 0) { ps.first = which; ps.t1 = t; ps.got2 = false; ps.firstClear = 0; }
      else if (which !== ps.first && !ps.got2) { ps.got2 = true; ps.t2 = t; }
    } else if (ps.first >= 0) {
      if (which === ps.first && !ps.firstClear) ps.firstClear = this.sens[i].offAt;
      if (site.sensors.every((k) => !this.sens[k].occ)) {
        let msg = { site: siteIdx, dir: 0, v: 0, len: 0 };
        if (ps.got2 && ps.t2 > ps.t1) {
          const v = (site.spacing || 8) * 8 / (ps.t2 - ps.t1);   // mm/s
          msg = { site: siteIdx, dir: ps.first === 0 ? 1 : -1, v: Math.round(v), len: Math.round(v * ((ps.firstClear || t) - ps.t1)) };
        }
        this.pub('pass', msg);
        this.pub(`site/${siteIdx}/pass`, msg);
        ps.first = -1;
      }
    }
  }
}
