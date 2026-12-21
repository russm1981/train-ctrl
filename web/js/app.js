// train-ctrl web app: track designer, module placement, run/simulate, system.
import { PIECES, PALETTE, placeAt, bricklinkUrl, pathPose, pathPoints, angDiff, pieceLabel, stateName, solveFlex, flexKey, FLEX_LEN } from './pieces.js';
import { Track, emptyLayout, platformGroups, PLATFORM_OK } from './layout.js';
import { migrate } from './migrate.js';
import { View, el, drawPiece, pieceIcon, ptsAttr } from './view.js';
import { TEMPLATES } from './templates.js';
import { moduleHw, cableRuns, modId, LIMITS, usage, uid, checks, detectorAhead, stringHeads, itemHeads, SIGNAL_DET_OFFSET } from './hw.js';
import { LocalBus, MqttBus, parse } from './bus.js';
import { SimWorld, SimModule, trainLength, hubAddr, tagOf, CAR_LEN, CAR_GAP } from './sim.js';
import { LOCO_TYPES, CAR_TYPES, trainIcon, locoIcon, newTrain, upgradeTrain } from './trains.js';
import { Controller } from './controller.js';

const $ = (s) => document.querySelector(s);
const MOD_COLOURS = ['#0055bf', '#d01012', '#237841', '#b35c00', '#7b3fa0', '#008b8b', '#a83279', '#4a6b00'];
const LAMP = { R: '#ff2a2a', A: '#ffab1a', G: '#22dd55' };
const STORAGE_KEY = 'train-ctrl-layout';
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const S = {
  layout: null, track: null, tab: 'track',
  sel: { piece: null, conn: null, obj: null }, modSel: null, mode: null,
  undo: [], dirty: false,
  pi: null,                // /api/info when served from the Pi
  runMode: 'sim',          // 'sim' | 'live'
  sim: null, live: null,
  speed: 1, running: false, log: [],
};

const view = new View($('#svg'));

// ---------------------------------------------------------------------------
// storage
function store() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(S.layout)); } catch { /* private mode */ }
}
async function save() {
  S.layout.name = $('#layoutName').value || 'My layout';
  if (S.pi) {
    const r = await fetch('api/layout', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(S.layout) });
    if (!r.ok) { toast(`Save failed: ${r.status}`, 'warn'); return; }
  }
  store();
  S.dirty = false;
  $('#saveState').textContent = S.pi ? 'Saved to Pi' : 'Saved in this browser';
  // linked modules get any changed settings straight away (they only restart if something changed)
  if (S.live?.bus.connected) {
    S.cfgSent ||= new Map();
    for (const m of S.layout.modules) {
      if (!m.mac) continue;
      const cfg = moduleHw(S.track, m).cfg, js = JSON.stringify(cfg);
      if (S.cfgSent.get(m.mac) === js) continue;
      S.cfgSent.set(m.mac, js);
      S.live.bus.publish(`train/module/${m.mac}/cmd/cfg`, cfg);
    }
  }
}
function changed() {
  S.dirty = true;
  $('#saveState').textContent = 'Unsaved changes';
  store();
  S.simStale = true;
}
function snapshot() {
  S.undo.push(JSON.stringify(S.layout));
  if (S.undo.length > 60) S.undo.shift();
}
function undo() {
  const prev = S.undo.pop();
  if (!prev) return;
  setLayout(JSON.parse(prev), { keepView: true, keepUndo: true });
  changed();
}

function setLayout(layout, o = {}) {
  S.layout = layout;
  S.layout.pieces ||= [];
  S.track = new Track(S.layout);
  try { migrate(S.layout, S.track); } catch (err) { toast(`This layout could not be read: ${err.message}`, 'warn'); }
  S.track.rebuild();
  S.pop = null; S.flash = null;
  S.sel = { piece: null, conn: null, obj: null };
  S.modSel = S.layout.modules[0]?.uid || null;
  if (!o.keepUndo) S.undo = [];
  $('#layoutName').value = layout.name || 'My layout';
  stopSim();
  S.simStale = true;
  if (!o.keepView) view.fit(S.track.bounds());
  renderAll();
}

function toast(msg, level = 'info') {
  addLog(msg, level);
  $('#hint').textContent = msg;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => updateHint(), 3500);
}

// ---------------------------------------------------------------------------
// rendering
function switchState(id) {
  const ctl = activeCtl();
  if (S.tab === 'run' && ctl) return ctl.switches.get(id)?.pos ?? 0;
  return S.track.piece(id)?.st || 0;
}

function renderTrack() {
  const L = view.layers.track;
  L.replaceChildren();
  const bad = S.tab === 'track' ? S.track.allClashes() : new Set();
  const flash = S.flash && performance.now() < S.flash.until ? S.flash.ids : new Set();
  for (const pc of S.layout.pieces) {
    const def = PIECES[pc.t];
    const g = drawPiece(L, pc, { selected: S.tab === 'track' && S.sel.piece === pc.id, active: def.isSwitch ? switchState(pc.id) : null });
    if (bad.has(pc.id) || flash.has(pc.id)) g.classList.add('trk-clash');
  }
}

// Platforms (pieces beside the track), level-crossing road and barriers, servo spots.
function offsetPtsSide(pts, d) {
  return pts.map((p) => { const a = (p.h + 90) * Math.PI / 180; return { x: p.x + d * Math.cos(a), y: p.y + d * Math.sin(a), h: p.h }; });
}

const PLAT_IN = 5.2, PLAT_OUT = 11.6;      // platform edge and back, studs from the track centre

function platformStrip(pieceId, side) {
  const pc = S.track.piece(pieceId);
  const pts = pathPoints(pc, 0, 2);
  return { pts, edge: offsetPtsSide(pts, side * PLAT_IN), outer: offsetPtsSide(pts, side * PLAT_OUT), mid: offsetPtsSide(pts, side * 8.4) };
}

// Where a new platform piece may go: beside a straight or curve, clear of other track and platforms.
function platformSpots() {
  const taken = new Set(S.layout.platformSegs.map((s) => `${s.piece}:${s.side}`));
  // platform pieces may meet end to end, so compare their inner points only
  const inner = (pts) => pts.slice(1, -1);
  const strips = S.layout.platformSegs.filter((s) => S.track.piece(s.piece)).map((s) => inner(platformStrip(s.piece, s.side).mid));
  const spots = [];
  for (const pc of S.layout.pieces) {
    if (!PLATFORM_OK(pc.t)) continue;
    for (const side of [1, -1]) {
      if (taken.has(`${pc.id}:${side}`)) continue;
      const st = platformStrip(pc.id, side);
      let ok = true;
      for (const other of S.layout.pieces) {
        if (other.id === pc.id || !ok) continue;
        const b = S.track.samples(other.id);
        for (const q of st.mid) {
          if (q.x < b.box.x0 - 8 || q.x > b.box.x1 + 8 || q.y < b.box.y0 - 8 || q.y > b.box.y1 + 8) continue;
          if (b.pts.some((r) => Math.hypot(r.x - q.x, r.y - q.y) < 7.6)) { ok = false; break; }
        }
      }
      if (ok) for (const m of strips) if (m.some((r) => inner(st.mid).some((q) => Math.hypot(r.x - q.x, r.y - q.y) < 2))) { ok = false; break; }
      if (ok) spots.push({ piece: pc.id, side, strip: st });
    }
  }
  return spots;
}

function nearestSpot(spots, p, maxD = 14) {
  let best = null;
  for (const sp of spots) for (const q of sp.strip.mid) {
    const d = Math.hypot(q.x - p.x, q.y - p.y);
    if (d < maxD && (!best || d < best.d)) best = { ...sp, d };
  }
  return best;
}

function crossingClosed(pieceId) {
  const uid = `lx${pieceId}`;
  if (S.tab !== 'run') return false;
  if (S.runMode === 'sim' && S.sim) return !!S.sim.world.crossings.get(uid);
  return !!S.live?.ctl.xings.get(uid)?.closed;
}

function servoOwner(pieceId, spot = 0) {
  for (const m of S.layout.modules) {
    const i = (m.servos || []).findIndex((s) => s.piece === pieceId && (s.spot || 0) === spot);
    if (i >= 0) return { m, i };
  }
  return null;
}

function renderScenery() {
  const L = view.layers.scenery, X = view.layers.crossings;
  L.replaceChildren(); X.replaceChildren();

  // platforms, grouped so each platform gets one name label
  const groups = platformGroups(S.track, S.layout.platformSegs);
  const selPl = S.pop?.kind === 'platform' ? S.pop.group : null;
  for (const g of groups) {
    const sel = selPl === g.uid;
    for (const seg of g.chain) {
      const st = platformStrip(seg.piece, seg.side);
      el('polygon', { points: ptsAttr([...st.edge, ...st.outer.slice().reverse()]), fill: '#d8d2c4', stroke: sel ? '#0055bf' : '#b9b2a2', 'stroke-width': sel ? 0.8 : 0.35, 'data-plat': g.uid }, L);
      el('polyline', { points: ptsAttr(offsetPtsSide(st.pts, seg.side * 5.9)), fill: 'none', stroke: '#f2cd37', 'stroke-width': 0.6 }, L);
    }
    const mid = g.chain[Math.floor((g.chain.length - 1) / 2)];
    const st = platformStrip(mid.piece, mid.side);
    const q = g.chain.length % 2 ? st.mid[Math.floor(st.mid.length / 2)] : st.mid[st.mid.length - 1];
    const t = el('text', { x: q.x, y: q.y + 1.1, 'text-anchor': 'middle', 'font-size': 3.2, 'font-weight': 700, fill: '#4a4637' }, L);
    t.textContent = g.station || 'Platform';
  }

  // spots a platform piece can go, while placing one
  if (S.mode?.kind === 'platform' || S.drag?.kind === 'platform') {
    const spots = platformSpots();
    const hover = S.hover && nearestSpot(spots, S.hover);
    for (const sp of spots) {
      const on = hover && hover.piece === sp.piece && hover.side === sp.side;
      el('polygon', { points: ptsAttr([...sp.strip.edge, ...sp.strip.outer.slice().reverse()]), fill: on ? 'rgba(35,120,65,.55)' : 'rgba(35,120,65,.16)', stroke: 'rgba(35,120,65,.6)', 'stroke-width': 0.3, 'stroke-dasharray': '1 1' }, L);
    }
  }

  // level crossings: a short stretch of road across the LX piece, with a half-barrier each side.
  // Barriers are drawn down across the road, except on the Run tab while the crossing is open.
  for (const pc of S.layout.pieces) {
    if (pc.t !== 'LX') continue;
    const q = pathPose(pc, 0, 8), down = S.tab !== 'run' || crossingClosed(pc.id);
    const g = el('g', { transform: `translate(${q.x} ${q.y}) rotate(${q.h})` }, X);
    el('rect', { x: -7, y: -13, width: 14, height: 26, rx: 1, fill: '#5b5e63', opacity: 0.92 }, g);
    for (const [px, py, dir] of [[-7.8, -9, 1], [7.8, 9, -1]]) {
      const x2 = down ? px + dir * 15.6 : px, y2 = down ? py : py - dir * 8;
      el('line', { x1: px, y1: py, x2, y2, stroke: '#fff', 'stroke-width': 1.2, 'stroke-linecap': 'round' }, g);
      el('line', { x1: px, y1: py, x2, y2, stroke: '#d01012', 'stroke-width': 1.2, 'stroke-dasharray': '1.8 1.8', 'stroke-linecap': 'round' }, g);
      const lit = S.tab === 'run' && down && Math.floor(performance.now() / 400) % 2 === (dir > 0 ? 0 : 1);
      el('circle', { cx: px, cy: py, r: 1.3, fill: lit ? '#ff2a2a' : '#2b2d31', stroke: '#fff', 'stroke-width': 0.3 }, g);
    }
    if (pc.name) { const t = el('text', { x: q.x, y: q.y - 16, class: 'label small', 'text-anchor': 'middle' }, X); t.textContent = pc.name; }
  }

  // servo spots (Modules tab only): one circle per servo the piece needs, filled once a module's servo is there
  if (S.tab !== 'modules') return;
  const placingServo = ['servo', 'points', 'junction', 'xingset'].includes(S.drag?.kind || S.mode?.kind);
  for (const pc of S.layout.pieces) for (const sp of S.track.servoSpotsOf(pc)) {
    const own = servoOwner(pc.id, sp.i);
    if (own) {
      el('circle', { cx: sp.x, cy: sp.y, r: 2.6, fill: modColour(own.m), stroke: '#fff', 'stroke-width': 0.5 }, X);
      const t = el('text', { x: sp.x, y: sp.y + 1.1, 'text-anchor': 'middle', 'font-size': 3, fill: '#fff', 'font-weight': 700 }, X);
      t.textContent = `S${own.i + 1}`;
    } else {
      const hl = placingServo;
      el('circle', { cx: sp.x, cy: sp.y, r: hl ? 3.2 : 2.6, fill: hl ? 'rgba(35,120,65,.18)' : 'rgba(255,255,255,.6)', stroke: hl ? '#237841' : '#8a8f96', 'stroke-width': hl ? 0.7 : 0.45, 'stroke-dasharray': '1 0.8' }, X);
    }
  }
}

function renderHandles() {
  const L = view.layers.handles;
  L.replaceChildren();
  if (S.tab !== 'track') return;
  for (const c of S.track.openConns()) {
    const key = `${c.id}:${c.k}`, sel = S.sel.conn === key;
    const g = el('g', { transform: `translate(${c.x} ${c.y}) rotate(${c.h})` }, L);
    el('circle', { r: sel ? 2.6 : 1.9, class: `conn${sel ? ' sel' : ''}` }, g);
    if (sel) el('path', { d: 'M3.2,-2 L6.5,0 L3.2,2 Z', fill: '#8a6d00' }, g);
  }
}

const modColour = (m) => MOD_COLOURS[S.layout.modules.indexOf(m) % MOD_COLOURS.length];

function headAspect(mod, h) {
  if (S.tab !== 'run') return null;
  if (S.runMode === 'sim' && S.sim) {
    const sm = S.sim.modules.find((x) => x.mod === mod);
    return sm ? sm.aspectOf(h) : null;
  }
  if (S.live) {
    const ch = S.live.ctl.heads.find((x) => x.mod === modId(mod) && x.chain === h.chain && x.offset === h.offset);
    return ch ? ch.aspect : null;
  }
  return null;
}

function sensorOn(mod, i) {
  if (S.tab !== 'run') return false;
  if (S.runMode === 'sim' && S.sim) {
    const sm = S.sim.modules.find((x) => x.mod === mod);
    return sm ? sm.sens[i]?.occ : false;
  }
  return S.live?.sensors.get(`${modId(mod)}:${i}`) === 'ON';
}

