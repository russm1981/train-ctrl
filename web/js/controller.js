// Layout controller: works out where trains are from sensor messages, sets signal aspects,
// drives points, and routes waiting trains. It only uses MQTT messages, so the same code
// runs against the simulation and against real modules.
import { PIECES, servoPosFor, stateName } from './pieces.js';
import { buildSections, platformGroups } from './layout.js';
import { moduleHw, modId } from './hw.js';
import { parse } from './bus.js';
import { hubAddr, tagOf, trainLength } from './sim.js';

const COLOURS = { R: 'FF0000', A: 'FF7A00', G: '00E040', X: '000000' };
const SERVO_TIMEOUT = 4;   // s
// Train motion model the controller assumes when estimating positions (studs, s).
const ACCEL = 14, DECEL = 33, PLAN_DECEL = 11;
const MIN_POWER = 22;      // % power that reliably moves a LEGO train
const DEFAULT_CAL = 36;    // studs/s at 100% power until measured at a sensor pair
const XING_APPROACH = 70;  // studs: close a level crossing when a train is this close
// The estimate drifts between sensors (speed calibration is never exact), so a train stops short
// of a red signal by a margin that grows with the distance since its position was last confirmed.
const DRIFT = 0.14, MAX_MARGIN = 45;
const DRIFT_NEW = 0.25;   // until a train's speed has been measured, its estimate may be out by a quarter