function renderAccessories() {
  const L = view.layers.acc, C = view.layers.cables;
  L.replaceChildren(); C.replaceChildren();
  S.hits = [];
  if (S.tab === 'track') return;
  for (const m of S.layout.modules) {
    const hw = moduleHw(S.track, m), col = modColour(m), selected = S.tab === 'modules' && S.modSel === m.uid;
    const dim = S.tab === 'modules' && S.modSel && !selected;
    const g = el('g', { opacity: dim ? 0.45 : 1 }, L);

    if (selected) {
      for (const run of cableRuns(S.track, m)) {
        const long = run.cm > 50;
        el('line', { x1: run.x0, y1: run.y0, x2: run.x, y2: run.y, stroke: long ? '#d01012' : col, 'stroke-width': run.kind === 'signal' ? 0.7 : 0.5, 'stroke-dasharray': run.kind === 'signal' ? '3 1' : '1.5 1.2' }, C);
        const t = el('text', { x: (run.x0 + run.x) / 2, y: (run.y0 + run.y) / 2, class: 'label small', fill: long ? '#d01012' : '#1f2328' }, C);
        t.textContent = `${Math.round(run.cm)} cm`;
      }
    }
    // detectors: a bar across the track; yellow while a train is over it
    (m.detectors || []).forEach((d, i) => {
      if (!S.track.piece(d.at.id)) return;
      const p = S.track.pose(d.at), on = sensorOn(m, hw.sensors.findIndex((s) => s.uid === d.uid));
      el('rect', { x: p.x - 0.9, y: p.y - 4.6, width: 1.8, height: 9.2, rx: 0.5, fill: on ? '#f2cd37' : col, stroke: '#1f2328', 'stroke-width': 0.25, transform: `rotate(${p.h} ${p.x} ${p.y})` }, g);
      if (m.nfc === d.uid) el('rect', { x: p.x - 3.5, y: p.y - 3.5, width: 7, height: 7, rx: 1, fill: 'none', stroke: '#7b3fa0', 'stroke-width': 0.6, transform: `rotate(${p.h} ${p.x} ${p.y})` }, g);
      S.hits.push({ x: p.x, y: p.y, r: 3.5, kind: 'detector', m, ref: d });
      void i;
    });
    // pairs: a faint link between the two detectors
    for (const s of hw.sites) if (s.pair) {
      const [a, b] = s.sensors.map((k) => S.track.pose(hw.sensors[k].pos));
      el('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: col, 'stroke-width': 0.4, opacity: 0.6 }, g);
    }
    // signal heads
    for (const h of hw.heads) {
      const p = S.track.pose(h.head.at);
      const travel = p.h + (h.head.dir > 0 ? 0 : 180);
      const postTravel = p.h + (h.postDir > 0 ? 0 : 180);
      const a = (postTravel - 90) * Math.PI / 180;       // the post stands left of its main direction
      const along = h.twin === null ? 0 : (h.twin === 0 ? -0.8 : 0.8);
      const t0 = postTravel * Math.PI / 180;
      const x = p.x + 7 * Math.cos(a) + along * Math.cos(t0), y = p.y + 7 * Math.sin(a) + along * Math.sin(t0);
      const n = h.head.lights, aspect = headAspect(m, h);
      const order = n === 2 ? ['R', 'G'] : ['R', 'A', 'G'];
      const hg = el('g', { transform: `translate(${x} ${y}) rotate(${travel + 90})` }, g);
      el('line', { x1: 0, y1: 0, x2: 0, y2: 4, stroke: '#555', 'stroke-width': 0.6 }, hg);
      const selItem = S.pop?.kind === 'signal' && S.pop.item === h.item;
      el('rect', { x: -1.8, y: -n * 2.6 - 0.6, width: 3.6, height: n * 2.6 + 1.2, rx: 1.6, fill: '#1b1d20', stroke: selItem ? '#f2cd37' : col, 'stroke-width': selItem ? 0.9 : 0.5 }, hg);
      order.forEach((lamp, i) => {
        el('circle', { cx: 0, cy: -n * 2.6 + 1.3 + i * 2.6, r: 0.95, fill: aspect === lamp ? LAMP[lamp] : '#3a3d42' }, hg);
      });
      el('path', { d: 'M-1.2,6.2 L0,4.6 L1.2,6.2', fill: 'none', stroke: col, 'stroke-width': 0.4 }, hg);
      if (h.twin !== 1) S.hits.push({ x, y, r: 4, kind: 'signal', m, ref: h.item });
      if (S.tab === 'modules' && selected && h.twin !== 1) {
        const lb = el('text', { x: x + 4.5 * Math.cos(a), y: y + 4.5 * Math.sin(a) + 1, class: 'label small', 'text-anchor': 'middle' }, g);
        lb.textContent = `${h.chain + 1}.${h.pos + 1}`;
      }
    }
    // servo spots taken by this module are drawn with the scenery; register them for clicks
    (m.servos || []).forEach((sv) => {
      const pc = S.track.piece(sv.piece);
      const sp = pc && S.track.servoSpotOf(pc, sv.spot || 0);
      if (sp) S.hits.push({ x: sp.x, y: sp.y, r: 3.2, kind: 'servo', m, ref: sv });
    });
    // module box
    const mg = el('g', { transform: `translate(${m.x} ${m.y})` }, L);
    el('rect', { x: -9, y: -4.5, width: 18, height: 9, rx: 1.2, fill: col, stroke: selected ? '#f2cd37' : '#fff', 'stroke-width': selected ? 1 : 0.6 }, mg);
    for (const sx of [-4, 0, 4]) el('circle', { cx: sx, cy: -1.5, r: 1.1, fill: 'rgba(255,255,255,.25)' }, mg);
    const t = el('text', { x: 0, y: 3, 'text-anchor': 'middle', 'font-size': 2.3, fill: '#fff', 'font-weight': 700 }, mg);
    t.textContent = modId(m).slice(0, 16);
    S.hits.push({ x: m.x, y: m.y, r: 8, kind: 'module', m });
  }
}

function renderDynamic() {
  const T = view.layers.trains, Sx = view.layers.sections;
  T.replaceChildren(); Sx.replaceChildren();
  if (S.tab !== 'run') return;
  const ctl = activeCtl();
  if (ctl) {
    ctl.sec.spans.forEach((spans, si) => {
      const occ = ctl.occ[si] > 0;
      if (!occ) return;
      for (const sp of spans) {
        const pc = S.track.piece(sp.id);
        const pts = [];
        const n = Math.max(2, Math.ceil((sp.s1 - sp.s0) / 2));
        for (let i = 0; i <= n; i++) pts.push(pathPose(pc, sp.p, sp.s0 + ((sp.s1 - sp.s0) * i) / n));
        el('polyline', { points: ptsAttr(pts), class: 'sec-occ' }, Sx);
      }
      const first = spans[Math.floor(spans.length / 2)];
      if (first && ctl.names[si].length) {
        const q = pathPose(S.track.piece(first.id), first.p, (first.s0 + first.s1) / 2);
        const t = el('text', { x: q.x, y: q.y - 7, class: 'label small', 'text-anchor': 'middle', fill: '#8a0b0c' }, Sx);
        t.textContent = ctl.names[si].join(', ');
      }
    });
  }
  const label = (x, y, text) => { const t = el('text', { x, y: y - 6, class: 'label', 'text-anchor': 'middle' }, T); t.textContent = text; };
  if (S.runMode === 'sim' && S.sim) {
    for (const tr of S.sim.world.trains) {
      const cars = tr.carPolylines(), loco = tr.locoIndex;
      cars.forEach((pts, i) => {
        if (pts.length < 2) return;
        const colour = tr.cfg.colour || '#555';
        el('polyline', { points: ptsAttr(pts), fill: 'none', stroke: '#1f2328', 'stroke-width': 6.4, 'stroke-linecap': 'round', opacity: 0.35 }, T);
        el('polyline', { points: ptsAttr(pts), fill: 'none', stroke: i === loco ? shadeHex(colour, 0.7) : colour, 'stroke-width': 5.6, 'stroke-linecap': 'round' }, T);
        if (i === loco) {
          const f = tr.fwd > 0 ? pts[0] : pts[pts.length - 1];
          el('circle', { cx: f.x, cy: f.y, r: 1.4, fill: '#fff8c4', stroke: '#1f2328', 'stroke-width': 0.3 }, T);
        }
        if (i === 0) label(pts[0].x, pts[0].y, tr.cfg.name + (tr.crashed ? ' (collided)' : ''));
      });
      const est = S.sim.ctl.trains.get(tr.cfg.uid);
      if (est?.pos && S.showEst) {
        const q = S.track.pose(est.pos);
        el('circle', { cx: q.x, cy: q.y, r: 2.4, fill: 'none', stroke: '#1f2328', 'stroke-width': 0.4, 'stroke-dasharray': '0.8 0.6' }, T);
      }
    }
  } else if (S.live) {
    // live: where the controller believes each train is (confirmed at every sensor)
    for (const st of S.live.ctl.trains.values()) {
      const spans = S.live.ctl.bodyOf(st);
      if (!spans) continue;
      const pts = [];
      for (const sp of spans) {
        const n = Math.max(1, Math.ceil(Math.abs(sp.s1 - sp.s0) / 2));
        for (let i = 0; i <= n; i++) pts.push(pathPose(S.track.piece(sp.id), sp.p, sp.s0 + ((sp.s1 - sp.s0) * i) / n));
      }
      if (pts.length < 2) continue;
      el('polyline', { points: ptsAttr(pts), fill: 'none', stroke: st.cfg.colour || '#555', 'stroke-width': 5.6, 'stroke-linecap': 'round', opacity: st.lost ? 0.3 : 0.8 }, T);
      el('circle', { cx: pts[0].x, cy: pts[0].y, r: 1.4, fill: '#fff8c4', stroke: '#1f2328', 'stroke-width': 0.3 }, T);
      label(pts[0].x, pts[0].y, st.cfg.name + (st.lost ? ' (lost)' : ''));
    }
  }
}

function shadeHex(hex, f) {
  const n = parseInt(String(hex).replace('#', ''), 16) || 0;
  return `#${[16, 8, 0].map((s) => Math.max(0, Math.min(255, Math.round(((n >> s) & 255) * f))).toString(16).padStart(2, '0')).join('')}`;
}

function renderAll() {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === S.tab));
  $('#log').classList.toggle('hidden', S.tab !== 'run');
  renderScenery(); renderTrack(); renderHandles(); renderAccessories(); renderDynamic();
  renderSide();
  updateHint();
  if (S.pop) renderPop();
}

function updateHint() {
  const m = S.mode;
  let h = '';
  if (m?.kind === 'platform') h = 'Click a green spot to add a platform piece there. Keep clicking to make the platform longer. Esc when done.';
  else if (m?.kind === 'detector') h = 'Click the track to put the detector there. Esc to cancel.';
  else if (m?.kind === 'nfc') h = 'Click a detector to add an NFC reader to it. Esc to cancel.';
  else if (m?.kind === 'points') h = 'Click a set of points to give it its servos. Esc to cancel.';
  else if (m?.kind === 'junction') h = 'Click a set of points: it gets its servos and a signal on each way in. Esc to cancel.';
  else if (m?.kind === 'xingset') h = 'Click a level crossing: it gets a servo for each barrier and road lights on both sides. Esc to cancel.';
  else if (m?.kind === 'signal') h = 'Click beside the track: the signal stands on that side and faces trains that keep it on their left. Esc to cancel.';
  else if (m?.kind === 'servo') h = 'Click an empty circle beside a set of points or a level crossing. Esc to cancel.';
  else if (m?.kind === 'placeSite') h = `Click the track to place a ${m.pair ? 'sensor pair (direction and speed)' : 'single sensor'}. Esc to cancel.`;
  else if (m?.kind === 'placeHead') h = `Click beside the track: the signal goes on that side and faces trains that keep it on their left${m.both ? ', with a second head facing the other way' : ''}. It joins the end of chain ${m.chain + 1}. Esc to cancel.`;
  else if (m?.kind === 'linkServo') h = 'Click a set of points, or a level crossing for its barriers, to drive with this servo. Esc to cancel.';
  else if (m?.kind === 'moveModule') h = 'Click where the module sits on the layout. Esc to cancel.';
  else if (m?.kind === 'addTrain') h = 'Click the track to put a train there (it faces along the track). Esc to cancel.';
  else if (m?.kind === 'placeTrain') h = `Click the track where the front of ${S.layout.trains.find((t) => t.uid === m.uid)?.name || 'the train'} is. It faces the way the track was laid; press Reverse afterwards if not. Esc to cancel.`;
  else if (m?.kind === 'placePlatform') h = 'Click beside the track: the platform goes on that side, centred where you click. Esc to cancel.';
  else if (m?.kind === 'placeCrossing') h = 'Click the track where the road crosses it. Esc to cancel.';
  else if (m?.kind === 'xingLights') h = 'Click the level crossing whose lights are on this chain. Esc to cancel.';
  else if (S.tab === 'track') h = S.layout.pieces.length ? 'Pick a piece to attach it at the yellow connector. Drag a piece to move its group. F flip · T turn around · R rotate group · Del delete' : 'Pick a piece to start, or choose an example from File.';
  else if (S.tab === 'modules') h = S.modSel ? 'Drag parts from the list onto the plan. Click a part on the plan to change or remove it.' : 'Add a module, or click one to select it.';
  else if (S.tab === 'run') h = opMode() === 'manual' ? 'Click points to switch them, a signal to change it, or a level crossing to open or close it. Shift-click a section to mark it occupied or free.' : 'Click points to switch them. Shift-click a section to mark it occupied or free.';
  else if (S.tab === 'setup') h = 'Choose how much the system runs for you.';
  $('#hint').textContent = h;
  $('#svg').classList.toggle('placing', !!m);
}

// ---------------------------------------------------------------------------
// side panels
function renderSide() {
  const side = $('#side');
  side.replaceChildren();
  ({ track: sideTrack, modules: sideModules, trains: sideTrains, setup: sideSetup, run: sideRun, system: sideSystem })[S.tab](side);
}

function html(parent, str) { const d = document.createElement('div'); d.innerHTML = str; parent.append(...d.childNodes); return parent; }

function platformIcon() {
  return html(document.createElement('span'), '<svg viewBox="0 0 64 40" width="64" height="40"><rect x="4" y="22" width="56" height="7" fill="#9a9ea3"/><rect x="4" y="10" width="56" height="10" rx="1" fill="#d8d2c4" stroke="#b9b2a2"/><line x1="4" y1="19.4" x2="60" y2="19.4" stroke="#f2cd37" stroke-width="1"/></svg>').firstChild;
}

function sideTrack(side) {
  for (const group of PALETTE) {
    html(side, `<h2>${esc(group.title)}</h2>`);
    const pal = document.createElement('div'); pal.className = 'palette'; side.append(pal);
    for (const [t, left] of group.items) {
      const b = document.createElement('button'); b.className = 'piece-btn';
      if (t === 'PLATFORM') {
        b.append(platformIcon());
        html(b, '<span>Platform</span>');
        b.title = 'One track piece long. Drag it beside a straight or curve, or click it and then click the green spots. Keep adding pieces to make it longer.';
        if (S.mode?.kind === 'platform') b.style.borderColor = 'var(--accent2)';
        b.addEventListener('pointerdown', (e) => startDrag(e, { kind: 'platform' }, b));
      } else {
        const def = PIECES[t];
        b.append(pieceIcon(t, left));
        const label = pieceLabel({ t, m: !!left });
        html(b, `<span>${esc(label)}</span>`);
        b.title = `${def.name}${def.part ? ` — ${def.part}` : ''}`;
        b.onclick = () => addPiece(t, !!left);
      }
      pal.append(b);
    }
  }

  const pc = S.sel.piece != null ? S.track.piece(S.sel.piece) : null;
  html(side, '<h2>Selected</h2>');
  if (pc) {
    const def = PIECES[pc.t];
    html(side, `<div class="kv"><b>Piece</b><span>${esc(pieceLabel(pc))}</span><b>Part</b><span>${esc(def.part || '')}</span>${def.servos ? `<b>Servos</b><span>${def.servos.length} (${def.servos.map((x) => esc(x.label)).join(', ')})</span>` : ''}</div>`);
    if (pc.t === 'LX') {
      const w = html(document.createElement('label'), 'Road name'); w.className = 'field';
      const i = Object.assign(document.createElement('input'), { value: pc.name || '' });
      i.onchange = () => { snapshot(); pc.name = i.value.trim(); changed(); renderAll(); };
      w.append(i); side.append(w);
    }
    const row = document.createElement('div'); row.className = 'row';
    const btn = (label, fn, cls = 'btn small') => { const b = document.createElement('button'); b.className = cls; b.textContent = label; b.onclick = fn; row.append(b); };
    btn('Flip (F)', () => flipSelected());
    btn('Turn around (T)', () => turnSelected());
    btn('Rotate group (R)', () => rotateGroup());
    btn('Delete', () => deleteSelected(), 'btn small red');
    if (def.isSwitch) btn(`Starts ${stateName(def, pc.st || 0)}`, () => { snapshot(); pc.st = ((pc.st || 0) + 1) % def.nStates; changed(); renderAll(); });
    side.append(row);
    if (def.flex) html(side, `<div class="muted">${def.flex} flexible segment${def.flex > 1 ? 's' : ''} (${def.flex * FLEX_LEN} studs). Bends, degrees: ${def.bends.map((b) => b.toFixed(1)).join(', ')}.</div>`);
  } else html(side, '<div class="muted">Click a piece to select it. Click a platform to name or delete it.</div>');

  sideGaps(side);

  const clash = S.track.allClashes();
  if (clash.size) html(side, `<div class="warnbox">${clash.size} pieces overlap (shown red). Move or delete them: real track can't do that.</div>`);
  const open = S.track.openConns().length;
  const groups = platformGroups(S.track, S.layout.platformSegs);
  html(side, `<h2>Layout</h2><div class="kv"><b>Pieces</b><span>${S.layout.pieces.length}</span><b>Open ends</b><span>${open ? `${open} (green circles)` : 'none, every end connects'}</span><b>Stations</b><span>${[...new Set(groups.map((g) => g.station))].filter(Boolean).map(esc).join(', ') || 'none'}</span></div>`);
  const bom = S.track.billOfMaterials();
  if (bom.length) {
    let t = '<h2>Parts list</h2><table><tr><th>Qty</th><th>Piece</th><th>Part</th></tr>';
    for (const b of bom) {
      const url = bricklinkUrl(b.t, b.m);
      t += `<tr><td>${b.n}</td><td>${esc(b.name)}</td><td>${url ? `<a href="${url}" target="_blank" rel="noopener">${esc(b.part.split(' ')[0])}</a>` : `<span class="muted">${esc(b.part)}</span>`}</td></tr>`;
    }
    html(side, `${t}</table>`);
  }
}

// Accessory packages: what you drag onto the plan. Each brings its parts; modules are found or made for them.
const PACKAGES = [
  { group: 'Signals', items: [
    { key: 'sig2', label: 'Signal · 2 lights', spec: { kind: 'signal', lights: 2, auto: false, both: false }, hint: 'A plain two-light signal, with no detector of its own. Drop it beside the track: it faces trains that keep it on their left.' },
    { key: 'sig3', label: 'Signal · 3 lights', spec: { kind: 'signal', lights: 3, auto: false, both: false }, hint: 'A plain three-light signal, with no detector of its own.' },
    { key: 'asig2', label: 'Automated · 2 lights, one way', spec: { kind: 'signal', lights: 2, auto: true, both: false }, hint: 'Signal plus a detector just past it, so it knows when a train has gone by.' },
    { key: 'asig3', label: 'Automated · 3 lights, one way', spec: { kind: 'signal', lights: 3, auto: true, both: false }, hint: 'Three-light signal plus a detector just past it.' },
    { key: 'asig2b', label: 'Automated · 2 lights, both ways', spec: { kind: 'signal', lights: 2, auto: true, both: true }, hint: 'Two heads back to back on one post, with a detector at the post: for track used in both directions.' },
    { key: 'asig3b', label: 'Automated · 3 lights, both ways', spec: { kind: 'signal', lights: 3, auto: true, both: true }, hint: 'Two three-light heads back to back, with a detector at the post.' },
  ] },
  { group: 'Points and crossings', items: [
    { key: 'points', label: 'Points motor', spec: { kind: 'points' }, hint: 'Drop on a set of points: one servo for each set of blades it has (a three-way switch or crossover needs two, a double crossover four).' },
    { key: 'junction', label: 'Junction set', spec: { kind: 'junction' }, hint: 'Drop on a set of points: its servos, an automated three-light signal in front of the points (it shows the route), and an automated two-light signal on each leg leading back into them so trains wait clear of the junction.' },
    { key: 'xing', label: 'Level crossing set', spec: { kind: 'xingset' }, hint: 'Drop on a level crossing: a servo for each barrier and a pair of flashing road lights on each side.' },
  ] },
  { group: 'Detection', items: [
    { key: 'det', label: 'Detector', spec: { kind: 'detector' }, hint: 'An infrared train detector, dropped on the track. Signals bring their own, so add these for extra places to know where trains are.' },
    { key: 'nfc', label: 'NFC reader', spec: { kind: 'nfc' }, hint: 'An extra for a detector: drop it on one and it reads each train\'s tag there, so the system knows which train it is.' },
  ] },
];

function pkgIcon(key) {
  const head = (x, y, n, lit) => `<rect x="${x - 3.5}" y="${y}" width="7" height="${n * 5.5 + 1.5}" rx="2" fill="#26292e"/>` + Array.from({ length: n }, (_, i) => `<circle cx="${x}" cy="${y + 3.5 + i * 5.5}" r="1.9" fill="${['#e8312f', '#f2a900', '#2fa84f'][n === 2 ? (i ? 2 : 0) : i]}" opacity="${lit === i ? 1 : 0.85}"/>`).join('');
  const post = (x, top) => `<rect x="${x - 0.8}" y="${top}" width="1.6" height="${34 - top}" fill="#6b6f75"/>`;
  const rail = '<rect x="2" y="34" width="44" height="5" rx="1" fill="#9a9ea3"/><line x1="2" y1="35.5" x2="46" y2="35.5" stroke="#55595f" stroke-width="0.8"/><line x1="2" y1="37.5" x2="46" y2="37.5" stroke="#55595f" stroke-width="0.8"/>';
  const det = (x) => `<rect x="${x - 3}" y="31" width="6" height="11" rx="1" fill="#0055bf"/><circle cx="${x}" cy="34" r="1" fill="#9fd0ff"/>`;
  const servo = (x, y) => `<rect x="${x - 4.5}" y="${y - 3}" width="9" height="6" rx="1" fill="#0055bf"/><rect x="${x - 1}" y="${y - 6}" width="2" height="4" fill="#26292e"/>`;
  const sw = '<path d="M4 34 H44 M4 34 Q20 34 30 26 L40 20" stroke="#9a9ea3" stroke-width="4" fill="none"/>';
  const body = {
    sig2: rail + post(24, 12) + head(24, 4, 2), sig3: rail + post(24, 14) + head(24, 2, 3),
    asig2: rail + post(18, 12) + head(18, 4, 2) + det(34), asig3: rail + post(18, 14) + head(18, 2, 3) + det(34),
    asig2b: rail + post(24, 12) + head(19, 4, 2) + head(29, 4, 2) + det(24), asig3b: rail + post(24, 14) + head(19, 2, 3) + head(29, 2, 3) + det(24),
    points: sw + servo(12, 22),
    junction: sw + servo(30, 42) + post(10, 14) + head(10, 2, 3) + det(18),
    xing: '<rect x="15" y="4" width="18" height="40" rx="1.5" fill="#5b5e63"/><rect x="2" y="21" width="44" height="6" fill="#9a9ea3"/>' + '<line x1="13" y1="13" x2="34" y2="13" stroke="#d01012" stroke-width="2.2" stroke-dasharray="3 2"/><line x1="14" y1="35" x2="35" y2="35" stroke="#d01012" stroke-width="2.2" stroke-dasharray="3 2"/>' + servo(10, 13) + servo(38, 35),
    det: rail + det(24), nfc: rail + det(24) + '<path d="M30 22 a7 7 0 0 1 0 10 M33 19 a11 11 0 0 1 0 16" stroke="#7b3fa0" stroke-width="1.6" fill="none"/>',
  }[key];
  return html(document.createElement('span'), `<svg viewBox="0 0 48 46" width="48" height="46">${body}</svg>`).firstChild;
}

function sideModules(side) {
  html(side, '<h2>Accessories</h2><p class="muted">Drag one onto the plan, or click it and then click the plan. Each brings everything it needs, and is wired to the nearest module with room: a new module is added when none is close enough.</p>');
  for (const g of PACKAGES) {
    html(side, `<div class="pal-title muted">${g.group}</div>`);
    const pal = document.createElement('div'); pal.className = 'palette acc';
    for (const it of g.items) {
      const b = document.createElement('button'); b.className = 'piece-btn acc-btn'; b.title = it.hint;
      b.append(pkgIcon(it.key)); html(b, `<span>${esc(it.label)}</span>`);
      if (S.mode?.pkg === it.key) b.classList.add('on');
      b.addEventListener('pointerdown', (e) => startDrag(e, { ...it.spec, pkg: it.key }, b));
      pal.append(b);
    }
    side.append(pal);
  }

  html(side, '<h2>Modules</h2>');
  const add = document.createElement('button'); add.className = 'btn small'; add.textContent = '+ Add an empty module';
  add.onclick = () => {
    snapshot();
    const n = S.layout.modules.length + 1;
    const m = { uid: uid('m'), name: `module-${n}`, mac: '', x: view.cx, y: view.cy, detectors: [], nfc: null, strings: [[], []], servos: [] };
    S.layout.modules.push(m); S.modSel = m.uid; S.focusName = true;
    changed(); renderAll();
  };
  side.append(add);
  html(side, '<p class="muted">Each module drives up to 3 detectors, 1 NFC reader, 2 signal strings of 5 heads each, and 2 servos. Select one to see its parts; new accessories go to it first if it is close and has room.</p>');

  if (S.claim) {
    const box = html(document.createElement('div'), `<b>A module pressed its BOOT button</b> <span class="muted">(${esc(S.claim)})</span><br>Which module on the plan is it?`);
    box.className = 'okbox';
    for (const m of S.layout.modules) {
      const b = document.createElement('button'); b.className = 'btn small'; b.style.margin = '4px 4px 0 0'; b.textContent = modId(m) + (m.mac ? ' (relink)' : '');
      b.onclick = () => claimModule(m, S.claim);
      box.append(b);
    }
    const no = document.createElement('button'); no.className = 'btn small ghost'; no.textContent = 'Ignore';
    no.onclick = () => { S.claim = null; renderSide(); };
    box.append(no);
    side.append(box);
  }

  for (const m of S.layout.modules) {
    const sel = S.modSel === m.uid, u = usage(m);
    const card = document.createElement('div'); card.className = `card${sel ? ' sel' : ''}`;
    html(card, `<h3><span class="dot" style="background:${modColour(m)}"></span><span class="grow">${esc(modId(m))}</span><span class="muted">${m.mac ? 'linked' : 'not linked'}</span></h3>`);
    card.querySelector('h3').style.cursor = 'pointer';
    card.querySelector('h3').onclick = () => { S.modSel = sel ? null : m.uid; S.pop = null; renderAll(); };
    if (sel) moduleCard(card, m, u);
    side.append(card);
  }

  const all = checks(S.track, S.layout).filter((c) => c.level === 'warn' || S.pi);
  if (all.length) {
    html(side, '<h2>Checks</h2>');
    for (const c of all) html(side, `<div class="${c.level === 'warn' ? 'warnbox' : 'okbox'}">${esc(c.msg)}</div>`);
  }
}

function moduleCard(card, m, u) {
  const name = Object.assign(document.createElement('input'), { value: m.name });
  const w = html(document.createElement('label'), 'Name'); w.className = 'field'; w.append(name); card.append(w);
  name.onchange = () => { snapshot(); m.name = name.value.trim().replace(/[^\w-]+/g, '-') || m.name; changed(); renderAll(); };
  if (S.focusName) { S.focusName = false; setTimeout(() => { name.focus(); name.select(); }, 0); }

  const meter = (label, n, max) => `<span class="meter${n >= max ? ' full' : ''}"><b>${n}/${max}</b> ${label}</span>`;
  html(card, `<div class="meters">${meter('detectors', u.detectors, LIMITS.detectors)}${meter('NFC', u.nfc, LIMITS.nfc)}${meter('string 1', u.strings[0], LIMITS.perString)}${meter('string 2', u.strings[1], LIMITS.perString)}${meter('servos', u.servos, LIMITS.servos)}</div>`);
  // what's placed, with the string order that sets how the signals are wired
  const list = document.createElement('div'); list.style.marginTop = '8px';
  (m.strings || []).forEach((ch, c) => {
    if (!ch.length) return;
    html(list, `<div class="muted" style="margin-top:6px">String ${c + 1}: wired module → ${ch.map((_, i) => `${c + 1}.${i + 1}`).join(' → ')}</div>`);
    ch.forEach((it, i) => {
      const row = html(document.createElement('div'), `<span class="grow"><b>${c + 1}.${i + 1}</b> ${it.xing ? `crossing lights ${it.side ? 'B' : 'A'} · ${esc(S.track.piece(it.xing)?.name || 'level crossing')}` : `${it.plain ? '' : 'automated '}${it.lights}-light signal${it.both ? ', both ways' : ''}`}</span>`);
      row.className = 'item';
      const mk = (label, fn, cls = 'btn small') => { const b = document.createElement('button'); b.className = cls; b.textContent = label; b.onclick = fn; row.append(b); };
      if (i > 0) mk('▲', () => { snapshot(); [ch[i - 1], ch[i]] = [ch[i], ch[i - 1]]; changed(); renderAll(); });
      if (i < ch.length - 1) mk('▼', () => { snapshot(); [ch[i + 1], ch[i]] = [ch[i], ch[i + 1]]; changed(); renderAll(); });
      if (!it.xing) mk('Edit', () => openPop({ kind: 'signal', m, item: it }));
      list.append(row);
    });
  });
  if ((m.detectors || []).length) html(list, `<div class="muted" style="margin-top:6px">${m.detectors.length} detector${m.detectors.length > 1 ? 's' : ''}${m.nfc ? ', 1 with the NFC reader' : ''}. Click one on the plan to remove it.</div>`);
  card.append(list);

  const row = document.createElement('div'); row.className = 'row';
  const b = (label, fn, cls = 'btn small') => { const x = document.createElement('button'); x.className = cls; x.textContent = label; x.onclick = fn; row.append(x); };
  b('Identify', () => activeBus()?.publish(`train/module/${modId(m)}/cmd/ident`, { ms: 5000 }));
  if (m.mac) b('Unlink', () => { snapshot(); m.mac = ''; changed(); renderAll(); });
  b('Delete module', () => { snapshot(); S.layout.modules = S.layout.modules.filter((x) => x !== m); S.modSel = null; changed(); renderAll(); toast(`Deleted ${modId(m)}. Ctrl+Z to undo.`); }, 'btn small red');
  card.append(row);
  html(card, `<div class="muted">${m.mac ? `Linked to ${esc(m.mac)}. ` : 'To link the real board: with the Pi running, press the BOOT button on the module and pick this one. '}Drag the coloured box on the plan to show where it sits.</div>`);
}

// ---- placing parts ----------------------------------------------------------------
function freeServoSpot(p, maxD = 10) {
  let best = null;
  for (const pc of S.layout.pieces) for (const sp of S.track.servoSpotsOf(pc)) {
    if (servoOwner(pc.id, sp.i)) continue;
    const d = Math.hypot(sp.x - p.x, sp.y - p.y);
    if (d < maxD && (!best || d < best.d)) best = { pc, sp, d };
  }
  return best;
}

function sideOfTrack(near, p) {
  const pose = S.track.pose(near);
  const hx = Math.cos(pose.h * Math.PI / 180), hy = Math.sin(pose.h * Math.PI / 180);
  return hx * (p.y - pose.y) - hy * (p.x - pose.x) < 0 ? 1 : -1;   // left of +s => faces +s
}

// Where a dragged part would land; null if nowhere sensible.
function dropTarget(spec, p) {
  if (spec.kind === 'platform') return nearestSpot(platformSpots(), p);
  if (spec.kind === 'servo') return freeServoSpot(p);
  if (spec.kind === 'nfc') {
    let best = null;
    for (const m of S.layout.modules) for (const d of m.detectors || []) {
      if (!S.track.piece(d.at.id)) continue;
      const q = S.track.pose(d.at), dd = Math.hypot(q.x - p.x, q.y - p.y);
      if (dd < 10 && (!best || dd < best.dd)) best = { d, m, q, dd };
    }
    return best;
  }
  if (spec.kind === 'points' || spec.kind === 'junction' || spec.kind === 'xingset') {
    const want = spec.kind === 'xingset' ? (pc) => pc.t === 'LX' : (pc) => PIECES[pc.t].isSwitch;
    const near = S.track.nearest(p.x, p.y, 14, want);
    if (!near) return null;
    const pc = S.track.piece(near.id);
    return { pc, near, free: S.track.servoSpotsOf(pc).filter((sp) => !servoOwner(pc.id, sp.i)) };
  }
  const near = S.track.nearest(p.x, p.y, spec.kind === 'signal' ? 14 : 8);
  if (!near) return null;
  return { near, dir: spec.kind === 'signal' ? sideOfTrack(near, p) : 0 };
}