export class Controller {
  constructor(bus, track, layout, opts = {}) {
    this.bus = bus;
    this.track = track;
    this.layout = layout;
    this.now = opts.clock || (() => performance.now() / 1000);
    // How much the system runs (Setup tab):
    //   auto   it drives the trains, sets points, works signals and crossings
    //   semi   people drive; trains are still held at red, blocks go red, crossings work themselves
    //   manual people drive and set everything: signals, points and crossings
    this.opMode = layout.settings?.opMode || 'auto';
    this.autoRoute = this.opMode === 'auto';
    this.hold = !!opts.hold;    // all signals red until the operator has marked where trains are
    this.sim = !!opts.sim;
    this.hubs = new Map();      // hub address -> last state
    this.found = new Map();     // hubs seen by the last scan
    this.tags = [];             // recent tag reads, for pairing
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
      bus.subscribe('train/module/+/pass', (t, p) => this.onPass(t.split('/')[2], parse(p))),
      bus.subscribe('train/module/+/servo', (t, p) => this.onServo(t.split('/')[2], parse(p))),
      bus.subscribe('train/module/+/hello', (t, p) => this.onHello(t.split('/')[2], parse(p))),
      bus.subscribe('train/module/+/st', (t, p) => this.mod(t.split('/')[2]).st = parse(p)),
      bus.subscribe('train/module/+/ota', (t, p) => { const m = parse(p); this.mod(t.split('/')[2]).ota = m; if (m.err) this.log(`update ${t.split('/')[2]}: ${m.err}`, 'warn'); }),
      bus.subscribe('train/module/+/online', (t, p) => { this.mod(t.split('/')[2]).online = p === '1'; }),
      bus.subscribe('train/hub/+/state', (t, p) => this.hubs.set(t.split('/')[2], parse(p))),
      bus.subscribe('train/hubs/found', (t, p) => { const h = parse(p); this.found.set(h.addr, { ...h, at: this.now() }); this.emitUpdate(); }),
    ];
    this.lastTick = this.now();
    this.timer = setInterval(() => this.update(), 200);
  }

  dispose() {
    clearInterval(this.timer);
    this.unsubs.forEach((u) => u());
    for (const st of this.trains.values()) this.sendPower(st, 0, true);
  }
  emitUpdate() { for (const fn of this.listeners) fn({ type: 'update' }); }
  on(fn) { this.listeners.push(fn); }
  log(msg, level = 'info') { for (const fn of this.listeners) fn({ type: 'log', msg, level }); }
  mod(id) { if (!this.modState.has(id)) this.modState.set(id, {}); return this.modState.get(id); }

  // Build sites, sensors, heads and sections from the layout.
  build() {
    this.sites = [];
    this.sensorMap = new Map();
    this.heads = [];
    this.servoLinks = new Map();   // pieceId -> [{mod, i, invert, spot}], one per servo on the piece
    this.xingServos = new Map();   // crossing uid -> [{mod, i, invert}]
    this.xlights = [];             // {mod, chain, offset, xing}
    for (const m of this.layout.modules) {
      const id = modId(m), hw = moduleHw(this.track, m);
      hw.xlights.forEach((x) => this.xlights.push({ mod: id, ...x }));
      hw.sites.forEach((s, si) => {
        const key = `${id}:${si}`;
        this.sites.push({ key, mod: id, si, center: s.center, pair: s.pair, half: s.pair ? s.spacing / 2 : 0, nfc: s.nfc, sensors: s.sensors, on: new Set(), src: null, dst: null });
        s.sensors.forEach((i, w) => this.sensorMap.set(`${id}:${i}`, { key, which: s.pair ? w : null }));
      });
      hw.heads.forEach((h) => this.heads.push({ key: `${id}:${h.chain}:${h.offset}`, mod: id, chain: h.chain, offset: h.offset, head: h.head, aspect: 'R' }));
      (m.servos || []).forEach((sv, i) => {
        const link = { mod: id, i, invert: !!sv.invert, spot: sv.spot || 0 };
        const pc = this.track.piece(sv.piece);
        if (!pc) return;
        if (pc.t === 'LX') { const k = `lx${pc.id}`; if (!this.xingServos.has(k)) this.xingServos.set(k, []); this.xingServos.get(k).push(link); }
        else { if (!this.servoLinks.has(sv.piece)) this.servoLinks.set(sv.piece, []); this.servoLinks.get(sv.piece).push(link); }
      });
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

    // stations: platforms indexed by the path their centre is on
    // platforms: built from the platform pieces; each has a stopping point for each direction
    this.platforms = new Map();
    this.platOn = new Map();
    const dwellOf = (name) => (this.layout.stations || []).find((s) => s.name === name)?.dwell ?? 8;
    for (const g of platformGroups(this.track, this.layout.platformSegs || [])) {
      const pl = { uid: g.uid, station: g.station, dwell: dwellOf(g.station), len: g.len };
      this.platforms.set(pl.uid, pl);
      for (const st of g.stops) {
        const k = `${st.id}:${st.p}`;
        if (!this.platOn.has(k)) this.platOn.set(k, []);
        this.platOn.get(k).push({ pl, s: st.s, dir: st.dir });
      }
    }
    // level crossings
    this.xings = new Map();
    for (const pc of this.layout.pieces) {
      if (pc.t === 'LX') this.xings.set(`lx${pc.id}`, { cfg: { uid: `lx${pc.id}`, name: pc.name || '', at: { id: pc.id, p: 0, s: 8 } }, closed: false, since: 0 });
    }
    // trains
    const old = this.trains || new Map();
    this.trains = new Map();
    for (const cfg of this.layout.trains) {
      const prev = old.get(cfg.uid);
      this.trains.set(cfg.uid, prev ? { ...prev, cfg } : {
        cfg, pos: null, fwd: 1, v: 0, power: 0, throttle: 0, mode: this.opMode === 'auto' ? (cfg.mode || 'auto') : 'manual',
        cal: cfg.cal || DEFAULT_CAL, sent: null, sentAt: -99, dwellUntil: 0, served: null, waitAt: null, status: 'not on the track',
      });
    }
  }

  // ---- occupancy -----------------------------------------------------------
  setOccupied(sec, n, name) {
    if (sec == null || sec < 0) return;
    if (n > 0 && !this.occ[sec]) this.since[sec] = this.now();
    this.occ[sec] = Math.max(0, n);
    this.names[sec] = n > 0 ? Array.from({ length: n }, (_, i) => this.names[sec][i] || name || '?') : [];
  }
  enter(dst, src, name) {
    if (!this.occ[dst]) this.since[dst] = this.now();
    this.occ[dst]++;
    name ||= src != null && this.names[src].length ? this.names[src][0] : '?';
    this.names[dst].push(name);
  }
  leave(src, name) {
    if (this.occ[src] > 0) this.occ[src]--;
    const i = name ? this.names[src].indexOf(name) : -1;
    this.names[src].splice(i >= 0 ? i : 0, 1);
  }

  onDet(id, m) {
    const ref = this.sensorMap.get(`${id}:${m.i}`);
    if (!ref) return;
    const site = this.siteByKey.get(ref.key);
    const wasBusy = site.on.size > 0;
    if (m.on) site.on.add(m.i); else site.on.delete(m.i);
    const busy = site.on.size > 0;
    if (site.covered && this.now() - site.coveredAt > 3 && !wasBusy) { site.covered = false; site.coverSrc = null; }   // the train has moved off it
    if (site.covered) {
      if (!busy && wasBusy) {
        // the placed train's tail has cleared this sensor: it has left the section behind it
        site.covered = false;
        if (site.coverSrc != null && this.occ[site.coverSrc] > 0) this.leave(site.coverSrc, site.coverName);
        site.coverSrc = null;
        this.update();
      }
      return;
    }
    const nb = this.sec.neighbours[site.key];
    if (!wasBusy && busy && site.gapOf) {
      // the sensor went dark under a train (a gap between its cars): if that train is still over it,
      // this is its next car, not a new arrival
      const st = this.trainByName(site.gapOf);
      site.gapOf = null;
      if (st && this.bodyOver(st, site, 0)) return;
      if (site.src != null) this.leave(site.src, site.train);   // it had gone after all
      site.src = null;
    }
    if (!wasBusy && busy) {
      let dir = 0;
      if (ref.which !== null) dir = ref.which === 0 ? 1 : -1;
      else {
        const ob = this.occ[nb.before] > 0, oa = this.occ[nb.after] > 0;
        dir = ob && !oa ? 1 : oa && !ob ? -1 : 0;
      }
      const tr = this.identify(site, dir);
      if (tr && !dir) dir = tr.siteDir;
      if (tr) {
        this.sync(tr.st, site, tr.siteDir);
        // remember whether it arrived at a steady speed: only then is the measured speed useful
        const s = tr.st;
        site.steady = Math.abs(s.power) >= 25 && this.now() - (s.powerSince || 0) >= 4 && Math.abs(s.v - (Math.abs(s.power) / 100) * s.cal) < 0.5;
        site.steadyPower = s.power;
      } else site.steady = false;
      if (dir) {
        site.src = dir > 0 ? nb.before : nb.after;
        site.dst = dir > 0 ? nb.after : nb.before;
        site.train = tr?.st.cfg.name || null;
        this.enter(site.dst, site.src, site.train);
      } else {
        site.src = null; site.dst = null;
        for (const s of [nb.before, nb.after]) if (!this.occ[s]) this.setOccupied(s, 1, '?');
        this.log(`site ${site.key}: direction unknown, both sides marked occupied`, 'warn');
      }
      this.update();
    } else if (wasBusy && !busy) {
      // a gap between cars, with more of the same train still to pass: wait for its tail
      const st = site.train && this.trainByName(site.train);
      if (st && this.bodyOver(st, site, 6)) { site.gapOf = site.train; return; }
      if (site.src != null) this.leave(site.src, site.train);
      site.src = null;
      this.update();
    }
  }

  trainByName(name) { for (const st of this.trains.values()) if (st.cfg.name === name) return st; return null; }

  // Is this train's estimated body over the sensor, with more than `spare` studs of it still to pass?
  bodyOver(st, site, spare) {
    if (!st.pos) return false;
    const len = trainLength(st.cfg.cars || 3);
    const r = this.track.route({ ...st.pos, dir: -st.pos.dir }, len, this.states);
    for (const sp of r.spans) {
      if (sp.id !== site.center.id || sp.p !== site.center.p) continue;
      const lo = Math.min(sp.s0, sp.s1), hi = Math.max(sp.s0, sp.s1);
      if (site.center.s < lo || site.center.s > hi) continue;
      const d = sp.d0 + Math.abs(site.center.s - sp.s0);   // from the head back to the sensor
      return d > 2 && d < len - spare;
    }
    return false;
  }

  onTag(id, m) {
    this.tags.push({ uid: m.uid, at: this.now(), where: `${id} site ${m.site + 1}` });
    if (this.tags.length > 20) this.tags.shift();
    const site = this.siteByKey.get(`${id}:${m.site}`);
    const train = this.layout.trains.find((t) => tagOf(t, this.sim) === m.uid);
    if (!train) { this.log(`unknown NFC tag ${m.uid} at ${id} site ${m.site + 1}`, 'warn'); this.emitUpdate(); return; }
    const name = train.name;
    if (site && site.dst != null && this.names[site.dst].length && site.train !== name) {
      const was = site.train;
      this.names[site.dst][this.names[site.dst].length - 1] = name;
      site.train = name;
      const st = this.trains.get(train.uid);
      if (st && site.dir) this.sync(st, site, site.dir);
      if (was && was !== name) this.log(`${name} identified at ${id} (had guessed ${was})`);
    }
  }

  // ---- trains ---------------------------------------------------------------
  // Which train just reached this site? The one whose estimated position is closest behind it.
  identify(site, knownDir) {
    let best = null;
    for (const st of this.trains.values()) {
      if (!st.pos) continue;
      const r = this.track.route(st.pos, 90, this.states);
      for (const sp of r.spans) {
        if (sp.id !== site.center.id || sp.p !== site.center.p) continue;
        const lo = Math.min(sp.s0, sp.s1) - 0.01, hi = Math.max(sp.s0, sp.s1) + 0.01;
        if (site.center.s < lo || site.center.s > hi) continue;
        if (knownDir && sp.dir !== knownDir) continue;
        const d = sp.d0 + Math.abs(site.center.s - sp.s0);
        if (!best || d < best.d) best = { st, d, siteDir: sp.dir };
      }
    }
    return best && best.d < 80 ? best : null;
  }

  // Put a train's estimated head where the sensor says it is.
  sync(st, site, dir) {
    const lead = site.half || 0;
    const s = site.center.s - dir * lead;
    const len = this.track.pathLen(site.center.id, site.center.p);
    st.pos = { id: site.center.id, p: site.center.p, s: Math.max(0, Math.min(len, s)), dir };
    st.waitAt = null;
    st.lastSync = this.now();
    st.syncOdo = st.odo || 0;
    st.syncSite = site.key;
    st.lost = false;
    site.dir = dir;
  }

  placeTrain(uid, pos) {
    const st = this.trains.get(uid);
    if (!st) return;
    st.pos = { ...pos };
    st.v = 0; st.fwd = 1; st.waitAt = null; st.lost = false;
    st.syncOdo = (st.odo || 0) - 150;   // placed by hand: treat as uncertain until the first sensor
    const len = trainLength(st.cfg.cars || 3);
    const back = this.track.route({ ...pos, dir: -pos.dir }, len, this.states);
    // every section under the train, from head to tail
    const under = [];
    for (const sp of back.spans) for (const s of [sp.s0, (sp.s0 + sp.s1) / 2, sp.s1]) {
      const sec = this.sec.sectionAt(sp.id, sp.p, s);
      if (sec != null && sec >= 0 && !under.includes(sec)) under.push(sec);
    }
    for (const s of under) this.enter(s, null, st.cfg.name);
    // Sensors under the placed train will report it: that is not a new arrival. When the tail clears
    // one, the train has left the section behind it, so that section is released then.
    for (const sp of back.spans) for (const site of this.detOn.get(`${sp.id}:${sp.p}`) || []) {
      if (site.center.s >= Math.min(sp.s0, sp.s1) - 4.5 && site.center.s <= Math.max(sp.s0, sp.s1) + 4.5) {
        site.covered = true; site.coveredAt = this.now();   // (a time of 0 would read as false)
        const nb = this.sec.neighbours[site.key];
        site.coverSrc = -sp.dir > 0 ? nb.before : nb.after;   // behind the sensor, the way the train faces on this piece
        site.coverName = st.cfg.name;
      }
    }
    this.update();
  }

  setOpMode(mode) {
    if (!['auto', 'semi', 'manual'].includes(mode) || mode === this.opMode) return;
    this.opMode = mode;
    this.autoRoute = mode === 'auto';
    for (const st of this.trains.values()) { st.mode = mode === 'auto' ? (st.cfg.mode || 'auto') : 'manual'; st.throttle = 0; }
    if (mode === 'manual') for (const h of this.heads) h.manual = h.aspect === 'G' ? 'G' : 'R';
    this.log(`Operating mode: ${{ auto: 'automatic', semi: 'semi-automatic', manual: 'manual' }[mode]}`);
    this.update();
  }

  // Manual mode only: set a signal's aspect, or open/close a crossing by hand.
  setAspect(key, a) { const h = this.heads.find((x) => x.key === key); if (h) { h.manual = a; this.update(); } }
  setCrossing(uid, closed) {
    const x = this.xings.get(uid);
    if (!x || x.closed === !!closed) return;
    x.closed = !!closed; x.since = this.now(); this.driveCrossing(uid, closed ? 1 : 0);
    this.log(`level crossing ${x.cfg.name || ''} ${closed ? 'closing' : 'opening'} (by hand)`);
    this.update();
  }

  setMode(uid, mode) { const st = this.trains.get(uid); if (st) { st.mode = mode; st.throttle = 0; } }
  setThrottle(uid, v) { const st = this.trains.get(uid); if (st) st.throttle = v; }
  stopAll() { for (const st of this.trains.values()) { st.mode = 'manual'; st.throttle = 0; this.sendPower(st, 0, true); } this.log('All trains stopped', 'warn'); }
  scanHubs() { this.found.clear(); this.bus.publish('train/hubs/cmd/scan', { s: 10 }); }

  // Estimated body of a train, for drawing: polyline from head back along the track.
  bodyOf(st) {
    if (!st.pos) return null;
    const len = trainLength(st.cfg.cars || 3);
    const r = this.track.route({ ...st.pos, dir: -st.pos.dir }, len, this.states);
    return r.spans;
  }

  // What lies ahead of a train: the nearest place it must stop, and any speed limit.
  ahead(st) {
    const look = Math.max(90, (st.v * st.v) / (2 * PLAN_DECEL) + 60);
    const r = this.track.route(st.pos, look, this.states);
    let stop = Infinity, why = '', limit = 1, platform = null, platD = null;
    const margin = 3 + Math.min(MAX_MARGIN, ((st.calN || 0) >= 2 || st.cfg.cal ? DRIFT : DRIFT_NEW) * ((st.odo || 0) - (st.syncOdo ?? -1e9)));
    for (let i = 0; i < r.spans.length; i++) {
      const sp = r.spans[i];
      const lo = Math.min(sp.s0, sp.s1), hi = Math.max(sp.s0, sp.s1), k = `${sp.id}:${sp.p}`;
      // points ahead set against a train coming from their trailing side: it would force them over
      // (or come off), so hold it short, unless people set everything themselves
      if (i > 0 && this.opMode !== 'manual') {
        const d = this.track.def(sp.id), path = d.paths[sp.p], kin = sp.dir > 0 ? path.from : path.to;
        const sw = this.switches.get(sp.id);
        if (d.isSwitch && !d.facing[kin] && (sw?.moving || this.states(sp.id) !== d.pathState[sp.p]) && sp.d0 - margin < stop) {
          stop = sp.d0 - margin; why = 'points set against it';
        }
      }
      for (const h of this.headsOn.get(k) || []) {
        if (h.head.dir !== sp.dir || h.head.at.s < lo || h.head.at.s > hi) continue;
        const d = sp.d0 + Math.abs(h.head.at.s - sp.s0);
        if (d < 0.5) continue;
        if (h.aspect === 'R' && d - margin < stop) { stop = d - margin; why = 'red signal'; }
        if (h.aspect === 'A') limit = Math.min(limit, 0.5);
      }
      if (st.mode === 'auto' && st.cfg.stations !== false) {
        for (const sp2 of this.platOn.get(k) || []) {
          if (sp2.dir !== sp.dir || sp2.s < lo || sp2.s > hi || sp2.pl.uid === st.served) continue;
          const d = sp.d0 + Math.abs(sp2.s - sp.s0);
          if (platD === null || d < platD) { platD = d; platform = sp2.pl; }
          if (d < stop) { stop = d; why = `station ${sp2.pl.station || ''}`.trim(); }
        }
      }
      if (stop < sp.d0) break;
    }
    if (r.end === 'dead' && r.dist - 3 < stop) { stop = r.dist - 3; why = 'buffer stop'; }
    return { stop, why, limit, platform, platD };
  }

  tickTrains(dt) {
    const now = this.now();
    for (const st of this.trains.values()) {
      const addr = hubAddr(st.cfg, this.sim);
      if (!st.pos) { st.status = 'not on the track'; continue; }
      // dead reckoning of where the train is since the last sensor
      const target = Math.abs(st.power) < 15 ? 0 : (Math.abs(st.power) / 100) * st.cal;
      st.v = target > st.v ? Math.min(target, st.v + ACCEL * dt) : Math.max(target, st.v - DECEL * dt);
      if (st.v * dt > 1e-4 && !st.waitAt) {
        const r = this.track.route(st.pos, st.v * dt, this.states);
        // don't run past the next sensor in the estimate: wait for it to report
        let clamp = null;
        for (const sp of r.spans) {
          for (const s of this.detOn.get(`${sp.id}:${sp.p}`) || []) {
            if (s.key === st.syncSite) continue;
            const lo = Math.min(sp.s0, sp.s1), hi = Math.max(sp.s0, sp.s1);
            if (s.center.s > lo + 0.01 && s.center.s <= hi && (!clamp || sp.d0 + Math.abs(s.center.s - sp.s0) < clamp.d)) {
              clamp = { d: sp.d0 + Math.abs(s.center.s - sp.s0), id: sp.id, p: sp.p, s: s.center.s - sp.dir * 0.6, dir: sp.dir };
            }
          }
        }
        if (clamp) { st.pos = { id: clamp.id, p: clamp.p, s: clamp.s, dir: clamp.dir }; st.waitAt = now; st.syncSite = null; }
        else if (r.spans.length) { const last = r.spans[r.spans.length - 1]; st.pos = { id: last.id, p: last.p, s: last.s1, dir: last.dir }; }
      }

      // the sensor it should have reached by now hasn't reported: stop it rather than guess
      const since = (st.odo || 0) - (st.syncOdo ?? 0);
      const allowance = 0.8 + (DRIFT * Math.min(400, since) + 4) / Math.max(st.cal * 0.25, 4);
      if (st.waitAt && st.power > 0 && now - st.waitAt > allowance && !st.lost) {
        st.lost = true;
        this.log(`${st.cfg.name} stopped: the next sensor didn't see it. Check the train, then place it again.`, 'warn');
      }
      if (st.lost) { st.power = 0; st.status = 'stopped: lost (place it again)'; this.sendPower(st, 0); continue; }

      const a = this.ahead(st);
      const cruise = (st.mode === 'auto' ? (st.cfg.cruise ?? 70) : Math.abs(st.throttle)) / 100 * st.cal;
      const allowed = Math.sqrt(2 * PLAN_DECEL * Math.max(0, a.stop));
      const free = this.opMode === 'manual';                   // manual: the driver alone decides
      let v = free ? cruise : Math.min(cruise * a.limit, allowed);
      if (st.waitAt) v = Math.min(v, st.cal * MIN_POWER / 100);   // expected a sensor by now: creep until it reports
      if (a.stop < 1 && !free) v = 0;                          // at the mark: power off, let it roll to a stop
      if (st.mode === 'manual' && st.throttle === 0) v = 0;
      if (now < st.dwellUntil) v = 0;
      let p = v < 0.4 ? 0 : Math.min(100, Math.max(MIN_POWER, (100 * v) / st.cal));

      // arrived: station dwell, shuttle reversal at buffer stops
      // at the platform's mark, or held by a signal just short of it: that's the station stop
      const atPlatform = a.platform && (a.platD < 1.5 || (a.stop < 1.5 && a.platD < 24 && st.v < 0.5));
      if (atPlatform && st.mode === 'auto' && !st.dwellUntil) {
        st.dwellUntil = now + (a.platform.dwell ?? 8) + st.v / DECEL;
        st.served = a.platform.uid;
        st.servedOdo = st.odo || 0;
        this.log(`${st.cfg.name} calling at ${a.platform.station || 'platform'}`);
      }
      if (st.v < 0.3 && a.stop < 4) {
        if (false) {
          st.dwellUntil = now + (a.platform.dwell ?? 8);
          st.served = a.platform.uid;
          st.servedOdo = st.odo || 0;
          this.log(`${st.cfg.name} calling at ${a.platform.station || 'platform'}`);
        } else if (a.why === 'buffer stop' && st.mode === 'auto') {
          st.bufferSince ||= now;
          if (now - st.bufferSince > 4) { this.reverseTrain(st); st.bufferSince = 0; }
        }
      } else st.bufferSince = 0;
      if (st.dwellUntil && now >= st.dwellUntil) st.dwellUntil = 0;
      st.odo = (st.odo || 0) + st.v * dt;
      if (st.served && !st.dwellUntil && st.odo - (st.servedOdo || 0) > 160) st.served = null;   // a lap later it may call again

      st.status = now < st.dwellUntil ? `at ${(st.served && this.platforms.get(st.served)?.station) || 'station'} · ${Math.ceil(st.dwellUntil - now)} s`
        : !addr ? 'no hub paired'
        : st.mode === 'manual' ? (p ? `manual · ${Math.round(p)}%` : (a.why === 'red signal' && st.throttle ? 'manual · held at red signal' : 'manual · stopped'))
        : p ? (a.limit < 1 ? 'caution' : 'running') : a.why ? `waiting: ${a.why}` : 'stopped';
      if (Math.abs(p - st.power) > 2) st.powerSince = now;
      st.power = p;
      this.sendPower(st, p * st.fwd * (st.cfg.invert ? -1 : 1));
    }
  }

  reverseTrain(st) {
    const len = trainLength(st.cfg.cars || 3);
    const back = this.track.route({ ...st.pos, dir: -st.pos.dir }, len, this.states);
    const last = back.spans[back.spans.length - 1];
    st.pos = { id: last.id, p: last.p, s: last.s1, dir: last.dir };
    st.fwd = -st.fwd;
    st.served = null;
    this.log(`${st.cfg.name} reverses`);
  }

  sendPower(st, p, force = false) {
    const addr = hubAddr(st.cfg, this.sim);
    if (!addr) return;
    const now = this.now();
    const r = Math.round(p);
    // resend every second: the hub service stops a train that hears nothing for 5 s
    if (!force && st.sent === r && now - st.sentAt < 1) return;
    st.sent = r; st.sentAt = now;
    this.bus.publish(`train/hub/${addr}/cmd/power`, { p: r });
  }

  // Measured speed at a sensor pair refines the train's speed calibration.
  onPass(id, m) {
    if (!m.v || !m.dir) return;
    const site = this.siteByKey.get(`${id}:${m.site}`);
    const st = [...this.trains.values()].find((x) => x.cfg.name === site?.train);
    if (!st || !site.steady || Math.abs(st.power - site.steadyPower) > 2) return;
    const cal = (m.v / 8) / (Math.abs(site.steadyPower) / 100);
    const step = Math.max(-0.08, Math.min(0.08, cal / st.cal - 1));
    st.cal *= 1 + 0.5 * step;
    st.calN = (st.calN || 0) + 1;
  }

  // ---- level crossings ---------------------------------------------------------
  crossingsUpdate() {
    if (this.opMode === 'manual') return;   // opened and closed by hand
    const now = this.now();
    for (const [uid, x] of this.xings) {
      const at = x.cfg.at;
      // close for any occupied section on or within 24 studs of the crossing, or a train approaching
      let near = this.trainNear(at);
      for (const dir of [1, -1]) {
        const r = this.track.route({ ...at, dir }, 24, this.states);
        for (const sp of r.spans) for (const s of [sp.s0, (sp.s0 + sp.s1) / 2, sp.s1]) if (this.occ[this.sec.sectionAt(sp.id, sp.p, s)] > 0 && !this.secHasKnownTrains(this.sec.sectionAt(sp.id, sp.p, s))) near = true;
      }
      if (near && !x.closed) { x.closed = true; x.since = now; this.driveCrossing(uid, 1); this.log(`level crossing ${x.cfg.name || ''} closing`); }
      else if (!near && x.closed && now - x.since > 3) { x.closed = false; this.driveCrossing(uid, 0); }
    }
  }

  // A section whose trains all have estimated positions is judged by those positions instead.
  secHasKnownTrains(sec) {
    const names = this.names[sec] || [];
    return names.length > 0 && names.every((n) => [...this.trains.values()].some((st) => st.cfg.name === n && st.pos));
  }

  // Is any train within the approach distance and heading towards (or standing on) this spot?
  trainNear(at) {
    for (const st of this.trains.values()) {
      if (!st.pos) continue;
      const r = this.track.route(st.pos, XING_APPROACH, this.states);
      for (const sp of r.spans) if (sp.id === at.id && sp.p === at.p && at.s >= Math.min(sp.s0, sp.s1) && at.s <= Math.max(sp.s0, sp.s1)) return true;
      for (const sp of this.bodyOf(st) || []) if (sp.id === at.id && sp.p === at.p && at.s >= Math.min(sp.s0, sp.s1) && at.s <= Math.max(sp.s0, sp.s1)) return true;
    }
    return false;
  }

  driveCrossing(uid, down) {
    for (const l of this.xingServos.get(uid) || []) this.bus.publish(`train/module/${l.mod}/cmd/servo`, { i: l.i, pos: down ^ (l.invert ? 1 : 0) });
  }


  // ---- points --------------------------------------------------------------
  setSwitch(pieceId, pos, why = '') {
    const sw = this.switches.get(pieceId);
    if (!sw || sw.moving) return false;
    if (sw.pos === pos) return true;
    const def = this.track.def(pieceId);
    const links = this.servoLinks.get(pieceId) || [];
    if (!links.length) {              // points with no servo: just record the new state
      sw.pos = pos;
      for (const fn of this.listeners) fn({ type: 'manualSwitch', piece: pieceId, pos });
      return true;
    }
    sw.moving = true; sw.target = pos; sw.started = this.now();
    sw.waiting = new Set();
    for (const l of links) {
      const want = servoPosFor(def, l.spot, pos);
      sw.waiting.add(`${l.mod}:${l.i}`);
      this.bus.publish(`train/module/${l.mod}/cmd/servo`, { i: l.i, pos: want ^ (l.invert ? 1 : 0) });
    }
    this.log(`points ${pieceId} → ${stateName(def, pos)}${why ? ` (${why})` : ''}`);
    return true;
  }

  onServo(id, m) {
    if (!m.done) return;
    for (const [pieceId, links] of this.servoLinks) {
      const l = links.find((x) => x.mod === id && x.i === m.i);
      if (!l) continue;
      const sw = this.switches.get(pieceId), def = this.track.def(pieceId);
      const at = (m.pos ?? 0) ^ (l.invert ? 1 : 0);
      if (sw.moving) {
        sw.waiting.delete(`${id}:${m.i}`);
        if (!sw.waiting.size) { sw.pos = sw.target; sw.moving = false; }
      } else if (links.length === 1) {
        // a lone servo moved by itself (or reported after a restart): read the points from it
        const st = [...Array(def.nStates).keys()].find((s) => servoPosFor(def, l.spot, s) === at);
        if (st !== undefined && servoPosFor(def, l.spot, sw.pos) !== at) sw.pos = st;
      }
      this.update();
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
    const sections = new Set(), facing = [], switches = [];
    let crossed = false, against = false, moving = false, next = null, repeat = false;
    for (let si = 0; si < r.spans.length && !next; si++) {
      const sp = r.spans[si];
      const def = this.track.def(sp.id);
      if (def.isSwitch) {
        const sw = this.switches.get(sp.id);
        if (sw.moving) moving = true;
        switches.push(sp.id);
        const path = def.paths[sp.p];
        const entryK = sp.dir > 0 ? path.from : path.to;
        if (si > 0 && !def.facing[entryK] && states(sp.id) !== def.pathState[sp.p]) against = sp.id;
        if (def.facing[entryK]) facing.push(sp.id);
      }
      const lo = Math.min(sp.s0, sp.s1), hi = Math.max(sp.s0, sp.s1), k = `${sp.id}:${sp.p}`;
      const evs = [];
      for (const s of this.detOn.get(k) || []) if (s.center.s >= lo && s.center.s <= hi) evs.push({ kind: 'det', s: s.center.s, site: s });
      for (const o of this.headsOn.get(k) || []) if (o !== h && o.head.dir === sp.dir && o.head.at.s >= lo && o.head.at.s <= hi) evs.push({ kind: 'sig', s: o.head.at.s, h: o });
      evs.forEach((e) => { e.d = sp.d0 + Math.abs(e.s - sp.s0); });
      // a detector at the next signal's post belongs to the block beyond that signal: signal first
      evs.sort((a, b) => (Math.abs(a.d - b.d) > 0.25 ? a.d - b.d : (a.kind === 'sig' ? -1 : 1) - (b.kind === 'sig' ? -1 : 1)));
      for (const e of evs) {
        if (e.d < 0.01 && e.kind === 'sig') continue;   // a detector right at the post still counts
        if (e.kind === 'det') {
          crossed = true;
          const nb = this.sec.neighbours[e.site.key];
          sections.add(sp.dir > 0 ? nb.after : nb.before);
        } else if (crossed) { next = e.h; break; }
        else { next = e.h; repeat = true; break; }   // no detector before the next signal: repeat it
      }
    }
    return { sections, against, moving, next, repeat, dead: !next && r.end === 'dead', facing, switches };
  }

  update() {
    const now = this.now();
    const dt = Math.min(1, Math.max(0, now - this.lastTick));
    this.lastTick = now;
    for (const [id, sw] of this.switches) {
      if (sw.moving && now - sw.started > SERVO_TIMEOUT) { sw.moving = false; this.log(`points ${id}: servo did not confirm`, 'warn'); }
    }
    // a sensor left dark by a gap between cars: once the train's estimated tail is past it, the
    // train has gone, so let go of the section behind it
    for (const site of this.siteByKey.values()) {
      if (!site.gapOf || site.on.size) continue;
      const st = this.trainByName(site.gapOf);
      if (st && this.bodyOver(st, site, -3)) continue;
      site.gapOf = null;
      if (site.src != null) this.leave(site.src, site.train);
      site.src = null;
    }
    // pass 1: red/proceed
    for (const h of this.heads) {
      const b = this.block(h);
      h.blk = b;
      h.occupied = [...b.sections].some((s) => this.occ[s] > 0);
      h.red = b.against || b.moving || h.occupied;
      h.approach = this.sec.sectionAt(h.head.at.id, h.head.at.p, h.head.at.s);
    }
    // A signal with no detector between it and the next signal can't see that stretch itself: it
    // repeats the next signal (red when that is red), so it stops trains one signal back, not two
    for (let k = 0; k < 4; k++) for (const h of this.heads) if (h.blk.repeat && h.blk.next?.red) h.red = true;
    // pass 2: caution if the next signal is red or the line ends
    for (const h of this.heads) {
      let a = this.hold || h.red ? 'R' : h.blk.dead || (h.blk.next && h.blk.next.red) ? 'A' : 'G';
      if (this.opMode === 'manual' && !this.hold) a = h.manual || 'R';
      if (h.head.lights === 2 && a === 'A') a = 'G';
      h.aspect = a;
    }
    if (this.autoRoute && !this.hold) this.route();
    this.crossingsUpdate();
    if (!this.hold) this.tickTrains(dt);
    else for (const st of this.trains.values()) { st.power = 0; st.v = 0; st.status = st.pos ? 'held: signals not released' : 'not on the track'; this.sendPower(st, 0); }
    this.sendPixels();
    this.emitUpdate();
  }

  // Set points for trains waiting at red signals, oldest first.
  route() {
    const waiting = this.heads
      .filter((h) => h.red && this.occ[h.approach] > 0 && this.approaching(h))
      .sort((a, b) => this.since[a.approach] - this.since[b.approach]);
    const claimed = new Set();
    for (const h of waiting) {
      const b = h.blk;
      const free = (id) => {
        const sw = this.switches.get(id);
        const sec = this.sec.sectionAt(id, 0, 1);
        // never move points under a train another signal has already cleared: it may be too close to stop
        const committed = this.heads.some((o) => o !== h && !o.red && o.blk?.switches.includes(id) && this.occ[o.approach] > 0);
        return sw && !sw.moving && !claimed.has(id) && !this.occ[sec] && !committed;
      };
      if (b.against) {
        if (free(b.against)) {
          const def = this.track.def(b.against);
          const needed = def.pathState[this.track.route({ ...h.head.at, dir: h.head.dir }, 800, this.states).spans.find((sp) => sp.id === b.against).p];
          // only move them if this signal could then clear: otherwise two waiting trains would swing
          // the points back and forth between them while neither can go
          const st = (id) => (id === b.against ? needed : this.states(id));
          const nb = this.block(h, st);
          if (!nb.against && ![...nb.sections].some((x) => this.occ[x] > 0)
            && this.setSwitch(b.against, needed, `route for signal ${h.key}`)) claimed.add(b.against);
        }
        claimed.add(b.against);
        continue;
      }
      if (h.occupied && !b.moving) {
        for (const sid of b.facing) {
          if (!free(sid)) continue;
          const n = this.track.def(sid).nStates;
          let done = false;
          for (let k = 1; k < n && !done; k++) {     // try each other way the points can lie
            const alt = (this.states(sid) + k) % n;
            const st = (id) => (id === sid ? alt : this.states(id));
            const ab = this.block(h, st);
            if (!ab.against && ![...ab.sections].some((s) => this.occ[s] > 0)) {
              if (this.setSwitch(sid, alt, `alternative route for ${h.key}`)) claimed.add(sid);
              done = true;
            }
          }
          if (done) break;
        }
      }
    }
  }

  // Is a train heading for this signal? Uses estimated positions; with none known, assume so.
  approaching(h) {
    const names = this.names[h.approach] || [];
    const known = [...this.trains.values()].filter((st) => st.pos && names.includes(st.cfg.name));
    if (!known.length) return true;
    return known.some((st) => this.track.route(st.pos, 260, this.states).spans.some((sp) =>
      sp.id === h.head.at.id && sp.p === h.head.at.p && sp.dir === h.head.dir
      && h.head.at.s >= Math.min(sp.s0, sp.s1) && h.head.at.s <= Math.max(sp.s0, sp.s1)));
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
    const flash = new Map();
    for (const x of this.xlights) {
      const k = `${x.mod}:${x.chain}`;
      if (!byChain.has(k)) byChain.set(k, Array((this.mod(x.mod).pixels || [])[x.chain] || 0).fill('000000'));
      const closed = this.xings.get(x.xing)?.closed;
      byChain.get(k)[x.offset] = byChain.get(k)[x.offset + 1] = closed ? 'FF2000' : '000000';
      if (closed) { if (!flash.has(k)) flash.set(k, []); flash.get(k).push(x.offset, x.offset + 1); }
    }
    for (const [k, arr] of byChain) {
      const sig = arr.join(',') + (flash.get(k) || []).join('.');
      if (this.lastSent.get(k) === sig) continue;
      this.lastSent.set(k, sig);
      const [mod, c] = k.split(':');
      const msg = { c: +c, p: arr };
      if (flash.has(k)) { msg.fl = flash.get(k); msg.per = 400; }
      this.bus.publish(`train/module/${mod}/cmd/px`, msg);
    }
  }
}