// ---- which module drives a part ------------------------------------------------------
const REACH = 60;   // studs (48 cm) from a module to the parts it drives

function fits(m, need) {
  const u = usage(m);
  return u.detectors + (need.det || 0) <= LIMITS.detectors && u.nfc + (need.nfc || 0) <= LIMITS.nfc
    && u.servos + (need.servos || 0) <= LIMITS.servos
    && (!need.heads || u.strings.some((n) => n + need.heads <= LIMITS.perString));
}

// The module to wire a part (or a whole package) at pos to: the selected one if it is close and has
// room, else the nearest that does, else a new one placed beside the track there.
function moduleFor(pos, need) {
  const ok = S.layout.modules.filter((m) => fits(m, need) && Math.hypot(m.x - pos.x, m.y - pos.y) <= REACH);
  const sel = ok.find((m) => m.uid === S.modSel);
  if (sel) return sel;
  if (ok.length) return ok.sort((a, b) => Math.hypot(a.x - pos.x, a.y - pos.y) - Math.hypot(b.x - pos.x, b.y - pos.y))[0];
  const names = new Set(S.layout.modules.map(modId));
  let n = S.layout.modules.length + 1; while (names.has(`module-${n}`)) n++;
  const near = S.track.nearest(pos.x, pos.y, 40), q = near ? S.track.pose(near) : pos;
  const a = ((near ? q.h : 0) - 90) * Math.PI / 180, side = near && Math.hypot(pos.x - q.x, pos.y - q.y) > 0.5 && ((pos.x - q.x) * Math.cos(a) + (pos.y - q.y) * Math.sin(a)) < 0 ? -1 : 1;
  const m = { uid: uid('m'), name: `module-${n}`, mac: '', x: q.x + side * 16 * Math.cos(a), y: q.y + side * 16 * Math.sin(a), detectors: [], nfc: null, strings: [[], []], servos: [] };
  // keep clear of other module boxes
  for (let k = 0; k < 12 && S.layout.modules.some((o) => Math.hypot(o.x - m.x, o.y - m.y) < 16); k++) { m.x += 14 * Math.cos(a + Math.PI / 2); m.y += 14 * Math.sin(a + Math.PI / 2); }
  S.layout.modules.push(m);
  S.newMods = (S.newMods || 0) + 1;
  return m;
}

const leastString = (m, heads) => [0, 1].filter((c) => stringHeads(m.strings[c]) + heads <= LIMITS.perString).sort((a, b) => stringHeads(m.strings[a]) - stringHeads(m.strings[b]))[0];

function addSignal(at, dir, o, force) {
  const heads = o.both ? 2 : 1, pose = S.track.pose(at);
  const m = force && fits(force, { heads, det: o.auto ? 1 : 0 }) ? force : moduleFor(pose, { heads, det: o.auto ? 1 : 0 });
  const item = { uid: uid('s'), at: { id: at.id, p: at.p, s: +at.s.toFixed(2) }, dir, lights: o.lights, both: !!o.both, det: null, plain: !o.auto };
  m.strings[leastString(m, heads)].push(item);
  if (o.auto) attachDetector(m, item);
  return { m, item };
}

function addServos(pc, spots, force) {
  let m = force;
  for (const sp of spots) {
    if (!m || !fits(m, { servos: 1 })) m = moduleFor(sp, { servos: 1 });
    m.servos.push({ piece: pc.id, spot: sp.i, invert: false });
  }
  return m;
}

// Signal positions round a set of points: in front of the points for trains about to take them, and
// on each other leg for trains coming back into them, 8 studs out so their detectors sit just clear.
function junctionSignals(pc) {
  const d = PIECES[pc.t], out = [];
  d.conns.forEach((_, k) => {
    const l = S.track.linked(pc.id, k);
    if (!l) return;
    const e = S.track.enter(l.id, l.k, () => 0);
    if (!e) return;
    const r = S.track.route({ id: e.id, p: e.p, s: e.s, dir: e.dir }, 8, () => 0);
    const last = r.spans[r.spans.length - 1];
    out.push({ at: { id: last.id, p: last.p, s: last.s1 }, dir: -last.dir, lights: d.facing[k] ? 3 : 2 });
  });
  return out;
}

function placeDrop(spec, p) {
  const tgt = dropTarget(spec, p);
  if (!tgt) {
    toast({ platform: 'Drop the platform on one of the green spots beside the track.', servo: 'Drop the servo into an empty circle beside points or a level crossing.', nfc: 'Drop the NFC reader on a detector.', detector: 'Drop the detector on the track.', signal: 'Drop the signal beside the track.', points: 'Drop it on a set of points.', junction: 'Drop it on a set of points.', xingset: 'Drop it on a level crossing.' }[spec.kind]);
    return false;
  }
  snapshot();
  S.newMods = 0;
  let sel = null;
  if (spec.kind === 'platform') {
    // join the station of a neighbouring platform piece, or start a new station
    const groups = platformGroups(S.track, [...S.layout.platformSegs, { piece: tgt.piece, side: tgt.side }]);
    const g = groups.find((x) => x.chain.some((s) => s.piece === tgt.piece && s.side === tgt.side));
    let station = g?.station;
    if (!station) {
      const names = new Set(S.layout.platformSegs.map((s) => s.station));
      let n = 1; while (names.has(`Station ${n}`)) n++;
      station = `Station ${n}`;
      if (!S.layout.stations.some((s) => s.name === station)) S.layout.stations.push({ name: station, dwell: 8 });
    }
    S.layout.platformSegs.push({ piece: tgt.piece, side: tgt.side, station });
  } else if (spec.kind === 'servo') {
    const m = moduleFor(tgt.sp, { servos: 1 });
    m.servos.push({ piece: tgt.pc.id, spot: tgt.sp.i, invert: false });
    sel = m;
  } else if (spec.kind === 'points') {
    if (!tgt.free.length) { S.undo.pop(); toast('Those points already have all their servos.'); return false; }
    sel = addServos(tgt.pc, tgt.free, moduleFor(tgt.free[0], { servos: Math.min(LIMITS.servos, tgt.free.length) }));
  } else if (spec.kind === 'junction') {
    const sigs = junctionSignals(tgt.pc);
    const need = { servos: tgt.free.length, det: sigs.length, heads: sigs.length };
    const centre = S.track.pose(tgt.near);
    const whole = need.servos <= LIMITS.servos && need.det <= LIMITS.detectors && need.heads <= LIMITS.perString ? moduleFor(centre, need) : null;
    sel = addServos(tgt.pc, tgt.free, whole) || whole;
    for (const g of sigs) sel = addSignal(g.at, g.dir, { lights: g.lights, auto: true, both: false }, whole || sel).m;
    if (!sigs.length) toast('No track joins these points yet, so only the servos were added.');
  } else if (spec.kind === 'xingset') {
    const pc = tgt.pc, lights = [0, 1].filter((side) => !S.layout.modules.some((x) => x.strings.flat().some((it) => it.xing === pc.id && (it.side || 0) === side)));
    if (!tgt.free.length && !lights.length) { S.undo.pop(); toast('That crossing already has its servos and lights.'); return false; }
    const m = moduleFor(S.track.pose(tgt.near), { servos: tgt.free.length, heads: lights.length });
    sel = addServos(pc, tgt.free, m) || m;
    for (const side of lights) {
      const mm = fits(m, { heads: 1 }) ? m : moduleFor(S.track.servoSpotOf(pc, side), { heads: 1 });
      mm.strings[leastString(mm, 1)].push({ uid: uid('i'), xing: pc.id, side });
    }
  } else if (spec.kind === 'nfc') {
    const m = tgt.m;
    if (m.nfc && m.nfc !== tgt.d.uid) { S.undo.pop(); toast(`${modId(m)} already has its NFC reader on another detector. Each module has one.`, 'warn'); return false; }
    m.nfc = tgt.d.uid; sel = m;
  } else if (spec.kind === 'detector') {
    const m = moduleFor(S.track.pose(tgt.near), { det: 1 });
    m.detectors.push({ uid: uid('d'), at: { id: tgt.near.id, p: tgt.near.p, s: +tgt.near.s.toFixed(2) }, auto: false });
    sel = m;
  } else if (spec.kind === 'signal') {
    const { m, item } = addSignal(tgt.near, tgt.dir, spec);
    S.modSel = m.uid; S.mode = null;
    changed(); renderAll();
    if (S.newMods) toast(`Added ${modId(m)} for it: no module with room was close enough.`);
    openPop({ kind: 'signal', m, item, screen: S.lastPointer });
    return true;
  }
  if (sel) S.modSel = sel.uid;
  if (spec.kind !== 'platform') S.mode = null;
  changed(); renderAll();
  if (S.newMods) toast(`Added ${S.newMods > 1 ? `${S.newMods} modules` : 'a module'} for it: none with room was close enough. Drag the coloured box to where the module really sits.`);
  return true;
}

// Every signal needs a detector at it (both ways) or just past it (one way).
function attachDetector(m, item) {
  const mine = item.det && m.detectors.find((d) => d.uid === item.det);
  if (mine?.auto) m.detectors = m.detectors.filter((d) => d !== mine);
  item.det = null;
  const want = item.both ? item.at : S.track.offset({ ...item.at, dir: item.dir }, item.dir * SIGNAL_DET_OFFSET, () => 0);
  // an existing detector there will do
  const found = item.both ? null : detectorAhead(S.track, S.layout, item.at, item.dir);
  if (found) { item.det = found.d.uid; return; }
  if (m.detectors.length >= LIMITS.detectors) {
    toast(`${modId(m)} has no free detector for this signal. It needs one just past the signal: free one up, or use another module's.`, 'warn');
    return;
  }
  const d = { uid: uid('d'), at: { id: want.id, p: want.p, s: +want.s.toFixed(2) }, auto: true };
  m.detectors.push(d);
  item.det = d.uid;
}

function claimModule(m, mac) {
  snapshot();
  for (const o of S.layout.modules) if (o.mac === mac) o.mac = '';
  m.mac = mac;
  S.claim = null;
  changed();
  save();
  // send it the settings that match the plan straight away (by MAC: the new name may not be live yet)
  activeBus()?.publish(`train/module/${mac}/cmd/cfg`, moduleHw(S.track, m).cfg);
  toast(`${modId(m)} is now linked to the module ${mac} and has been sent its settings.`);
  renderAll();
}

// ---- pop-up editors on the plan ---------------------------------------------------
function openPop(pop) {
  S.pop = pop;
  renderPop();
  renderAll();
}

function closePop() { S.pop = null; $('#pop').classList.add('hidden'); }

function renderPop() {
  const box = $('#pop');
  const P = S.pop;
  if (!P) { box.classList.add('hidden'); return; }
  box.replaceChildren();
  const btn = (label, fn, cls = 'btn small') => { const b = document.createElement('button'); b.className = cls; b.textContent = label; b.onclick = (e) => { e.stopPropagation(); fn(); }; return b; };
  const row = (...els) => { const r = document.createElement('div'); r.className = 'row'; r.append(...els); box.append(r); return r; };
  const title = (t) => html(box, `<div class="pop-title">${t}</div>`);
  const edit = (fn) => { snapshot(); fn(); changed(); renderAll(); renderPop(); };
  // "Wired to" picker: move a part to another module (or a new one) that has room for it
  const wiredTo = (m, need, move) => {
    const sel = document.createElement('select');
    for (const o of S.layout.modules) {
      const ok = o === m || fits(o, need);
      sel.append(Object.assign(document.createElement('option'), { value: o.uid, textContent: `${modId(o)}${ok ? '' : ' (full)'}`, selected: o === m, disabled: !ok }));
    }
    sel.append(Object.assign(document.createElement('option'), { value: '+', textContent: 'A new module' }));
    sel.onchange = () => {
      snapshot();
      let to = S.layout.modules.find((o) => o.uid === sel.value);
      if (sel.value === '+') {
        const names = new Set(S.layout.modules.map(modId)); let n = S.layout.modules.length + 1; while (names.has(`module-${n}`)) n++;
        to = { uid: uid('m'), name: `module-${n}`, mac: '', x: m.x + 20, y: m.y + 20, detectors: [], nfc: null, strings: [[], []], servos: [] };
        S.layout.modules.push(to);
      }
      const back = move(to);
      S.modSel = to.uid; changed(); renderAll();
      if (back) Object.assign(S.pop, back);
      renderPop();
    };
    const f = html(document.createElement('label'), 'Wired to'); f.className = 'field'; f.append(sel); box.append(f);
  };
  if (P.kind === 'signal') {
    const it = P.item, m = P.m;
    if (!m.strings.some((ch) => ch.includes(it))) return closePop();
    const c = m.strings.findIndex((ch) => ch.includes(it)), i = m.strings[c].indexOf(it);
    title(`Signal ${c + 1}.${i + 1} · ${esc(modId(m))}`);
    const seg = (opts, cur, set) => { const r = document.createElement('div'); r.className = 'seg'; for (const [v, label] of opts) { const b = btn(label, () => edit(() => set(v)), `btn small${cur === v ? ' primary' : ''}`); r.append(b); } return r; };
    html(box, '<div class="muted">Faces</div>');
    row(seg([[false, 'One way'], [true, 'Both ways']], !!it.both, (v) => { it.both = v; attachDetector(m, it); }),
      btn('Flip ⇄', () => edit(() => { it.dir = -it.dir; attachDetector(m, it); })));
    html(box, '<div class="muted">Lights</div>');
    row(seg([[3, '3-light'], [2, '2-light']], it.lights, (v) => { it.lights = v; }));
    const other = 1 - c;
    row(btn(`Move to string ${other + 1}`, () => edit(() => {
      if (stringHeads(m.strings[other]) + itemHeads(it) > LIMITS.perString) return toast(`String ${other + 1} is full.`);
      m.strings[c].splice(i, 1); m.strings[other].push(it);
    }), stringHeads(m.strings[other]) + itemHeads(it) > LIMITS.perString ? 'btn small' : 'btn small'),
    btn('Delete', () => { snapshot(); m.strings[c].splice(i, 1); const d = m.detectors.find((x) => x.uid === it.det && x.auto); if (d) { m.detectors = m.detectors.filter((x) => x !== d); if (m.nfc === d.uid) m.nfc = null; } changed(); closePop(); renderAll(); }, 'btn small red'));
    html(box, '<div class="muted">Detector</div>');
    row(seg([[true, 'Automated'], [false, 'Plain signal']], !it.plain, (v) => {
      it.plain = !v;
      if (v) attachDetector(m, it);
      else { const d = m.detectors.find((x) => x.uid === it.det && x.auto); if (d) { m.detectors = m.detectors.filter((x) => x !== d); if (m.nfc === d.uid) m.nfc = null; } it.det = null; }
    }));
    html(box, `<div class="muted">${it.plain ? 'No detector of its own: it shows what the block beyond it says, or what you set by hand.' : it.det ? (it.both ? 'Its detector is at the post.' : 'Its detector is the bar just past it.') : '<span style="color:var(--warn)">No detector past it yet.</span>'}</div>`);
    const myDet = m.detectors.find((x) => x.uid === it.det && x.auto);
    wiredTo(m, { heads: itemHeads(it), det: myDet ? 1 : 0 }, (to) => {
      m.strings[c].splice(i, 1); to.strings[leastString(to, itemHeads(it))].push(it);
      if (myDet) { m.detectors = m.detectors.filter((x) => x !== myDet); to.detectors.push(myDet); if (m.nfc === myDet.uid) { m.nfc = null; if (!to.nfc) to.nfc = myDet.uid; } }
      return { m: to };
    });
  } else if (P.kind === 'detector') {
    const { m, ref: d } = P;
    title(`Detector · ${esc(modId(m))}`);
    const used = m.strings.flat().some((it) => it.det === d.uid);
    html(box, `<div class="muted">${used ? 'This is the detector for a signal: deleting it leaves the signal without one.' : 'An extra detector.'}${m.nfc === d.uid ? ' The NFC reader is here.' : ''}</div>`);
    wiredTo(m, { det: 1, nfc: m.nfc === d.uid ? 1 : 0 }, (to) => {
      m.detectors = m.detectors.filter((x) => x !== d); to.detectors.push(d);
      if (m.nfc === d.uid) { m.nfc = null; to.nfc = d.uid; }
      for (const it of m.strings.flat()) if (it.det === d.uid) it.det = null;
      return { m: to };
    });
    row(...(m.nfc === d.uid ? [btn('Remove NFC reader', () => edit(() => { m.nfc = null; }))] : !m.nfc ? [btn('Add NFC reader here', () => edit(() => { m.nfc = d.uid; }))] : []),
      btn('Delete', () => { snapshot(); m.detectors = m.detectors.filter((x) => x !== d); if (m.nfc === d.uid) m.nfc = null; for (const it of m.strings.flat()) if (it.det === d.uid) it.det = null; changed(); closePop(); renderAll(); }, 'btn small red'));
  } else if (P.kind === 'servo') {
    const { m, ref: sv } = P;
    const pc = S.track.piece(sv.piece);
    const spot = pc && S.track.servoSpotOf(pc, sv.spot || 0);
    title(`Servo · ${esc(modId(m))} → ${pc ? esc(pieceLabel(pc)) : 'piece'} #${sv.piece}${spot?.label ? ` · ${esc(spot.label)}` : ''}`);
    wiredTo(m, { servos: 1 }, (to) => { m.servos = m.servos.filter((x) => x !== sv); to.servos.push(sv); return { m: to }; });
    row(btn(sv.invert ? 'Direction: reversed' : 'Direction: normal', () => edit(() => { sv.invert = !sv.invert; })),
      btn('Remove', () => {
        snapshot(); m.servos = m.servos.filter((x) => x !== sv);
        if (pc?.t === 'LX' && !S.layout.modules.some((o) => o.servos.some((x) => x.piece === pc.id))) for (const o of S.layout.modules) o.strings = o.strings.map((ch) => ch.filter((it) => it.xing !== pc.id));
        changed(); closePop(); renderAll();
      }, 'btn small red'));
  } else if (P.kind === 'platform') {
    const g = platformGroups(S.track, S.layout.platformSegs).find((x) => x.uid === P.group);
    if (!g) return closePop();
    title(`Platform · ${Math.round(g.len * 0.8)} cm`);
    const name = Object.assign(document.createElement('input'), { value: g.station, placeholder: 'Station name' });
    name.setAttribute('list', 'stationNames');
    if (!document.getElementById('stationNames')) document.body.append(Object.assign(document.createElement('datalist'), { id: 'stationNames' }));
    $('#stationNames').innerHTML = [...new Set(S.layout.platformSegs.map((s) => s.station))].map((n) => `<option value="${esc(n)}">`).join('');
    name.onchange = () => edit(() => {
      const v = name.value.trim() || g.station;
      for (const s of g.chain) s.station = v;
      if (!S.layout.stations.some((x) => x.name === v)) S.layout.stations.push({ name: v, dwell: S.layout.stations.find((x) => x.name === g.station)?.dwell ?? 8 });
    });
    const f = html(document.createElement('label'), 'Station name'); f.className = 'field'; f.append(name); box.append(f);
    const st = S.layout.stations.find((x) => x.name === g.station) || { name: g.station, dwell: 8 };
    const dw = Object.assign(document.createElement('input'), { type: 'number', min: 0, max: 300, value: st.dwell ?? 8 });
    dw.onchange = () => edit(() => { let s = S.layout.stations.find((x) => x.name === g.station); if (!s) S.layout.stations.push(s = { name: g.station }); s.dwell = Math.max(0, Math.min(300, +dw.value || 0)); });
    const f2 = html(document.createElement('label'), 'Trains stop for (seconds)'); f2.className = 'field'; f2.append(dw); box.append(f2);
    const seg = P.seg;
    row(...(seg && g.chain.length > 1 ? [btn('Delete this piece', () => { snapshot(); S.layout.platformSegs = S.layout.platformSegs.filter((s) => !(s.piece === seg.piece && s.side === seg.side)); changed(); closePop(); renderAll(); })] : []),
      btn('Delete platform', () => { snapshot(); const keys = new Set(g.chain.map((s) => `${s.piece}:${s.side}`)); S.layout.platformSegs = S.layout.platformSegs.filter((s) => !keys.has(`${s.piece}:${s.side}`)); changed(); closePop(); renderAll(); }, 'btn small red'));
    const others = platformGroups(S.track, S.layout.platformSegs).filter((x) => x.station === g.station).length;
    if (others > 1) row(btn(`Delete station ${g.station} (${others} platforms)`, () => { snapshot(); S.layout.platformSegs = S.layout.platformSegs.filter((s) => s.station !== g.station); S.layout.stations = S.layout.stations.filter((s) => s.name !== g.station); changed(); closePop(); renderAll(); }, 'btn small red'));
  } else if (P.kind === 'lx') {
    const pc = S.track.piece(P.piece);
    if (!pc) return closePop();
    title('Level crossing');
    const name = Object.assign(document.createElement('input'), { value: pc.name || '', placeholder: 'Road name' });
    name.onchange = () => edit(() => { pc.name = name.value.trim(); });
    const f = html(document.createElement('label'), 'Road name'); f.className = 'field'; f.append(name); box.append(f);
    html(box, `<div class="muted">${servoOwner(pc.id) ? 'Barriers are driven by a module servo.' : 'On the Modules tab, drag a Level crossing set onto it: a servo for each barrier and road lights on both sides.'}</div>`);
  }
  // put it next to where it was opened, inside the plan
  const stage = $('.stage').getBoundingClientRect();
  const at = P.screen || S.lastPointer || { x: stage.left + 200, y: stage.top + 200 };
  box.classList.remove('hidden');
  const bw = box.offsetWidth, bh = box.offsetHeight;
  box.style.left = `${Math.max(8, Math.min(stage.width - bw - 8, at.x - stage.left + 14))}px`;
  box.style.top = `${Math.max(8, Math.min(stage.height - bh - 8, at.y - stage.top + 14))}px`;
}

// ---- dragging parts from the palette and the tray ---------------------------------
function startDrag(e, spec, srcEl) {
  e.preventDefault();
  const start = { x: e.clientX, y: e.clientY };
  let moved = false, ghost = null;
  const move = (ev) => {
    S.lastPointer = { x: ev.clientX, y: ev.clientY };
    if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 5) {
      moved = true;
      S.drag = spec;
      ghost = srcEl.cloneNode(true);
      ghost.className = `${srcEl.className} drag-ghost`;
      document.body.append(ghost);
    }
    if (!moved) return;
    ghost.style.left = `${ev.clientX + 8}px`; ghost.style.top = `${ev.clientY + 8}px`;
    const r = $('#svg').getBoundingClientRect();
    const over = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
    S.hover = over ? view.toWorld(ev) : null;
    renderScenery(); renderPreview();
  };
  const up = (ev) => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    ghost?.remove();
    if (moved) {
      const r = $('#svg').getBoundingClientRect();
      const over = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
      S.drag = null; S.hover = null;
      if (over) { if (placeDrop(spec, view.toWorld(ev)) && spec.kind === 'platform') S.mode = { kind: 'platform' }; }
      renderAll();
    } else {
      // a click: arm it, then click on the plan (platforms stay armed so you can keep adding)
      S.mode = S.mode?.kind === spec.kind && S.mode.pkg === spec.pkg && S.mode.uid === spec.uid && S.mode.chain === spec.chain ? null : spec;
      renderAll();
    }
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
}

// Preview of where the part being dragged (or armed) would go.
function renderPreview() {
  const H = view.layers.handles;
  if (S.tab !== 'track') H.replaceChildren(); else renderHandles();
  const spec = S.drag || (S.mode && ['detector', 'nfc', 'signal', 'servo', 'points', 'junction', 'xingset'].includes(S.mode.kind) ? S.mode : null);
  if (!spec || !S.hover || spec.kind === 'platform') return;
  const t = dropTarget(spec, S.hover);
  if (!t) return;
  if (t.free) {
    for (const sp of t.free) el('circle', { cx: sp.x, cy: sp.y, r: 3.4, fill: 'rgba(0,85,191,.35)', stroke: '#0055bf', 'stroke-width': 0.6 }, H);
    if (spec.kind === 'junction') for (const g of junctionSignals(t.pc)) {
      const q = S.track.pose(g.at), a = (q.h + (g.dir > 0 ? 0 : 180) - 90) * Math.PI / 180;
      el('circle', { cx: q.x + 7 * Math.cos(a), cy: q.y + 7 * Math.sin(a), r: 2.4, fill: 'rgba(0,85,191,.35)', stroke: '#0055bf', 'stroke-width': 0.5 }, H);
    }
    return;
  }
  if (spec.kind === 'servo') el('circle', { cx: t.sp.x, cy: t.sp.y, r: 3.4, fill: 'rgba(0,85,191,.35)', stroke: '#0055bf', 'stroke-width': 0.6 }, H);
  else if (spec.kind === 'nfc') el('rect', { x: t.q.x - 4, y: t.q.y - 4, width: 8, height: 8, rx: 1, fill: 'rgba(123,63,160,.25)', stroke: '#7b3fa0', 'stroke-width': 0.6, transform: `rotate(${t.q.h} ${t.q.x} ${t.q.y})` }, H);
  else {
    const p = S.track.pose(t.near);
    el('rect', { x: p.x - 1, y: p.y - 5, width: 2, height: 10, rx: 0.5, fill: 'rgba(0,85,191,.5)', transform: `rotate(${p.h} ${p.x} ${p.y})` }, H);
    if (spec.kind === 'signal') {
      const travel = p.h + (t.dir > 0 ? 0 : 180), a = (travel - 90) * Math.PI / 180;
      el('circle', { cx: p.x + 7 * Math.cos(a), cy: p.y + 7 * Math.sin(a), r: 2.4, fill: 'rgba(0,85,191,.35)', stroke: '#0055bf', 'stroke-width': 0.5 }, H);
      const d = S.track.offset({ ...t.near, dir: t.dir }, t.dir * SIGNAL_DET_OFFSET, () => 0), dp = S.track.pose(d);
      el('rect', { x: dp.x - 0.9, y: dp.y - 4.6, width: 1.8, height: 9.2, rx: 0.5, fill: 'rgba(0,85,191,.25)', stroke: '#0055bf', 'stroke-width': 0.3, 'stroke-dasharray': '0.8 0.6', transform: `rotate(${dp.h} ${dp.x} ${dp.y})` }, H);
    }
  }
}

const OP_MODES = [
  ['auto', 'Automatic', 'The system runs the railway: it starts and stops trains, calls at stations, sets points for waiting trains, and works signals and level crossings. You can still take any train over by hand on the Run tab.'],
  ['semi', 'Semi-automatic', 'You drive the trains and set the points. The system still turns signals red while a block is occupied, holds trains at red signals, and lowers the level-crossing barriers when a train comes.'],
  ['manual', 'Manual', 'You control everything: train speeds, points, each signal and each level crossing, from the Run tab. Nothing stops a train for you.'],
];
const opMode = () => S.layout.settings?.opMode || 'auto';

function sideSetup(side) {
  html(side, '<h2>How the layout runs</h2>');
  for (const [k, label, text] of OP_MODES) {
    const card = html(document.createElement('label'), `<input type="radio" name="opMode" value="${k}"${opMode() === k ? ' checked' : ''}><div><b>${label}</b><div class="muted">${text}</div></div>`);
    card.className = `card opmode${opMode() === k ? ' on' : ''}`;
    card.querySelector('input').onchange = () => {
      snapshot();
      S.layout.settings = { ...(S.layout.settings || {}), opMode: k };
      activeCtl()?.setOpMode(k);
      changed(); renderAll();
      toast(`${label} mode`);
    };
    side.append(card);
  }
  html(side, '<p class="muted">The mode is saved with the layout and applies to the simulation and the real railway alike. You can change it at any time, even while trains are running: when you leave Automatic, every train is set to manual with its throttle at zero.</p>');
}

function sideRun(side) {
  const pi = !!S.pi;
  html(side, '<h2>Mode</h2>');
  const mode = html(document.createElement('div'), ''); mode.className = 'row';
  for (const [k, label] of [['sim', 'Simulation'], ['live', 'Live layout']]) {
    const b = document.createElement('button');
    b.className = `btn small${S.runMode === k ? ' primary' : ''}`; b.textContent = label;
    b.disabled = k === 'live' && !pi;
    b.title = k === 'live' && !pi ? 'Open this page from the Pi to control the real layout' : '';
    b.onclick = () => { S.runMode = k; stopSim(); startRun(); renderAll(); };
    mode.append(b);
  }
  side.append(mode);

  if (S.runMode === 'sim') {
    const r = html(document.createElement('div'), ''); r.className = 'row';
    const b = document.createElement('button'); b.className = `btn ${S.running ? '' : 'primary'}`; b.textContent = S.running ? '⏸ Pause' : '▶ Run';
    b.onclick = () => { if (!S.sim || S.simStale) startRun(); S.running = !S.running; renderSide(); };
    r.append(b);
    const rs = document.createElement('button'); rs.className = 'btn'; rs.textContent = '↺ Reset';
    rs.onclick = () => { stopSim(); startRun(); S.running = true; renderAll(); };
    r.append(rs);
    const sp = document.createElement('select');
    for (const v of [0.5, 1, 2, 4]) sp.append(new Option(`${v}× speed`, v, false, S.speed === v));
    sp.onchange = () => { S.speed = +sp.value; };
    r.append(sp);
    side.append(r);
  } else {
    html(side, `<div class="${S.live?.bus.connected ? 'okbox' : 'warnbox'}">${S.live?.bus.connected ? 'Connected to the Pi. Sensors, signals and points are live.' : 'Connecting to Mosquitto on the Pi…'}</div>`);
    const lc = S.live?.ctl;
    if (lc?.hold) {
      html(side, '<div class="warnbox">All signals are held at red and trains are stopped. Press <b>Place on track</b> for each train below and click where its front is (shift-click any section with something else in it), then release the signals.</div>');
      const rb = document.createElement('button'); rb.className = 'btn primary'; rb.id = 'releaseBtn'; rb.textContent = 'Release signals';
      rb.onclick = () => { lc.hold = false; lc.update(); addLog('Signals released'); renderSide(); };
      side.append(rb);
    } else if (lc) {
      const hb = document.createElement('button'); hb.className = 'btn'; hb.textContent = 'Hold all signals at red';
      hb.onclick = () => { lc.hold = true; lc.update(); addLog('All signals held at red', 'warn'); renderSide(); };
      side.append(hb);
    }
  }
  const ctl = activeCtl();
  const om = OP_MODES.find(([k]) => k === opMode());
  const ob = html(document.createElement('div'), `<b>${om[1]}</b> mode. <a href="#" data-goto="setup">Change on the Setup tab</a>`); ob.className = 'okbox';
  ob.querySelector('a').onclick = (e) => { e.preventDefault(); document.querySelector('#tabs [data-tab="setup"]')?.click(); };
  side.append(ob);
  if (ctl && opMode() === 'auto') {
    const lab = html(document.createElement('label'), ''); lab.className = 'row';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = ctl.autoRoute;
    cb.onchange = () => { ctl.autoRoute = cb.checked; };
    lab.append(cb, document.createTextNode(' Automatic routing (set points for waiting trains)'));
    side.append(lab);
  }

  html(side, '<h2>Trains</h2>');
  if (ctl && S.layout.trains.length) {
    const stopAll = document.createElement('button'); stopAll.className = 'btn red'; stopAll.textContent = 'Stop all trains';
    stopAll.onclick = () => { ctl.stopAll(); renderSide(); };
    side.append(stopAll);
  }
  for (const tc of S.layout.trains) {
    const st = ctl?.trains.get(tc.uid);
    const card = html(document.createElement('div'), `<h3>${trainIcon(tc, { width: 92, cars: 1 })}<span>${esc(tc.name)}</span></h3><div class="muted" data-train-status="${esc(tc.uid)}">${esc(st?.status || '')}</div>`);
    card.className = 'card train-card';
    if (st) {
      const r = document.createElement('div'); r.className = 'row';
      for (const [mode, label] of opMode() === 'auto' ? [['auto', 'Auto'], ['manual', 'Manual']] : []) {
        const b = document.createElement('button'); b.className = `btn small${st.mode === mode ? ' primary' : ''}`; b.textContent = label;
        b.onclick = () => { ctl.setMode(tc.uid, mode); renderSide(); };
        r.append(b);
      }
      const place = document.createElement('button'); place.className = 'btn small'; place.textContent = st.pos ? 'Re-place' : 'Place on track';
      place.onclick = () => setMode({ kind: 'placeTrain', uid: tc.uid });
      const turn = document.createElement('button'); turn.className = 'btn small'; turn.textContent = 'Turn round';
      turn.title = 'The train is facing the other way from what the plan shows';
      turn.disabled = !st.pos || st.v > 0.5;
      turn.onclick = () => { ctl.reverseTrain(st); const sim = S.sim?.world.trains.find((t) => t.cfg === tc); if (sim) { sim.reverse(); sim.fwd = -sim.fwd; } };
      r.append(place, turn);
      card.append(r);
      const lab = html(document.createElement('label'), st.mode === 'manual' ? 'Throttle (left = backwards)' : 'Cruising speed'); lab.className = 'field';
      const rng = document.createElement('input'); rng.type = 'range';
      if (st.mode === 'manual') { rng.min = -100; rng.max = 100; rng.value = st.throttle; rng.oninput = () => ctl.setThrottle(tc.uid, +rng.value); }
      else { rng.min = 30; rng.max = 100; rng.value = tc.cruise ?? 70; rng.oninput = () => { tc.cruise = +rng.value; }; rng.onchange = () => changed(); }
      lab.append(rng); card.append(lab);
      if (st.mode === 'manual') {
        const z = document.createElement('button'); z.className = 'btn small'; z.textContent = 'Stop';
        z.onclick = () => { ctl.setThrottle(tc.uid, 0); renderSide(); };
        card.append(z);
      }
    }
    side.append(card);
  }
  if (!S.layout.trains.length) html(side, '<p class="muted">Add trains on the Trains tab.</p>');
  if (ctl && opMode() === 'manual') {
    if (ctl.xings.size) html(side, '<h2>Level crossings</h2>');
    for (const [uid, x] of ctl.xings) {
      const it = html(document.createElement('div'), `<span class="grow">${esc(x.cfg.name || `Crossing ${uid.slice(2)}`)}</span>`); it.className = 'item';
      const b = document.createElement('button'); b.className = `btn small${x.closed ? ' red' : ''}`; b.textContent = x.closed ? 'Barriers down · open' : 'Open · lower barriers';
      b.onclick = () => { ctl.setCrossing(uid, !x.closed); renderSide(); };
      it.append(b); side.append(it);
    }
    if (ctl.heads.length) html(side, '<h2>Signals</h2><p class="muted">Click a signal to change it, here or on the plan.</p>');
    for (const h of ctl.heads) {
      const it = html(document.createElement('div'), `<span class="grow">${esc(h.mod)} · string ${h.chain + 1}</span>`); it.className = 'item';
      for (const a of h.head.lights === 2 ? ['R', 'G'] : ['R', 'A', 'G']) {
        const b = document.createElement('button'); b.className = `btn small aspect a${a}${h.aspect === a ? ' on' : ''}`; b.textContent = { R: 'Red', A: 'Yellow', G: 'Green' }[a];
        b.onclick = () => { ctl.setAspect(h.key, a); renderSide(); };
        it.append(b);
      }
      side.append(it);
    }
  }
  if (ctl) {
    html(side, '<h2>Points</h2>');
    for (const [id, sw] of ctl.switches) {
      const links = ctl.servoLinks.get(id) || [], def = PIECES[S.track.piece(id).t];
      const it = html(document.createElement('div'), `<span class="grow">${esc(pieceLabel(S.track.piece(id)))} #${id} ${links.length ? `· ${links.map((l) => `${esc(l.mod)} servo ${l.i + 1}`).join(', ')}` : '<span class="muted">· manual</span>'}</span>`);
      it.className = 'item';
      const b = document.createElement('button'); b.className = 'btn small'; b.textContent = sw.moving ? 'moving…' : stateName(def, sw.pos);
      b.onclick = () => { ctl.setSwitch(id, (sw.pos + 1) % def.nStates, 'manual'); };
      it.append(b); side.append(it);
    }
  }
}

function sideTrains(side) {
  const ctl = activeCtl();
  html(side, '<h2>Trains</h2>');
  const add = document.createElement('button'); add.className = 'btn primary'; add.textContent = '+ Add train';
  add.onclick = () => { snapshot(); const t = newTrain(S.layout.trains.length); S.layout.trains.push(t); S.trainSel = t.uid; changed(); S.simStale = true; renderAll(); };
  side.append(add);
  for (const tc of S.layout.trains) {
    const sel = S.trainSel === tc.uid;
    const card = html(document.createElement('div'), `<div style="cursor:pointer">${trainIcon(tc, { width: 260, cars: 3 })}</div><h3>${esc(tc.name)}<span class="muted" style="margin-left:auto">${tc.cars} vehicles · ${Math.round(trainLength(tc.cars) * 0.8)} cm</span></h3>`);
    card.className = `card${sel ? ' sel' : ''}`;
    card.firstChild.onclick = () => { S.trainSel = sel ? null : tc.uid; renderSide(); };
    card.querySelector('h3').onclick = card.firstChild.onclick;
    if (sel) trainEditor(card, tc, ctl);
    side.append(card);
  }
  if (!S.layout.trains.length) html(side, '<p class="muted">Add each train you run. Give it an NFC tag so the layout knows which train is where, and pair its Powered Up hub so the Pi can drive it.</p>');
}

function trainEditor(card, tc, ctl) {
  const edit = (fn) => { snapshot(); fn(); changed(); S.simStale = true; renderAll(); };
  const field = (label, input) => { const w = html(document.createElement('label'), label); w.className = 'field'; w.append(input); card.append(w); return input; };
  const name = field('Name', Object.assign(document.createElement('input'), { value: tc.name }));
  name.onchange = () => edit(() => { tc.name = name.value.trim() || tc.name; });

  html(card, '<div class="muted" style="margin:8px 0 4px;font-weight:600">Locomotive</div>');
  const grid = document.createElement('div'); grid.className = 'palette';
  for (const [k, info] of Object.entries(LOCO_TYPES)) {
    const b = html(document.createElement('button'), `${locoIcon(k, tc.colour, 64)}<span>${esc(info.name)}</span>`);
    b.className = 'piece-btn'; b.title = info.example;
    if (tc.type === k) b.style.borderColor = 'var(--accent2)';
    b.onclick = () => edit(() => { tc.type = k; });
    grid.append(b);
  }
  card.append(grid);

  const row = document.createElement('div'); row.className = 'row';
  const cars = Object.assign(document.createElement('select'), {});
  for (let n = 1; n <= 8; n++) cars.append(new Option(`${n} vehicle${n > 1 ? 's' : ''}`, n, false, tc.cars === n));
  cars.onchange = () => edit(() => { tc.cars = +cars.value; });
  const ct = document.createElement('select');
  for (const [k, v] of Object.entries(CAR_TYPES)) ct.append(new Option(v, k, false, tc.carType === k));
  ct.onchange = () => edit(() => { tc.carType = ct.value; });
  const col = Object.assign(document.createElement('input'), { type: 'color', value: tc.colour, title: 'Colour' });
  col.onchange = () => edit(() => { tc.colour = col.value; });
  row.append(cars, ct, col); card.append(row);

  // NFC tag
  html(card, '<div class="muted" style="margin:10px 0 2px;font-weight:600">NFC tag</div>');
  const tagRow = document.createElement('div'); tagRow.className = 'row';
  const tag = Object.assign(document.createElement('input'), { value: tc.tag || '', placeholder: 'e.g. 04A1B2C3D4E580', style: 'flex:1;min-width:0;padding:5px 7px;border:1px solid var(--line);border-radius:6px' });
  tag.onchange = () => edit(() => { tc.tag = tag.value.trim().toUpperCase(); });
  const read = document.createElement('button'); read.className = 'btn small';
  read.textContent = S.pairTag?.uid === tc.uid ? 'Waiting…' : 'Read tag';
  read.disabled = !ctl;
  read.onclick = () => { S.pairTag = { uid: tc.uid, since: ctl.now() }; toast(S.runMode === 'sim' ? 'In the simulation tags are made up; this one takes the next unknown tag a reader sees.' : 'Run the train slowly over any NFC reader (or hold the loco on one).'); renderSide(); };
  tagRow.append(tag, read); card.append(tagRow);

  // Powered Up hub
  html(card, '<div class="muted" style="margin:10px 0 2px;font-weight:600">Powered Up hub</div>');
  const hs = ctl?.hubs.get(hubAddr(tc, S.runMode === 'sim'));
  html(card, `<div class="kv"><b>Hub</b><span>${tc.hub ? `${esc(tc.hubName || 'Hub')} <span class="muted">${esc(tc.hub)}</span>` : (S.runMode === 'sim' ? '<span class="muted">simulated hub</span>' : '<span class="muted">not paired</span>')}</span>${hs ? `<b>Battery</b><span>${hs.bat ?? '?'}%${hs.connected ? '' : ' · not connected'}</span>` : ''}</div>`);
  const hubRow = document.createElement('div'); hubRow.className = 'row';
  const find = document.createElement('button'); find.className = 'btn small'; find.textContent = 'Find hubs';
  find.disabled = !ctl;
  find.onclick = () => { ctl.scanHubs(); S.scanFor = tc.uid; toast('Switch the hub on and press its green button. Scanning for 10 seconds…'); };
  hubRow.append(find);
  if (tc.hub) {
    const un = document.createElement('button'); un.className = 'btn small'; un.textContent = 'Unpair';
    un.onclick = () => edit(() => { tc.hub = ''; tc.hubName = ''; });
    hubRow.append(un);
  }
  card.append(hubRow);
  if (ctl && S.scanFor === tc.uid) {
    const used = new Set(S.layout.trains.map((t) => t.hub));
    const found = [...ctl.found.values()].filter((h) => !used.has(h.addr));
    if (!found.length) html(card, '<div class="muted">No hubs found yet.</div>');
    for (const h of found) {
      const it = html(document.createElement('div'), `<span class="grow">${esc(h.name)} <span class="muted">${esc(h.kind || '')} · ${esc(h.addr)} · ${h.rssi} dBm</span></span>`); it.className = 'item';
      const b = document.createElement('button'); b.className = 'btn small primary'; b.textContent = 'Pair';
      b.onclick = () => { S.scanFor = null; edit(() => { tc.hub = h.addr; tc.hubName = h.name; }); };
      it.append(b); card.append(it);
    }
  }
  const mrow = document.createElement('div'); mrow.className = 'row';
  const port = document.createElement('select');
  for (const pt of ['A', 'B']) port.append(new Option(`Motor on port ${pt}`, pt, false, (tc.port || 'A') === pt));
  port.onchange = () => edit(() => { tc.port = port.value; });
  const invL = html(document.createElement('label'), ''); const inv = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!tc.invert });
  inv.onchange = () => edit(() => { tc.invert = inv.checked; });
  invL.append(inv, document.createTextNode(' motor runs backwards'));
  mrow.append(port, invL); card.append(mrow);

  // driving
  html(card, '<div class="muted" style="margin:10px 0 2px;font-weight:600">Driving</div>');
  const drow = document.createElement('div'); drow.className = 'row';
  for (const [mode, label] of [['auto', 'Automatic'], ['manual', 'Manual']]) {
    const b = document.createElement('button'); b.className = `btn small${(tc.mode || 'auto') === mode ? ' primary' : ''}`; b.textContent = label;
    b.onclick = () => edit(() => { tc.mode = mode; ctl?.setMode(tc.uid, mode); });
    drow.append(b);
  }
  const stL = html(document.createElement('label'), ''); const stc = Object.assign(document.createElement('input'), { type: 'checkbox', checked: tc.stations !== false });
  stc.onchange = () => edit(() => { tc.stations = stc.checked; });
  stL.append(stc, document.createTextNode(' stops at stations'));
  drow.append(stL); card.append(drow);
  html(card, '<div class="muted">Automatic: the train drives itself, obeying signals and calling at stations. Manual: you drive it from the Run tab and a red signal still stops it.</div>');
  const cr = field(`Cruising speed (${tc.cruise ?? 70}%)`, Object.assign(document.createElement('input'), { type: 'range', min: 30, max: 100, value: tc.cruise ?? 70 }));
  cr.onchange = () => edit(() => { tc.cruise = +cr.value; });
  const sp = field(`Simulation: top speed ${Math.round((tc.speed || 34) * 0.8)} cm/s`, Object.assign(document.createElement('input'), { type: 'range', min: 15, max: 60, value: tc.speed || 34 }));
  sp.onchange = () => edit(() => { tc.speed = +sp.value; });

  const del = document.createElement('button'); del.className = 'btn small red'; del.textContent = 'Delete train';
  del.onclick = () => edit(() => { S.layout.trains = S.layout.trains.filter((t) => t !== tc); });
  card.append(del);
}

async function sideSystem(side) {
  html(side, `<h2>This app</h2><div class="kv"><b>Version</b><span>${S.build ? `${esc(S.build.version)} (${esc(S.build.commit)})` : 'development copy'}</span>${S.build ? `<b>Built</b><span>${esc(S.build.built)}</span>` : ''}</div>`);
  html(side, '<h2>Pi</h2>');
  if (!S.pi) {
    html(side, '<div class="warnbox">This page is not being served by a Pi, so you are seeing the simulation. Install train-ctrl on the Pi and open <b>http://&lt;pi-address&gt;/</b> to get updates and live modules.</div>');
  } else {
    const p = S.pi;
    html(side, `<div class="kv"><b>Software</b><span>${esc(p.version)}</span><b>Host</b><span>${esc(p.hostname)} (${esc(p.ip)})</span><b>Auto-update</b><span>${p.update?.auto ? 'on, checks daily' : 'off'}</span><b>Last check</b><span>${esc(p.update?.last_check || 'never')}</span><b>Latest</b><span>${esc(p.update?.latest || '?')}</span><b>Status</b><span>${esc(p.update?.state || '')}</span></div>`);
    const r = document.createElement('div'); r.className = 'row';
    const chk = document.createElement('button'); chk.className = 'btn small'; chk.textContent = 'Check now';
    chk.onclick = () => piUpdate('check');
    const up = document.createElement('button'); up.className = 'btn small primary'; up.textContent = 'Update now';
    up.disabled = !p.update?.latest || p.update.latest === p.version;
    up.onclick = () => piUpdate('apply');
    r.append(chk, up); side.append(r);
    if (p.reboot_needed) html(side, `<div class="warnbox">${esc(p.reboot_needed)}.</div>`);
    html(side, `<h2>Firmware on the Pi</h2><div class="kv"><b>Module</b><span>${esc(p.firmware?.module?.version || 'none')}</span><b>Bridge</b><span>${esc(p.firmware?.bridge?.version || 'none')}</span></div>`);
  }
  html(side, '<h2>Modules</h2>');
  const ctl = activeCtl();
  if (!ctl) { html(side, '<div class="muted">Open the Run tab (simulation or live) to see modules.</div>'); return; }
  const latest = S.pi?.firmware?.module?.version || '0.2.0';
  let t = '<table><tr><th>Module</th><th>fw</th><th>Battery</th><th>Signal</th><th></th></tr>';
  const rows = [...ctl.modState.entries()].sort();
  for (const [id, st] of rows) {
    const hello = st.hello || {}, s = st.st || {};
    const online = st.online !== false;
    const ota = st.ota ? (st.ota.err ? `<br><span class="pill offl" title="${esc(st.ota.err)}">update failed</span>` : st.ota.started ? '<br><span class="pill">updating…</span>' : st.ota.ok ? '<br><span class="pill on">updated</span>' : '') : '';
    t += `<tr><td>${esc(id)}<br><span class="pill ${online ? 'on' : 'offl'}">${online ? 'online' : 'offline'}</span>${ota}</td><td>${esc(hello.fw || '?')}</td><td>${s.bat != null ? `${s.bat}%<br><span class="muted">${(s.mv / 1000).toFixed(2)} V</span>` : '–'}</td><td>${s.rssi != null ? `${s.rssi} dBm` : '–'}</td><td><button class="btn small" data-ota="${esc(id)}" ${hello.fw === latest ? 'disabled' : ''}>Update to ${esc(latest)}</button></td></tr>`;
  }
  html(side, `${t}</table>`);
  side.querySelectorAll('[data-ota]').forEach((b) => { b.onclick = () => otaModule(b.dataset.ota, latest); });
  html(side, '<p class="muted">Updating a module: the Pi tells it where the new firmware is, the module joins your Wi-Fi for about 10 seconds, downloads the file from the Pi, checks it and reboots. Its signals go dark while it updates.</p>');
}


function otaModule(id, version) {
  const bus = activeBus();
  if (!bus) return;
  bus.publish(`train/module/${id}/cmd/ota`, { fw: 'module', version });
  toast(`Firmware update started for ${id}.`);
}

async function piUpdate(action) {
  const r = await fetch('api/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
  toast(r.ok ? (action === 'check' ? 'Checking GitHub for a new release…' : 'Updating: the page reloads when the Pi software restarts.') : `Update request failed (${r.status})`);
  setTimeout(refreshPi, 4000);
  if (action === 'apply') setTimeout(() => location.reload(), 25000);
}

async function refreshPi() {
  try {
    const r = await fetch('api/info', { cache: 'no-store' });
    if (r.ok) S.pi = await r.json();
  } catch { /* not on a Pi */ }
  if (S.tab === 'system') renderSide();
}

// ---------------------------------------------------------------------------
// track editing
function targetConn() {
  if (S.sel.conn && S.track.conns.has(S.sel.conn) && !S.track.link.has(S.sel.conn)) return S.track.conns.get(S.sel.conn);
  return null;
}

// Refuse a change that makes track overlap: undo it and say which pieces are in the way.
function refuseIfClash(ids, undoFn) {
  const set = ids instanceof Set ? ids : new Set(ids);
  const hits = new Set();
  for (const id of set) for (const o of S.track.clashes(id)) if (!set.has(o)) hits.add(o);
  if (!hits.size) return false;
  undoFn();
  S.track.rebuild();
  S.flash = { ids: hits, until: performance.now() + 1500 };
  toast('That would overlap other track (flashed red), so it was not placed. Real track pieces can only meet at their ends, or cross at a crossing piece.', 'warn');
  setTimeout(() => renderTrack(), 1600);
  return true;
}

// ---- gaps: open ends facing each other, closed with LEGO flexible track ----------------
const flexCache = new Map();
function gapPairs() {
  const open = S.track.openConns(), out = [];
  for (let i = 0; i < open.length; i++) for (let j = i + 1; j < open.length; j++) {
    const a = open[i], b = open[j];
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
    if (d > 64 || d < 0.3) continue;
    const ahead = (c, x, y) => x * Math.cos(c.h * Math.PI / 180) + y * Math.sin(c.h * Math.PI / 180);
    if (ahead(a, dx, dy) <= 0 || ahead(b, -dx, -dy) <= 0) continue;     // each must point towards the other
    if (Math.abs(angDiff(a.h, b.h + 180)) > 70) continue;
    const key = [a, b].map((c) => `${c.x.toFixed(2)},${c.y.toFixed(2)},${c.h.toFixed(1)}`).join('|');
    if (!flexCache.has(key)) flexCache.set(key, solveFlex(a, b));
    out.push({ a, b, d, fit: flexCache.get(key) });
  }
  return out;
}

function sideGaps(side) {
  const gaps = gapPairs();
  if (!gaps.length) return;
  html(side, '<h2>Gaps</h2>');
  for (const g of gaps) {
    const name = (c) => esc(pieceLabel(S.track.piece(c.id)));
    const box = html(document.createElement('div'), `<div><b>${g.d.toFixed(1)} studs</b> (${(g.d * 8).toFixed(0)} mm) between ${name(g.a)} and ${name(g.b)}.</div>`);
    box.className = 'gapbox';
    if (g.fit?.ok) {
      const b = document.createElement('button'); b.className = 'btn small primary';
      b.textContent = `Close with ${g.fit.n} flexible piece${g.fit.n > 1 ? 's' : ''}`;
      b.onclick = () => {
        snapshot();
        const pc = S.track.add(flexKey(g.fit.bends), false, 0, g.a);
        if (refuseIfClash([pc.id], () => { S.undo.pop(); S.track.remove(pc.id); })) { renderAll(); return; }
        S.sel = { piece: pc.id }; changed(); renderAll();
        toast(`Added ${g.fit.n} flexible track segments (LEGO 88492c00).`);
      };
      box.append(b);
    } else {
      // flexible track bends but does not stretch: say how far to move things so it can fit
      const lo = Math.floor(g.d / FLEX_LEN) * FLEX_LEN, hi = lo + FLEX_LEN;
      const near = Math.min(...[lo, hi].filter((x) => x > 0).map((x) => Math.abs(g.d - x)));
      const opts = [lo, hi].filter((x) => x > 0).map((x) => `${x} studs (${Math.abs(g.d - x).toFixed(1)} ${x < g.d ? 'closer' : 'further apart'})`);
      html(box, near < 0.5
        ? '<div class="muted">The ends are too far out of line for flexible track to reach. Turn or move one end so they point at each other.</div>'
        : `<div class="muted">Flexible track can't close this: it bends but doesn't stretch, and comes in ${FLEX_LEN}-stud pieces. Move one end so the gap is about ${opts.join(' or ')}. Real track has only about half a stud of play.</div>`);
    }
    side.append(box);
  }
}

function addPiece(t, m) {
  snapshot();
  let pc;
  const target = targetConn() || (S.layout.pieces.length ? S.track.openConns()[0] : null);
  if (target) {
    pc = S.track.add(t, m, 0, target);
    pc.att = { k: 0, x: target.x, y: target.y, h: target.h };
  } else {
    pc = S.track.addFree(t, Math.round(view.cx / 8) * 8, Math.round(view.cy / 8) * 8, 0, m);
  }
  if (refuseIfClash([pc.id], () => { S.undo.pop(); S.track.remove(pc.id); })) { renderAll(); return; }
  selectNext(pc);
  changed(); renderAll();
}

function selectNext(pc) {
  S.sel.piece = pc.id;
  const def = PIECES[pc.t];
  const order = def.conns.map((_, k) => k).filter((k) => k !== (pc.att?.k ?? 0));
  const k = order.find((k) => !S.track.link.has(`${pc.id}:${k}`));
  const open = S.track.openConns();
  S.sel.conn = k !== undefined ? `${pc.id}:${k}` : (open[0] ? `${open[0].id}:${open[0].k}` : null);
}

function replaceSelected(fn) {
  const pc = S.track.piece(S.sel.piece);
  if (!pc) return;
  const before = { ...pc };
  snapshot();
  fn(pc);
  S.track.rebuild();
  if (refuseIfClash([pc.id], () => { S.undo.pop(); Object.assign(pc, before); })) { renderAll(); return; }
  selectNext(pc);
  changed(); renderAll();
}

function flipSelected() {
  replaceSelected((pc) => {
    if (pc.att) Object.assign(pc, placeAt(pc.t, !pc.m, pc.att.k, pc.att));
    else pc.m = !pc.m;
  });
}

function turnSelected() {
  replaceSelected((pc) => {
    const n = PIECES[pc.t].conns.length;
    if (pc.att) { pc.att = { ...pc.att, k: (pc.att.k + 1) % n }; Object.assign(pc, placeAt(pc.t, pc.m, pc.att.k, pc.att)); }
    else pc.r = (pc.r + 180) % 360;
  });
}

function rotateGroup() {
  const pc = S.track.piece(S.sel.piece);
  if (!pc) return;
  snapshot();
  const ids = S.track.component(pc.id);
  const group = S.layout.pieces.filter((p) => ids.has(p.id));
  const saved = group.map((p) => ({ p, x: p.x, y: p.y, r: p.r, att: p.att }));
  const savedMods = S.layout.modules.map((m) => ({ m, x: m.x, y: m.y }));
  const cx = group.reduce((a, p) => a + p.x, 0) / group.length, cy = group.reduce((a, p) => a + p.y, 0) / group.length;
  const a = 22.5 * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  for (const p of group) {
    const dx = p.x - cx, dy = p.y - cy;
    p.x = cx + dx * c - dy * s; p.y = cy + dx * s + dy * c; p.r = (p.r + 22.5) % 360; delete p.att;
  }
  moveModulesWith(ids, (x, y) => ({ x: cx + (x - cx) * c - (y - cy) * s, y: cy + (x - cx) * s + (y - cy) * c }));
  S.track.rebuild();
  if (refuseIfClash(ids, () => { S.undo.pop(); for (const o of saved) Object.assign(o.p, { x: o.x, y: o.y, r: o.r, att: o.att }); for (const o of savedMods) Object.assign(o.m, { x: o.x, y: o.y }); })) { renderAll(); return; }
  changed(); renderAll();
}

function deleteSelected() {
  const id = S.sel.piece;
  if (id == null) return;
  // the piece this one was built from (its attach end), else any neighbour: select it afterwards
  const gone = S.track.piece(id), gd = PIECES[gone.t];
  const order = [gone.att?.k ?? 0, ...gd.conns.map((_, k) => k)];
  const prev = order.map((k) => S.track.linked(id, k)).find(Boolean) || null;
  snapshot();
  S.track.remove(id);
  for (const m of S.layout.modules) {
    const gone = new Set(m.detectors.filter((d) => d.at.id === id).map((d) => d.uid));
    m.detectors = m.detectors.filter((d) => !gone.has(d.uid));
    if (gone.has(m.nfc)) m.nfc = null;
    m.servos = m.servos.filter((s) => s.piece !== id);
    m.strings = m.strings.map((ch) => ch.filter((h) => (h.xing ? h.xing !== id : h.at.id !== id)));
    for (const it of m.strings.flat()) if (gone.has(it.det)) it.det = null;
  }
  for (const t of S.layout.trains) if (t.at?.id === id) t.at = null;
  S.layout.platformSegs = S.layout.platformSegs.filter((s) => s.piece !== id);
  if (prev && S.track.piece(prev.id)) {
    S.sel = { piece: prev.id, conn: `${prev.id}:${prev.k}` };   // its now-open end, ready for the next piece
  } else {
    const open = S.track.openConns();
    S.sel = { piece: null, conn: open[0] ? `${open[0].id}:${open[0].k}` : null };
  }
  changed(); renderAll();
}

// Modules travel with the track they are placed on.
function moveModulesWith(ids, fn) {
  for (const m of S.layout.modules) {
    const anchored = m.detectors.some((d) => ids.has(d.at.id)) || m.strings.flat().some((h) => ids.has(h.xing || h.at?.id)) || m.servos.some((s) => ids.has(s.piece));
    if (anchored) Object.assign(m, fn(m.x, m.y));
  }
}

// ---------------------------------------------------------------------------
// pointer handling on the plan
let drag = null;
$('#svg').addEventListener('pointerdown', (e) => {
  const p = view.toWorld(e);
  S.lastPointer = { x: e.clientX, y: e.clientY };
  drag = { start: p, sx: e.clientX, sy: e.clientY, moved: false, cx: view.cx, cy: view.cy };
  if (!S.mode && e.button === 0) {
    const hit = S.tab !== 'track' && S.tab !== 'run' && (S.hits || []).find((h) => h.kind === 'module' && Math.abs(h.m.x - p.x) < 9 && Math.abs(h.m.y - p.y) < 4.5);
    if (hit && S.tab === 'modules') {
      drag.module = hit.m; drag.mx = hit.m.x; drag.my = hit.m.y;
    } else if (S.tab === 'track') {
      const near = S.track.nearest(p.x, p.y, 4.5);
      if (near && !onPlatform(p)) {
        drag.piece = near.id;
        drag.ids = S.track.component(near.id);
        drag.orig = S.layout.pieces.filter((pc) => drag.ids.has(pc.id)).map((pc) => ({ pc, x: pc.x, y: pc.y, att: pc.att }));
      }
    }
  }
  $('#svg').setPointerCapture(e.pointerId);
});

$('#svg').addEventListener('pointermove', (e) => {
  S.lastPointer = { x: e.clientX, y: e.clientY };
  if (S.mode && !drag) {
    S.hover = view.toWorld(e);
    if (S.mode.kind === 'platform') renderScenery(); else renderPreview();
  }
  if (!drag) return;
  if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) drag.moved = true;
  if (!drag.moved) return;
  const p = view.toWorld(e);
  if (drag.module) {
    if (!drag.snap) { snapshot(); drag.snap = true; }
    drag.module.x = drag.mx + (p.x - drag.start.x); drag.module.y = drag.my + (p.y - drag.start.y);
    renderAccessories();
  } else if (drag.piece != null) {
    if (!drag.snap) { snapshot(); drag.snap = true; }
    const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    for (const o of drag.orig) { o.pc.x = o.x + dx; o.pc.y = o.y + dy; delete o.pc.att; }
    S.track.rebuild();
    const hits = new Set();
    for (const id of drag.ids) for (const o of S.track.clashes(id)) if (!drag.ids.has(o)) hits.add(o);
    S.flash = hits.size ? { ids: new Set([...hits, ...drag.ids]), until: Infinity } : null;
    renderScenery(); renderTrack(); renderHandles();
  } else {
    view.cx = drag.cx - (e.clientX - drag.sx) / view.scale;
    view.cy = drag.cy - (e.clientY - drag.sy) / view.scale;
    view.apply();
  }
});

$('#svg').addEventListener('pointerup', (e) => {
  const d = drag; drag = null;
  if (!d) return;
  if (d.moved && d.module) { changed(); renderAll(); return; }
  if (d.moved && d.piece != null) {
    S.flash = null;
    snapGroup(d.ids);
    const dx = d.orig[0].pc.x - d.orig[0].x, dy = d.orig[0].pc.y - d.orig[0].y;
    if (refuseIfClash(d.ids, () => { S.undo.pop(); for (const o of d.orig) Object.assign(o.pc, { x: o.x, y: o.y, att: o.att }); })) { renderAll(); return; }
    moveModulesWith(d.ids, (x, y) => ({ x: x + dx, y: y + dy }));
    changed(); renderAll(); return;
  }
  if (d.moved) return;
  onClick(view.toWorld(e), e);
});

// After dragging a group, snap it onto a nearby open connector.
function snapGroup(ids) {
  const open = S.track.openConns();
  const mine = open.filter((c) => ids.has(c.id)), others = open.filter((c) => !ids.has(c.id));
  let best = null;
  for (const a of mine) for (const b of others) {
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (d < 4 && Math.abs(Math.abs(angDiff(a.h, b.h)) - 180) < 3 && (!best || d < best.d)) best = { a, b, d };
  }
  if (!best) return;
  const dx = best.b.x - best.a.x, dy = best.b.y - best.a.y;
  for (const pc of S.layout.pieces) if (ids.has(pc.id)) { pc.x += dx; pc.y += dy; }
  S.track.rebuild();
}

// Which platform (group and piece) is under a point?
function onPlatform(p) {
  for (const g of platformGroups(S.track, S.layout.platformSegs)) {
    for (const seg of g.chain) {
      if (platformStrip(seg.piece, seg.side).mid.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 3.6)) return { group: g.uid, seg };
    }
  }
  return null;
}

function onClick(p, e) {
  if (S.mode) return modeClick(p);
  closePop();
  if (S.tab === 'track') {
    let bestC = null;
    for (const c of S.track.openConns()) {
      const d = Math.hypot(c.x - p.x, c.y - p.y);
      if (d < 4 && (!bestC || d < bestC.d)) bestC = { c, d };
    }
    if (bestC) { S.sel.conn = `${bestC.c.id}:${bestC.c.k}`; renderHandles(); return; }
    const pl = onPlatform(p);
    if (pl) { openPop({ kind: 'platform', ...pl, screen: S.lastPointer }); return; }
    const near = S.track.nearest(p.x, p.y, 4.5);
    S.sel.piece = near ? near.id : null;
    if (near && S.track.piece(near.id).t === 'LX') { renderAll(); openPop({ kind: 'lx', piece: near.id, screen: S.lastPointer }); return; }
    renderAll();
  } else if (S.tab === 'modules') {
    const hit = (S.hits || []).filter((h) => Math.hypot(h.x - p.x, h.y - p.y) < h.r).sort((a, b) => (a.kind === 'module') - (b.kind === 'module'))[0];
    if (!hit) { renderAll(); return; }
    S.modSel = hit.m.uid;
    if (hit.kind === 'module') { renderAll(); return; }
    openPop({ kind: hit.kind, m: hit.m, item: hit.ref, ref: hit.ref, screen: S.lastPointer });
  } else if (S.tab === 'run') {
    const ctl = activeCtl();
    if (ctl && opMode() === 'manual' && !e.shiftKey) {
      // manual mode: a click on a signal changes it, a click on a level crossing opens or closes it
      let best = null;
      for (const h of ctl.heads) {
        if (!S.track.piece(h.head.at.id)) continue;
        const q = S.track.pose(h.head.at), d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d < 5 && (!best || d < best.d)) best = { h, d };
      }
      if (best) {
        const seq = best.h.head.lights === 2 ? ['R', 'G'] : ['R', 'A', 'G'];
        ctl.setAspect(best.h.key, seq[(seq.indexOf(best.h.aspect) + 1) % seq.length]);
        renderSide(); return;
      }
      const lx = S.track.nearest(p.x, p.y, 8, (pc) => pc.t === 'LX');
      if (lx && ctl.xings.has(`lx${lx.id}`)) { const x = ctl.xings.get(`lx${lx.id}`); ctl.setCrossing(`lx${lx.id}`, !x.closed); renderSide(); return; }
    }
    const near = S.track.nearest(p.x, p.y, 6);
    if (!near || !ctl) return;
    if (e.shiftKey) {
      const sec = ctl.sec.sectionAt(near.id, near.p, near.s);
      ctl.setOccupied(sec, ctl.occ[sec] ? 0 : 1, 'manual');
      ctl.update();
      return;
    }
    const nd = PIECES[S.track.piece(near.id).t];
    if (nd.isSwitch) {
      const sw = ctl.switches.get(near.id);
      ctl.setSwitch(near.id, (sw.pos + 1) % nd.nStates, 'manual');
    }
  }
}

function setMode(m) { S.mode = m; updateHint(); renderAll(); }

function modeClick(p) {
  const m = S.mode;
  if (['platform', 'detector', 'nfc', 'signal', 'servo', 'points', 'junction', 'xingset'].includes(m.kind)) {
    placeDrop(m, p);
    return;
  }
  if (m.kind === 'placeTrain') {
    const near = S.track.nearest(p.x, p.y, 8);
    if (!near) return toast('Click on the track.');
    const tc = S.layout.trains.find((t) => t.uid === m.uid);
    const pos = { id: near.id, p: near.p, s: +near.s.toFixed(2), dir: 1 };
    tc.at = { id: pos.id, p: pos.p, s: pos.s }; tc.dir = 1;
    if (S.runMode === 'sim' && S.sim) {
      const sim = S.sim.world.trains.find((t) => t.cfg === tc);
      if (sim) { sim.placeAt(pos); sim.fwd = 1; sim.v = 0; sim.crashed = false; } else S.sim.world.addTrain(tc);
    }
    activeCtl()?.placeTrain(tc.uid, pos);
    S.mode = null; changed(); S.simStale = false; renderAll();
  }
}

// ---------------------------------------------------------------------------
// run: simulation and live
function activeCtl() { return S.runMode === 'sim' ? S.sim?.ctl : S.live?.ctl; }
function activeBus() { return S.runMode === 'sim' ? S.sim?.bus : S.live?.bus; }

function stopSim() {
  if (S.sim) { S.sim.ctl.dispose(); S.sim.modules.forEach((m) => m.dispose()); S.sim = null; }
  if (S.live) { S.live.ctl.dispose(); S.live.bus.close(); S.live = null; }
  S.running = false;
}

function startRun() {
  stopSim();
  S.simStale = false;
  if (S.runMode === 'sim') {
    const bus = new LocalBus();
    tapLog(bus);
    const world = new SimWorld(S.track, S.layout);
    world.attachBus(bus);
    const ctl = new Controller(bus, S.track, S.layout, { clock: () => world.time, sim: true });
    clearInterval(ctl.timer);
    ctl.on(ctlEvent);
    ctl.on((ev) => { if (ev.type === 'manualSwitch') world.switches.set(ev.piece, ev.pos); });
    world.on((ev) => {
      if (ev.type === 'trailed') addLog(`${ev.train} pushed points #${ev.piece} over (trailed)`, 'warn');
      if (ev.type === 'spad') addLog(`${ev.train} passed signal ${ev.signal} at danger`, 'warn');
      if (ev.type === 'collision') toast(`Collision: ${ev.a} and ${ev.b}. Re-place them to carry on.`, 'warn');
      if (ev.type === 'buffer') addLog(`${ev.train} hit the buffer stop`, 'warn');
    });
    const modules = S.layout.modules.map((m) => new SimModule(world, bus, m));
    world.modules = modules;
    for (const tc of S.layout.trains) {
      if (!tc.at || !S.track.piece(tc.at.id)) continue;
      world.addTrain(tc);
      ctl.placeTrain(tc.uid, { ...tc.at, dir: tc.dir || 1 });
    }
    S.sim = { bus, world, ctl, modules, acc: 0 };
    ctl.update();
  } else {
    loadMqtt().then(() => {
      const bus = new MqttBus(S.pi.mqtt_ws || `ws://${location.hostname}:9001`, () => renderSide());
      tapLog(bus);
      const ctl = new Controller(bus, S.track, S.layout, { hold: true });
      ctl.on(ctlEvent);
      const sensors = new Map();
      bus.subscribe('train/module/+/sensor/+', (t, p) => { const x = t.split('/'); sensors.set(`${x[2]}:${x[4]}`, p); });
      // BOOT button pressed on a module: offer to link it to one on the plan
      bus.subscribe('train/module/+/btn', (t) => {
        const id = t.split('/')[2];
        const known = S.layout.modules.find((m) => m.mac === id || modId(m) === id);
        if (known) { toast(`That was ${modId(known)} (its LED flashed).`); return; }
        S.claim = id;
        toast(`A module (${id}) pressed its BOOT button: pick which one it is on the Modules tab.`);
        if (S.tab === 'modules') renderSide();
      });
      // settings follow the plan: when a module reports for duty with different settings, send them
      bus.subscribe('train/module/+/hello', (t, p) => {
        const id = t.split('/')[2], h = parse(p);
        const m = S.layout.modules.find((x) => x.mac === id || modId(x) === id);
        if (!m) return;
        const hw = moduleHw(S.track, m);
        const ch = Array.isArray(h.ch) ? h.ch : [];
        if (h.ir !== hw.sensors.length || ch[0] !== hw.chainPixels[0] || ch[1] !== hw.chainPixels[1] || (h.nfc ? 1 : 0) !== (hw.nfcSite >= 0 ? 1 : 0)) {
          bus.publish(`train/module/${id}/cmd/cfg`, hw.cfg);
          addLog(`${modId(m)}: sent settings to match the plan`);
        }
      });
      S.live = { bus, ctl, sensors };
      renderAll();
    });
  }
}

function loadMqtt() {
  if (window.mqtt) return Promise.resolve();
  return new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = 'vendor/mqtt.min.js'; s.onload = res; s.onerror = rej;
    document.head.append(s);
  });
}

function ctlEvent(ev) {
  if (ev.type === 'log') addLog(ev.msg, ev.level);
  const ctl = activeCtl();
  if (S.pairTag && ctl) {
    const used = new Set(S.layout.trains.map((t) => t.tag).filter(Boolean));
    const hit = ctl.tags.find((t) => t.at >= S.pairTag.since && !used.has(t.uid));
    if (hit) {
      const tc = S.layout.trains.find((t) => t.uid === S.pairTag.uid);
      S.pairTag = null;
      if (tc) { snapshot(); tc.tag = hit.uid; changed(); toast(`${tc.name} now has NFC tag ${hit.uid} (read at ${hit.where}).`); }
      renderSide();
    }
  }
  if (S.scanFor && S.tab === 'trains' && ev.type === 'update' && ctl?.found.size !== S.foundShown) { S.foundShown = ctl.found.size; renderSide(); }
}

function tapLog(bus) {
  bus.tap((t, p) => {
    if (/\/(st|online|hello)$/.test(t) || /\/sensor\/|\/state$|\/site\//.test(t)) return;
    addLog(`${t.replace('train/module/', '')}  ${p}`);
  });
}

function addLog(msg, level = 'info') {
  const time = S.sim ? `${S.sim.world.time.toFixed(1)}s` : new Date().toLocaleTimeString();
  S.log.push({ time, msg, level });
  if (S.log.length > 250) S.log.shift();
  if (S.tab !== 'run') return;
  const L = $('#log');
  const line = document.createElement('div');
  line.innerHTML = `<span class="t">${esc(time)}</span><span class="${level === 'warn' ? 'warn' : ''}">${esc(msg)}</span>`;
  L.append(line);
  while (L.childNodes.length > 250) L.firstChild.remove();
  L.scrollTop = L.scrollHeight;
}

let lastFrame = performance.now(), lastSide = 0;
function frame(now) {
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  if (S.tab === 'run') {
    if (S.runMode === 'sim' && S.sim && S.running) {
      let left = dt * S.speed;
      while (left > 1e-4) {
        const h = Math.min(0.04, left);
        S.sim.world.step(h);
        S.sim.acc += h;
        if (S.sim.acc >= 0.2) { S.sim.acc = 0; S.sim.ctl.update(); }
        left -= h;
      }
    }
    renderScenery(); renderTrack(); renderAccessories(); renderDynamic();
    if (now - lastSide > 500) {
      lastSide = now;
      const ctl = activeCtl();
      document.querySelectorAll('[data-train-status]').forEach((d) => {
        const st = ctl?.trains.get(d.dataset.trainStatus);
        const sim = S.sim?.world.trains.find((t) => t.cfg.uid === d.dataset.trainStatus);
        if (st) d.textContent = `${st.status}${sim ? ` · ${(sim.v * 0.8).toFixed(0)} cm/s` : ''}`;
      });
    }
  }
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------
// wiring
document.querySelectorAll('#tabs button').forEach((b) => {
  b.onclick = () => {
    S.tab = b.dataset.tab; S.mode = null; closePop();
    if ((S.tab === 'run' || S.tab === 'system' || S.tab === 'trains') && (!activeCtl() || S.simStale)) { startRun(); if (S.runMode === 'sim') S.running = true; }
    if (S.tab === 'system') refreshPi();
    if (S.tab === 'run') { $('#log').replaceChildren(); S.log.slice(-80).forEach((l) => { const d = document.createElement('div'); d.innerHTML = `<span class="t">${esc(l.time)}</span><span class="${l.level === 'warn' ? 'warn' : ''}">${esc(l.msg)}</span>`; $('#log').append(d); }); }
    renderAll();
  };
});
$('#zoomIn').onclick = () => view.zoomAt({ x: view.cx, y: view.cy }, 1.3);
$('#zoomOut').onclick = () => view.zoomAt({ x: view.cx, y: view.cy }, 1 / 1.3);
$('#zoomFit').onclick = () => view.fit(S.track.bounds());
$('#saveBtn').onclick = save;
$('#layoutName').onchange = () => { S.layout.name = $('#layoutName').value; changed(); };
$('#fileBtn').onclick = (e) => { e.stopPropagation(); $('#fileMenu').classList.toggle('open'); };
document.addEventListener('click', () => $('#fileMenu').classList.remove('open'));
$('#fileMenu').addEventListener('click', (e) => {
  const act = e.target.dataset.act;
  if (!act) return;
  // no confirm() (it is blocked in sandboxed views): Ctrl+Z brings the old layout back
  if (act === 'new') { snapshot(); setLayout(emptyLayout(), { keepUndo: true }); changed(); toast('New layout. Ctrl+Z brings back the previous one.'); }
  else if (act.startsWith('tpl-')) { snapshot(); setLayout(TEMPLATES[act.slice(4)](), { keepUndo: true }); changed(); }
  else if (act === 'export') {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(S.layout, null, 1)], { type: 'application/json' }));
    a.download = `${(S.layout.name || 'layout').replace(/\W+/g, '-')}.json`;
    a.click();
  } else if (act === 'import') $('#importFile').click();
});
$('#importFile').onchange = async () => {
  const f = $('#importFile').files[0];
  if (!f) return;
  try { snapshot(); setLayout(JSON.parse(await f.text()), { keepUndo: true }); changed(); } catch (err) { toast(`Could not read that file: ${err.message}`, 'warn'); }
};
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); return; }
  if (e.key === 'Escape') { S.mode = null; S.hover = null; closePop(); renderAll(); return; }
  if (S.tab !== 'track') return;
  if (e.key === 'Delete' || e.key === 'Backspace') deleteSelected();
  else if (e.key === 'f' || e.key === 'F') flipSelected();
  else if (e.key === 't' || e.key === 'T') turnSelected();
  else if (e.key === 'r' || e.key === 'R') rotateGroup();
});
window.addEventListener('beforeunload', (e) => { if (S.dirty && S.pi) { e.preventDefault(); e.returnValue = ''; } });

// ---------------------------------------------------------------------------
// start-up: on the Pi, load its layout; otherwise this browser's copy or the example
(async function init() {
  // which build of the app this is (written by the GitHub workflows; absent when run from a checkout)
  try {
    const r = await fetch('version.json', { cache: 'no-store' });
    if (r.ok) { S.build = await r.json(); $('#buildStamp').textContent = `v${S.build.version} · ${S.build.commit}`; $('#buildStamp').title = `Built ${S.build.built}`; }
  } catch { /* no stamp */ }
  await refreshPi();
  let layout = null;
  if (S.pi) {
    $('#modeBadge').textContent = 'Pi'; $('#modeBadge').className = 'badge live';
    try { const r = await fetch('api/layout', { cache: 'no-store' }); if (r.ok) layout = await r.json(); } catch { /* none yet */ }
  } else {
    $('#modeBadge').textContent = 'Simulation';
    try { layout = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch { layout = null; }
  }
  if (!layout || !layout.pieces) layout = TEMPLATES.passingLoop();
  setLayout(layout);
  const want = new URLSearchParams(location.search).get('tab');
  if (want) document.querySelector(`#tabs [data-tab="${want}"]`)?.click();
  requestAnimationFrame(frame);
})();

// for debugging from the console
window.trainCtrl = S;
window.trainCtrlDebug = { platformSpots, platformGroups: () => platformGroups(S.track, S.layout.platformSegs) };
void pathPoints;
