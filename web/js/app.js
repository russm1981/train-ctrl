// train-ctrl web app: track designer, module placement, run/simulate, system.
import { PIECES, placeAt, bricklinkUrl, pathPose, pathPoints, angDiff } from './pieces.js';
import { Track, emptyLayout } from './layout.js';
import { View, el, drawPiece, pieceIcon, ptsAttr } from './view.js';
import { TEMPLATES } from './templates.js';
import { moduleHw, cableRuns, modId } from './hw.js';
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
  S.layout.modules ||= []; S.layout.trains ||= []; S.layout.platforms ||= []; S.layout.crossings ||= [];
  S.layout.trains.forEach(upgradeTrain);
  S.track = new Track(S.layout);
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
  for (const pc of S.layout.pieces) {
    const def = PIECES[pc.t];
    drawPiece(L, pc, { selected: S.tab === 'track' && S.sel.piece === pc.id, active: def.isSwitch ? switchState(pc.id) : null });
  }
}

// Stations (platforms beside the track) and level crossings.
function sceneryPath(at, len) {
  // poses along the track either side of `at`, all headed in the +s direction of at's path
  const half = len / 2;
  const walk = (dir) => {
    const out = [];
    for (const sp of S.track.route({ ...at, dir }, half, () => 0).spans) {
      const n = Math.max(1, Math.ceil(Math.abs(sp.s1 - sp.s0) / 2));
      for (let i = 0; i <= n; i++) {
        const q = pathPose(S.track.piece(sp.id), sp.p, sp.s0 + ((sp.s1 - sp.s0) * i) / n);
        out.push({ ...q, h: q.h + (sp.dir === dir ? 0 : 180) });
      }
    }
    return out;
  };
  return [...walk(-1).reverse(), ...walk(1)].filter((q, i, arr) => i === 0 || Math.hypot(q.x - arr[i - 1].x, q.y - arr[i - 1].y) > 0.05);
}

function renderScenery() {
  const L = view.layers.scenery, X = view.layers.crossings;
  L.replaceChildren(); X.replaceChildren();
  const selObj = S.tab === 'track' ? S.sel.obj : null;
  for (const pl of S.layout.platforms) {
    if (!S.track.piece(pl.at.id)) continue;
    const pts = sceneryPath(pl.at, pl.len || 96);
    const side = pl.side || 1;
    const edge = offsetPtsSide(pts, side * 5.2), outer = offsetPtsSide(pts, side * 11.5);
    const poly = [...edge, ...outer.slice().reverse()];
    const sel = selObj?.uid === pl.uid;
    el('polygon', { points: ptsAttr(poly), fill: '#d8d2c4', stroke: sel ? '#0055bf' : '#b9b2a2', 'stroke-width': sel ? 0.8 : 0.4 }, L);
    el('polyline', { points: ptsAttr(offsetPtsSide(pts, side * 5.9)), fill: 'none', stroke: '#f2cd37', 'stroke-width': 0.6 }, L);
    const mid = pts[Math.floor(pts.length / 2)];
    const lbl = offsetPtsSide([mid], side * 8.4)[0];
    const t = el('text', { x: lbl.x, y: lbl.y + 1.1, 'text-anchor': 'middle', 'font-size': 3.2, 'font-weight': 700, fill: '#4a4637' }, L);
    t.textContent = pl.station || 'Platform';
  }
  for (const x of S.layout.crossings) {
    if (!S.track.piece(x.at.id)) continue;
    const q = S.track.pose(x.at), sel = selObj?.uid === x.uid;
    const g = el('g', { transform: `translate(${q.x} ${q.y}) rotate(${q.h})` }, X);
    el('rect', { x: -7, y: -22, width: 14, height: 44, fill: '#5b5e63', opacity: 0.9, stroke: sel ? '#0055bf' : 'none', 'stroke-width': 0.8 }, g);
    el('line', { x1: -7, y1: -22, x2: -7, y2: 22, stroke: '#fff', 'stroke-width': 0.5 }, g);
    el('line', { x1: 7, y1: -22, x2: 7, y2: 22, stroke: '#fff', 'stroke-width': 0.5 }, g);
    for (const y of [-18, -10, 10, 18]) el('line', { x1: -6, y1: y, x2: 6, y2: y, stroke: '#fff', 'stroke-width': 0.4, 'stroke-dasharray': '1.2 1' }, g);
    const down = crossingClosed(x.uid);
    for (const [bx, by, dir] of [[-9, -13, 1], [9, 13, -1]]) {
      el('circle', { cx: bx, cy: by, r: 1.1, fill: '#2b2d31' }, g);
      const lit = down && Math.floor(performance.now() / 400) % 2 === (dir > 0 ? 0 : 1);
      el('circle', { cx: bx + (dir > 0 ? -2.2 : 2.2), cy: by, r: 0.9, fill: lit ? '#ff2a2a' : '#5a1a1a' }, g);
      const len = 11;
      const x2 = down ? bx + dir * len : bx, y2 = down ? by : by + (dir > 0 ? -1 : 1) * 0.0 - dir * len * 0.95;
      el('line', { x1: bx, y1: by, x2, y2: down ? by : by - dir * len, stroke: '#fff', 'stroke-width': 1.1, 'stroke-linecap': 'round' }, g);
      el('line', { x1: bx, y1: by, x2, y2: down ? by : by - dir * len, stroke: '#d01012', 'stroke-width': 1.1, 'stroke-dasharray': '1.6 1.6', 'stroke-linecap': 'round' }, g);
      void y2;
    }
    if (S.tab === 'track' || sel) {
      const t = el('text', { x: q.x, y: q.y - 24, class: 'label small', 'text-anchor': 'middle' }, X);
      t.textContent = x.name || 'Level crossing';
    }
  }
}

function offsetPtsSide(pts, d) {
  return pts.map((p) => { const a = (p.h + 90) * Math.PI / 180; return { x: p.x + d * Math.cos(a), y: p.y + d * Math.sin(a), h: p.h }; });
}

function crossingClosed(uid) {
  if (S.tab !== 'run') return false;
  if (S.runMode === 'sim' && S.sim) return !!S.sim.world.crossings.get(uid);
  return !!S.live?.ctl.xings.get(uid)?.closed;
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
  if (S.tab === 'track') return;
  for (const m of S.layout.modules) {
    const hw = moduleHw(S.track, m), col = modColour(m), selected = S.tab === 'modules' && S.modSel === m.uid;
    const dim = S.tab === 'modules' && S.modSel && !selected;
    const g = el('g', { opacity: dim ? 0.45 : 1 }, L);

    if (selected) {
      for (const run of cableRuns(S.track, m, hw)) {
        const long = run.cm > 50;
        const x0 = run.x0 ?? m.x, y0 = run.y0 ?? m.y;
        el('line', { x1: x0, y1: y0, x2: run.x, y2: run.y, stroke: long ? '#d01012' : col, 'stroke-width': run.kind === 'signal' ? 0.7 : 0.5, 'stroke-dasharray': run.kind === 'signal' ? '3 1' : '1.5 1.2' }, C);
        const t = el('text', { x: (x0 + run.x) / 2, y: (y0 + run.y) / 2, class: 'label small', fill: long ? '#d01012' : '#1f2328' }, C);
        t.textContent = `${Math.round(run.cm)} cm`;
      }
    }
    // sites + sensors
    hw.sites.forEach((site, si) => {
      const c = S.track.pose(site.center);
      if (site.nfc) {
        el('rect', { x: c.x - 3.5, y: c.y - 3.5, width: 7, height: 7, rx: 1, fill: 'none', stroke: '#7b3fa0', 'stroke-width': 0.6, transform: `rotate(${c.h} ${c.x} ${c.y})` }, g);
      }
      site.sensors.forEach((i) => {
        const p = S.track.pose(hw.sensors[i].pos), on = sensorOn(m, i);
        el('rect', { x: p.x - 0.9, y: p.y - 4.6, width: 1.8, height: 9.2, rx: 0.5, fill: on ? '#f2cd37' : col, stroke: '#1f2328', 'stroke-width': 0.25, transform: `rotate(${p.h} ${p.x} ${p.y})` }, g);
      });
      if (S.tab === 'modules' && selected) {
        const t = el('text', { x: c.x, y: c.y - 6, class: 'label small', 'text-anchor': 'middle' }, g);
        t.textContent = `site ${si + 1}${site.pair ? ' ⇄' : ''}${site.nfc ? ' NFC' : ''}`;
      }
    });
    // servo links
    (m.servos || []).forEach((sv, i) => {
      let x, y;
      if (sv.crossing) {
        if (!sv.at || !S.track.piece(sv.at.id)) return;
        const q = S.track.pose(sv.at), a = (q.h - 90) * Math.PI / 180;
        x = q.x + 24 * Math.cos(a) + 10 * Math.cos(q.h * Math.PI / 180); y = q.y + 24 * Math.sin(a) + 10 * Math.sin(q.h * Math.PI / 180);
      } else {
        const pc = S.track.piece(sv.piece);
        if (!pc) return;
        const p = pathPose(pc, 0, 8);
        const a = (p.h + (pc.m ? 90 : -90)) * Math.PI / 180;
        x = p.x + 7.5 * Math.cos(a); y = p.y + 7.5 * Math.sin(a);
      }
      el('circle', { cx: x, cy: y, r: 2.4, fill: col, stroke: '#fff', 'stroke-width': 0.5 }, g);
      const t = el('text', { x, y: y + 1.1, 'text-anchor': 'middle', 'font-size': 3, fill: '#fff', 'font-weight': 700 }, g);
      t.textContent = `S${i + 1}`;
    });
    // signal heads
    for (const h of hw.heads) {
      const p = S.track.pose(h.head.at);
      const travel = p.h + (h.head.dir > 0 ? 0 : 180);
      const postTravel = p.h + (h.postDir > 0 ? 0 : 180);
      const a = (postTravel - 90) * Math.PI / 180;       // the post stands left of its main direction
      const along = h.twin === null ? 0 : (h.twin === 0 ? -0.8 : 0.8);   // each head extends away from its own direction, so twins sit back to back
      const t0 = postTravel * Math.PI / 180;
      const x = p.x + 7 * Math.cos(a) + along * Math.cos(t0), y = p.y + 7 * Math.sin(a) + along * Math.sin(t0);
      const n = h.head.lights, aspect = headAspect(m, h);
      const order = n === 2 ? ['R', 'G'] : ['R', 'A', 'G'];
      const hg = el('g', { transform: `translate(${x} ${y}) rotate(${travel + 90})` }, g);
      el('line', { x1: 0, y1: 0, x2: 0, y2: 4, stroke: '#555', 'stroke-width': 0.6 }, hg);
      el('rect', { x: -1.8, y: -n * 2.6 - 0.6, width: 3.6, height: n * 2.6 + 1.2, rx: 1.6, fill: '#1b1d20', stroke: col, 'stroke-width': 0.5 }, hg);
      order.forEach((lamp, i) => {
        const lit = aspect === lamp;
        el('circle', { cx: 0, cy: -n * 2.6 + 1.3 + i * 2.6, r: 0.95, fill: lit ? LAMP[lamp] : '#3a3d42' }, hg);
      });
      // arrow showing which direction the signal applies to
      el('path', { d: 'M-1.2,6.2 L0,4.6 L1.2,6.2', fill: 'none', stroke: col, 'stroke-width': 0.4 }, hg);
      if (S.tab === 'modules' && selected && h.twin !== 1) {
        const lb = el('text', { x: x + 4 * Math.cos(a), y: y + 4 * Math.sin(a) + 1, class: 'label small', 'text-anchor': 'middle' }, g);
        lb.textContent = `${h.chain + 1}.${h.pos + 1}`;
      }
    }
    // module box
    const mg = el('g', { transform: `translate(${m.x} ${m.y})`, class: 'module-box', 'data-uid': m.uid }, L);
    el('rect', { x: -9, y: -4.5, width: 18, height: 9, rx: 1.2, fill: col, stroke: selected ? '#f2cd37' : '#fff', 'stroke-width': selected ? 1 : 0.6 }, mg);
    for (const sx of [-4, 0, 4]) el('circle', { cx: sx, cy: -1.5, r: 1.1, fill: 'rgba(255,255,255,.25)' }, mg);
    const t = el('text', { x: 0, y: 3, 'text-anchor': 'middle', 'font-size': 2.3, fill: '#fff', 'font-weight': 700 }, mg);
    t.textContent = modId(m).slice(0, 16);
    if (hw.warnings.length && S.tab === 'modules') el('circle', { cx: 8.5, cy: -4, r: 1.6, fill: '#f2cd37', stroke: '#1f2328', 'stroke-width': 0.3 }, mg);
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
}

function updateHint() {
  const m = S.mode;
  let h = '';
  if (m?.kind === 'placeSite') h = `Click the track to place a ${m.pair ? 'sensor pair (direction and speed)' : 'single sensor'}. Esc to cancel.`;
  else if (m?.kind === 'placeHead') h = `Click beside the track: the signal goes on that side and faces trains that keep it on their left${m.both ? ', with a second head facing the other way' : ''}. It joins the end of chain ${m.chain + 1}. Esc to cancel.`;
  else if (m?.kind === 'linkServo') h = 'Click a set of points, or a level crossing for its barriers, to drive with this servo. Esc to cancel.';
  else if (m?.kind === 'moveModule') h = 'Click where the module sits on the layout. Esc to cancel.';
  else if (m?.kind === 'addTrain') h = 'Click the track to put a train there (it faces along the track). Esc to cancel.';
  else if (m?.kind === 'placeTrain') h = `Click the track where the front of ${S.layout.trains.find((t) => t.uid === m.uid)?.name || 'the train'} is. It faces the way the track was laid; press Reverse afterwards if not. Esc to cancel.`;
  else if (m?.kind === 'placePlatform') h = 'Click beside the track: the platform goes on that side, centred where you click. Esc to cancel.';
  else if (m?.kind === 'placeCrossing') h = 'Click the track where the road crosses it. Esc to cancel.';
  else if (m?.kind === 'xingLights') h = 'Click the level crossing whose lights are on this chain. Esc to cancel.';
  else if (S.tab === 'track') h = S.layout.pieces.length ? 'Pick a piece to attach it at the yellow connector. Drag a piece to move its group. F flip · T turn around · R rotate group · Del delete' : 'Pick a piece to start, or choose an example from File.';
  else if (S.tab === 'run') h = 'Click points to switch them. Shift-click a section to mark it occupied or free.';
  $('#hint').textContent = h;
  $('#svg').classList.toggle('placing', !!m);
}

// ---------------------------------------------------------------------------
// side panels
function renderSide() {
  const side = $('#side');
  side.replaceChildren();
  ({ track: sideTrack, modules: sideModules, trains: sideTrains, run: sideRun, system: sideSystem })[S.tab](side);
}

function html(parent, str) { const d = document.createElement('div'); d.innerHTML = str; parent.append(...d.childNodes); return parent; }

function sideTrack(side) {
  html(side, '<h2>Pieces</h2>');
  const groups = [
    ['Straights', [['S16'], ['S8'], ['S4']]],
    ['LEGO curves and switches', [['C40', true], ['C40', false], ['SW', true], ['SW', false], ['X90']]],
    ['Wide curves (third party)', [['C56', true], ['C56', false], ['C72', true], ['C72', false], ['C88', true], ['C88', false], ['C104', true], ['C104', false], ['C120', true], ['C120', false]]],
  ];
  for (const [title, items] of groups) {
    html(side, `<div class="muted" style="margin:8px 0 4px">${title}</div>`);
    const pal = document.createElement('div'); pal.className = 'palette'; side.append(pal);
    for (const [t, left] of items) {
      const def = PIECES[t];
      const b = document.createElement('button'); b.className = 'piece-btn';
      b.append(pieceIcon(t, left));
      const label = def.isSwitch ? `Switch ${left ? 'L' : 'R'}` : def.group === 'Curves' ? `R${def.r} ${left ? 'L' : 'R'}` : def.name.replace('Straight ', 'S');
      html(b, `<span>${label}</span>${def.third ? '<span class="third">3rd party</span>' : ''}`);
      b.title = `${def.name}${def.part ? ` — ${def.part}` : ''}`;
      b.onclick = () => addPiece(t, !!left);
      pal.append(b);
    }
  }
  html(side, '<div class="muted" style="margin:8px 0 4px">Stations and crossings</div>');
  const sc = document.createElement('div'); sc.className = 'row';
  for (const [label, mode] of [['+ Platform', 'placePlatform'], ['+ Level crossing', 'placeCrossing']]) {
    const b = document.createElement('button'); b.className = 'btn small'; b.textContent = label;
    b.onclick = () => setMode({ kind: mode });
    sc.append(b);
  }
  side.append(sc);

  const obj = S.sel.obj && (S.sel.obj.kind === 'platform' ? S.layout.platforms : S.layout.crossings).find((o) => o.uid === S.sel.obj.uid);
  const pc = S.sel.piece != null ? S.track.piece(S.sel.piece) : null;
  html(side, '<h2>Selected</h2>');
  if (obj) {
    const f = (label, value, type, onchange, extra = {}) => {
      const w = html(document.createElement('label'), label); w.className = 'field';
      const i = document.createElement('input'); i.type = type; i.value = value; Object.assign(i, extra);
      i.onchange = () => { snapshot(); onchange(type === 'number' ? +i.value : i.value.trim()); changed(); renderAll(); };
      w.append(i); side.append(w);
    };
    if (S.sel.obj.kind === 'platform') {
      const names = [...new Set(S.layout.platforms.map((p) => p.station).filter(Boolean))];
      f('Station name', obj.station || '', 'text', (v) => { obj.station = v; }, { list: 'stationNames' });
      if (!document.getElementById('stationNames')) document.body.append(Object.assign(document.createElement('datalist'), { id: 'stationNames' }));
      $('#stationNames').innerHTML = names.map((n) => `<option value="${esc(n)}">`).join('');
      f('Platform length (studs)', obj.len || 96, 'number', (v) => { obj.len = Math.max(32, Math.min(320, v || 96)); }, { min: 32, max: 320, step: 16 });
      f('Stop for (seconds)', obj.dwell ?? 8, 'number', (v) => { obj.dwell = Math.max(0, Math.min(300, v || 0)); }, { min: 0, max: 300 });
      html(side, `<div class="muted">${Math.round((obj.len || 96) * 0.8)} cm long. Trains on Auto that stop at stations halt with their front near the far end.</div>`);
    } else {
      f('Road name', obj.name || '', 'text', (v) => { obj.name = v; });
      html(side, '<div class="muted">Closes when a train is within about 55 cm, or a section next to it is occupied. On the Modules tab, link a servo to it for the barriers and add its lights to a signal chain.</div>');
    }
    const row = document.createElement('div'); row.className = 'row';
    if (S.sel.obj.kind === 'platform') {
      const fl = document.createElement('button'); fl.className = 'btn small'; fl.textContent = 'Other side of the track';
      fl.onclick = () => { snapshot(); obj.side = -(obj.side || 1); changed(); renderAll(); };
      row.append(fl);
    }
    const del = document.createElement('button'); del.className = 'btn small red'; del.textContent = 'Delete';
    del.onclick = () => {
      snapshot();
      if (S.sel.obj.kind === 'platform') S.layout.platforms = S.layout.platforms.filter((o) => o !== obj);
      else {
        S.layout.crossings = S.layout.crossings.filter((o) => o !== obj);
        for (const m of S.layout.modules) { m.servos = m.servos.filter((s) => s.crossing !== obj.uid); m.chains = m.chains.map((ch) => ch.filter((h) => h.xing !== obj.uid)); }
      }
      S.sel.obj = null; changed(); renderAll();
    };
    row.append(del); side.append(row);
  } else if (pc) {
    const def = PIECES[pc.t];
    html(side, `<div class="kv"><b>Piece</b><span>${esc(def.name)}${def.isSwitch || def.group === 'Curves' ? (pc.m ? ' (left)' : ' (right)') : ''}</span><b>Part</b><span>${esc(def.part || '')}</span></div>`);
    const row = html(document.createElement('div'), '');
    row.className = 'row';
    const btn = (label, fn, cls = 'btn small') => { const b = document.createElement('button'); b.className = cls; b.textContent = label; b.onclick = fn; row.append(b); };
    btn('Flip (F)', () => flipSelected());
    btn('Turn around (T)', () => turnSelected());
    btn('Rotate group (R)', () => rotateGroup());
    btn('Delete', () => deleteSelected(), 'btn small red');
    if (def.isSwitch) btn(pc.st ? 'Default: diverging' : 'Default: straight', () => { snapshot(); pc.st = pc.st ? 0 : 1; changed(); renderAll(); });
    side.append(row);
  } else html(side, '<div class="muted">Click a piece on the plan to select it.</div>');

  const open = S.track.openConns().length;
  html(side, `<h2>Layout</h2><div class="kv"><b>Pieces</b><span>${S.layout.pieces.length}</span><b>Open ends</b><span>${open ? `${open} (green circles)` : 'none, every end connects'}</span></div>`);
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

function sideModules(side) {
  const row = html(document.createElement('div'), '<h2>Modules</h2>');
  side.append(row);
  const add = document.createElement('button'); add.className = 'btn primary'; add.textContent = '+ Add module';
  add.onclick = () => {
    snapshot();
    const n = S.layout.modules.length + 1;
    const m = { uid: `m${Date.now().toString(36)}`, name: `module-${n}`, mac: '', x: view.cx, y: view.cy, sites: [], servos: [], chains: [[], []] };
    S.layout.modules.push(m); S.modSel = m.uid;
    S.mode = { kind: 'moveModule', uid: m.uid };
    changed(); renderAll();
  };
  side.append(add);

  const discovered = discoveredModules();
  for (const m of S.layout.modules) {
    const hw = moduleHw(S.track, m), sel = S.modSel === m.uid;
    const card = document.createElement('div'); card.className = `card${sel ? ' sel' : ''}`;
    card.onclick = (e) => { if (e.target === card || e.target.tagName === 'H3') { S.modSel = m.uid; renderAll(); } };
    html(card, `<h3><span class="dot" style="background:${modColour(m)}"></span>${esc(modId(m))}<span class="muted" style="margin-left:auto">${hw.sensors.length} IR · ${(m.servos || []).length} servo · ${hw.chainPixels[0] + hw.chainPixels[1]} px</span></h3>`);
    if (sel) {
      const f = (label, value, onchange, list) => {
        const w = html(document.createElement('label'), `${label}`); w.className = 'field';
        const i = document.createElement('input'); i.value = value; if (list) i.setAttribute('list', list);
        i.onchange = () => { snapshot(); onchange(i.value.trim()); changed(); renderAll(); };
        w.append(i); card.append(w);
      };
      f('Name (its MQTT id)', m.name, (v) => { m.name = v.replace(/[^\w-]/g, '-'); });
      f('Hardware (MAC from the bridge)', m.mac, (v) => { m.mac = v.toLowerCase().replace(/[^0-9a-f]/g, ''); }, 'macList');
      if (!document.getElementById('macList')) document.body.append(Object.assign(document.createElement('datalist'), { id: 'macList' }));
      $('#macList').innerHTML = discovered.map((d) => `<option value="${d}">`).join('');

      const sec = (title) => html(card, `<div class="muted" style="margin:10px 0 2px;font-weight:600">${title}</div>`);
      const item = (text, actions) => {
        const it = html(document.createElement('div'), `<span class="grow">${text}</span>`); it.className = 'item';
        for (const [label, fn, cls] of actions) { const b = document.createElement('button'); b.className = cls || 'btn small'; b.textContent = label; b.onclick = (e) => { e.stopPropagation(); fn(); }; it.append(b); }
        card.append(it);
      };
      const btnRow = (btns) => { const r = document.createElement('div'); r.className = 'row'; for (const [label, fn] of btns) { const b = document.createElement('button'); b.className = 'btn small'; b.textContent = label; b.onclick = (e) => { e.stopPropagation(); fn(); }; r.append(b); } card.append(r); };

      sec('Detection sites');
      hw.sites.forEach((s, i) => item(`Site ${i + 1}: ${s.pair ? 'pair' : 'single'} (IR ${s.sensors.map((x) => x + 1).join('+')})`, [
        [s.nfc ? 'NFC ✓' : 'NFC', () => { snapshot(); m.sites[i].nfc = !m.sites[i].nfc; changed(); renderAll(); }],
        ['✕', () => { snapshot(); m.sites.splice(i, 1); changed(); renderAll(); }, 'btn small red'],
      ]));
      btnRow([['+ Sensor pair', () => setMode({ kind: 'placeSite', uid: m.uid, pair: true })], ['+ Single sensor', () => setMode({ kind: 'placeSite', uid: m.uid, pair: false })]]);

      sec('Servos (points and crossing barriers)');
      (m.servos || []).forEach((sv, i) => item(`Servo ${i + 1} → ${sv.crossing ? `crossing ${esc(S.layout.crossings.find((x) => x.uid === sv.crossing)?.name || '')} barriers` : `points #${sv.piece}`}`, [
        [sv.invert ? 'Inverted' : 'Normal', () => { snapshot(); sv.invert = !sv.invert; changed(); renderAll(); }],
        ['✕', () => { snapshot(); m.servos.splice(i, 1); changed(); renderAll(); }, 'btn small red'],
      ]));
      btnRow([['+ Link points or crossing', () => setMode({ kind: 'linkServo', uid: m.uid })]]);

      [0, 1].forEach((c) => {
        sec(`Signal chain ${c + 1} · ${hw.chainPixels[c]} of 16 pixels · wired module → ${c + 1}.1 → ${c + 1}.2 …`);
        const ch = m.chains[c] || [];
        ch.forEach((h, i) => item(h.xing ? `<b>${c + 1}.${i + 1}</b> crossing lights · ${esc(S.layout.crossings.find((x) => x.uid === h.xing)?.name || 'level crossing')} <span class="muted">(2 px)</span>` : `<b>${c + 1}.${i + 1}</b> ${h.lights}-light · ${h.both ? 'both ways' : 'one way'} <span class="muted">(${h.lights * (h.both ? 2 : 1)} px)</span>`, [
          ...(h.xing ? [] : [['Facing', () => { snapshot(); cycleFacing(h); changed(); renderAll(); }]]),
          ['▲', () => { if (i > 0) { snapshot(); [ch[i - 1], ch[i]] = [ch[i], ch[i - 1]]; changed(); renderAll(); } }],
          ['▼', () => { if (i < ch.length - 1) { snapshot(); [ch[i + 1], ch[i]] = [ch[i], ch[i + 1]]; changed(); renderAll(); } }],
          [`→${2 - c}`, () => { snapshot(); ch.splice(i, 1); (m.chains[1 - c] ||= []).push(h); changed(); renderAll(); }],
          ['✕', () => { snapshot(); ch.splice(i, 1); changed(); renderAll(); }, 'btn small red'],
        ]));
        btnRow([
          ['+ 3-light', () => setMode({ kind: 'placeHead', uid: m.uid, chain: c, lights: 3 })],
          ['+ 2-light', () => setMode({ kind: 'placeHead', uid: m.uid, chain: c, lights: 2 })],
          ['+ 3-light both ways', () => setMode({ kind: 'placeHead', uid: m.uid, chain: c, lights: 3, both: true })],
          ['+ 2-light both ways', () => setMode({ kind: 'placeHead', uid: m.uid, chain: c, lights: 2, both: true })],
          ...(S.layout.crossings.length ? [['+ Crossing lights', () => setMode({ kind: 'xingLights', uid: m.uid, chain: c })]] : []),
        ]);
      });

      for (const w of hw.warnings) html(card, `<div class="warnbox">${esc(w)}</div>`);
      const long = cableRuns(S.track, m, hw).filter((r) => r.cm > 50);
      if (long.length) html(card, `<div class="warnbox">${long.length} accessory cable run${long.length > 1 ? 's are' : ' is'} over 50 cm (shown red). Move the module closer or use longer leads.</div>`);

      btnRow([
        ['Move on plan', () => setMode({ kind: 'moveModule', uid: m.uid })],
        ['Send settings to module', () => pushCfg(m, hw)],
        ['Identify', () => activeBus()?.publish(`train/module/${modId(m)}/cmd/ident`, { ms: 5000 })],
        ['Delete module', () => { snapshot(); S.layout.modules = S.layout.modules.filter((x) => x !== m); changed(); renderAll(); toast(`Deleted ${modId(m)}. Ctrl+Z to undo.`); }],
      ]);
    }
    side.append(card);
  }
  if (!S.layout.modules.length) html(side, '<p class="muted">Add a module, place it next to the track, then give it sensors, point servos and signals. Each module has 4 IR inputs, 1 NFC reader, 2 servo outputs and 2 signal chains.</p>');
}

// one way -> the other way -> both ways (a back-to-back pair) -> one way ...
function cycleFacing(h) {
  if (h.both) { h.both = false; }
  else if (h.flipped) { h.both = true; h.flipped = false; h.dir = -h.dir; }
  else { h.dir = -h.dir; h.flipped = true; }
}

function discoveredModules() {
  const ctl = S.live?.ctl;
  return ctl ? [...ctl.modState.keys()].filter((k) => /^[0-9a-f]{12}$/.test(k)) : [];
}

function pushCfg(m, hw) {
  const bus = activeBus();
  if (!bus) { toast('Start Live mode (Run tab) to send settings to a real module.', 'warn'); return; }
  bus.publish(`train/module/${modId(m)}/cmd/cfg`, hw.cfg);
  toast(`Settings sent to ${modId(m)}: ${hw.sensors.length} sensors, ${hw.sites.length} sites, chains ${hw.chainPixels.join('/')} px. The module reboots to apply them.`);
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
  if (ctl) {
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
      for (const [mode, label] of [['auto', 'Auto'], ['manual', 'Manual']]) {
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
  if (ctl) {
    html(side, '<h2>Points</h2>');
    for (const [id, sw] of ctl.switches) {
      const link = ctl.servoLinks.get(id);
      const it = html(document.createElement('div'), `<span class="grow">#${id} ${link ? `· ${esc(link.mod)} servo ${link.i + 1}` : '<span class="muted">· manual</span>'}</span>`);
      it.className = 'item';
      const b = document.createElement('button'); b.className = 'btn small'; b.textContent = sw.moving ? 'moving…' : sw.pos ? 'Diverging' : 'Straight';
      b.onclick = () => { ctl.setSwitch(id, 1 - sw.pos, 'manual'); };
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

function addPiece(t, m) {
  snapshot();
  let pc;
  const target = targetConn();
  if (target) {
    pc = S.track.add(t, m, 0, target);
    pc.att = { k: 0, x: target.x, y: target.y, h: target.h };
  } else if (!S.layout.pieces.length || !S.track.openConns().length) {
    pc = S.track.addFree(t, Math.round(view.cx / 8) * 8, Math.round(view.cy / 8) * 8, 0, m);
  } else {
    const c = S.track.openConns()[0];
    pc = S.track.add(t, m, 0, c);
    pc.att = { k: 0, x: c.x, y: c.y, h: c.h };
  }
  selectNext(pc);
  changed(); renderAll();
}

function selectNext(pc) {
  S.sel.piece = pc.id;
  const def = PIECES[pc.t];
  const order = def.conns.map((_, k) => k).filter((k) => k !== (pc.att?.k ?? 0));
  const k = order.find((k) => !S.track.link.has(`${pc.id}:${k}`));
  S.sel.conn = k !== undefined ? `${pc.id}:${k}` : (S.track.openConns()[0] ? `${S.track.openConns()[0].id}:${S.track.openConns()[0].k}` : null);
}

function replaceSelected(fn) {
  const pc = S.track.piece(S.sel.piece);
  if (!pc) return;
  snapshot();
  fn(pc);
  S.track.rebuild();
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
    if (pc.att) { pc.att.k = (pc.att.k + 1) % n; Object.assign(pc, placeAt(pc.t, pc.m, pc.att.k, pc.att)); }
    else pc.r = (pc.r + 180) % 360;
  });
}

function rotateGroup() {
  const pc = S.track.piece(S.sel.piece);
  if (!pc) return;
  snapshot();
  const ids = S.track.component(pc.id);
  const group = S.layout.pieces.filter((p) => ids.has(p.id));
  const cx = group.reduce((a, p) => a + p.x, 0) / group.length, cy = group.reduce((a, p) => a + p.y, 0) / group.length;
  const a = 22.5 * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  for (const p of group) {
    const dx = p.x - cx, dy = p.y - cy;
    p.x = cx + dx * c - dy * s; p.y = cy + dx * s + dy * c; p.r = (p.r + 22.5) % 360; delete p.att;
  }
  moveAccessoriesWith(ids, (x, y) => ({ x: cx + (x - cx) * c - (y - cy) * s, y: cy + (x - cx) * s + (y - cy) * c }));
  S.track.rebuild(); changed(); renderAll();
}

function deleteSelected() {
  const id = S.sel.piece;
  if (id == null) return;
  snapshot();
  S.track.remove(id);
  // drop accessories that referenced it
  for (const m of S.layout.modules) {
    m.sites = m.sites.filter((s) => s.center.id !== id);
    m.servos = m.servos.filter((s) => s.piece !== id);
    m.chains = m.chains.map((ch) => ch.filter((h) => h.at.id !== id));
  }
  for (const t of S.layout.trains) if (t.at?.id === id) t.at = null;
  S.layout.platforms = S.layout.platforms.filter((x) => x.at.id !== id);
  S.layout.crossings = S.layout.crossings.filter((x) => x.at.id !== id);
  S.sel = { piece: null, conn: S.track.openConns()[0] ? `${S.track.openConns()[0].id}:${S.track.openConns()[0].k}` : null };
  changed(); renderAll();
}

function moveAccessoriesWith(ids, fn) {
  for (const m of S.layout.modules) {
    const anchored = (m.sites[0] && ids.has(m.sites[0].center.id)) || (m.chains.flat()[0] && ids.has(m.chains.flat()[0].at.id)) || (m.servos[0] && ids.has(m.servos[0].piece));
    if (anchored) Object.assign(m, fn(m.x, m.y));
  }
}

// ---------------------------------------------------------------------------
// pointer handling
let drag = null;
$('#svg').addEventListener('pointerdown', (e) => {
  const p = view.toWorld(e);
  drag = { start: p, sx: e.clientX, sy: e.clientY, moved: false, cx: view.cx, cy: view.cy, button: e.button };
  if (S.tab === 'track' && !S.mode && e.button === 0) {
    const near = S.track.nearest(p.x, p.y, 4.5);
    if (near) {
      drag.piece = near.id;
      drag.ids = S.track.component(near.id);
      drag.orig = S.layout.pieces.filter((pc) => drag.ids.has(pc.id)).map((pc) => ({ pc, x: pc.x, y: pc.y }));
      drag.mods = S.layout.modules.map((m) => ({ m, x: m.x, y: m.y }));
    }
  }
  $('#svg').setPointerCapture(e.pointerId);
});

$('#svg').addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) drag.moved = true;
  if (!drag.moved) return;
  if (drag.piece != null) {
    if (!drag.snap) { snapshot(); drag.snap = true; }
    const p = view.toWorld(e);
    const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    for (const o of drag.orig) { o.pc.x = o.x + dx; o.pc.y = o.y + dy; delete o.pc.att; }
    S.track.rebuild();
    renderTrack(); renderHandles();
  } else {
    view.cx = drag.cx - (e.clientX - drag.sx) / view.scale;
    view.cy = drag.cy - (e.clientY - drag.sy) / view.scale;
    view.apply();
  }
});

$('#svg').addEventListener('pointerup', (e) => {
  const d = drag; drag = null;
  if (!d) return;
  if (d.moved && d.piece != null) { snapGroup(d.ids); changed(); renderAll(); return; }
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

function onClick(p, e) {
  const m = S.mode;
  if (m) return placeClick(p, e);
  if (S.tab === 'track') {
    let bestC = null;
    for (const c of S.track.openConns()) {
      const d = Math.hypot(c.x - p.x, c.y - p.y);
      if (d < 4 && (!bestC || d < bestC.d)) bestC = { c, d };
    }
    if (bestC) { S.sel.conn = `${bestC.c.id}:${bestC.c.k}`; renderHandles(); return; }
    const hitObj = hitScenery(p);
    if (hitObj) { S.sel.obj = hitObj; S.sel.piece = null; renderAll(); return; }
    const near = S.track.nearest(p.x, p.y, 4.5);
    S.sel.piece = near ? near.id : null;
    S.sel.obj = null;
    renderAll();
  } else if (S.tab === 'modules') {
    const hit = S.layout.modules.find((mm) => Math.abs(mm.x - p.x) < 9 && Math.abs(mm.y - p.y) < 4.5);
    if (hit) { S.modSel = hit.uid; renderAll(); }
  } else if (S.tab === 'run') {
    const ctl = activeCtl();
    const near = S.track.nearest(p.x, p.y, 6);
    if (!near || !ctl) return;
    if (e.shiftKey) {
      const sec = ctl.sec.sectionAt(near.id, near.p, near.s);
      ctl.setOccupied(sec, ctl.occ[sec] ? 0 : 1, 'manual');
      ctl.update();
      return;
    }
    if (PIECES[S.track.piece(near.id).t].isSwitch) {
      const sw = ctl.switches.get(near.id);
      ctl.setSwitch(near.id, 1 - sw.pos, 'manual');
    }
  }
}

function setMode(m) { S.mode = m; updateHint(); }

function hitScenery(p) {
  for (const x of S.layout.crossings) {
    if (!S.track.piece(x.at.id)) continue;
    const q = S.track.pose(x.at);
    if (Math.hypot(q.x - p.x, q.y - p.y) < 8 && Math.hypot(q.x - p.x, q.y - p.y) > 2.5) return { kind: 'crossing', uid: x.uid };
  }
  for (const pl of S.layout.platforms) {
    if (!S.track.piece(pl.at.id)) continue;
    const pts = offsetPtsSide(sceneryPath(pl.at, pl.len || 96), (pl.side || 1) * 8.4);
    if (pts.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 3.6)) return { kind: 'platform', uid: pl.uid };
  }
  return null;
}

function placeClick(p) {
  const m = S.mode;
  const mod = S.layout.modules.find((x) => x.uid === m.uid);
  if (m.kind === 'moveModule') {
    snapshot(); mod.x = p.x; mod.y = p.y;
  } else if (m.kind === 'placeSite') {
    const near = S.track.nearest(p.x, p.y, 8);
    if (!near) return toast('Click on the track.');
    snapshot();
    mod.sites.push({ center: { id: near.id, p: near.p, s: +near.s.toFixed(2) }, pair: m.pair, nfc: false });
  } else if (m.kind === 'placeHead') {
    const near = S.track.nearest(p.x, p.y, 12);
    if (!near) return toast('Click next to the track.');
    const pose = S.track.pose(near);
    const hx = Math.cos(pose.h * Math.PI / 180), hy = Math.sin(pose.h * Math.PI / 180);
    const cross = hx * (p.y - pose.y) - hy * (p.x - pose.x);   // < 0: click is left of the path direction
    snapshot();
    (mod.chains[m.chain] ||= []).push({ at: { id: near.id, p: near.p, s: +near.s.toFixed(2) }, dir: cross < 0 ? 1 : -1, lights: m.lights, both: !!m.both });
  } else if (m.kind === 'linkServo' || m.kind === 'xingLights') {
    const xing = S.layout.crossings.find((x) => S.track.piece(x.at.id) && Math.hypot(S.track.pose(x.at).x - p.x, S.track.pose(x.at).y - p.y) < 12);
    if (m.kind === 'xingLights') {
      if (!xing) return toast('Click a level crossing.');
      snapshot();
      (mod.chains[m.chain] ||= []).push({ xing: xing.uid, at: { ...xing.at } });
    } else if (xing) {
      snapshot();
      mod.servos.push({ crossing: xing.uid, at: { ...xing.at }, invert: false });
    } else {
      const near = S.track.nearest(p.x, p.y, 8, (pc) => PIECES[pc.t].isSwitch);
      if (!near) return toast('Click a set of points or a level crossing.');
      snapshot();
      mod.servos.push({ piece: near.id, invert: false });
    }
  } else if (m.kind === 'placePlatform' || m.kind === 'placeCrossing') {
    const near = S.track.nearest(p.x, p.y, 14);
    if (!near) return toast('Click on or beside the track.');
    const pose = S.track.pose(near);
    const hx = Math.cos(pose.h * Math.PI / 180), hy = Math.sin(pose.h * Math.PI / 180);
    const cross = hx * (p.y - pose.y) - hy * (p.x - pose.x);
    snapshot();
    const at = { id: near.id, p: near.p, s: +near.s.toFixed(2) };
    if (m.kind === 'placePlatform') {
      const last = S.layout.platforms[S.layout.platforms.length - 1];
      const pl = { uid: `p${Date.now().toString(36)}`, station: last?.station || 'Station', at, len: 96, side: cross > 0 ? 1 : -1, dwell: 8 };
      S.layout.platforms.push(pl); S.sel.obj = { kind: 'platform', uid: pl.uid };
    } else {
      const x = { uid: `x${Date.now().toString(36)}`, name: '', at };
      S.layout.crossings.push(x); S.sel.obj = { kind: 'crossing', uid: x.uid };
    }
    S.sel.piece = null;
  } else if (m.kind === 'placeTrain') {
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
    return;
  } else if (m.kind === 'addTrain') {
    const near = S.track.nearest(p.x, p.y, 8);
    if (!near) return toast('Click on the track.');
    const n = S.layout.trains.length;
    const names = ['Emerald Express', 'Cargo Runner', 'Night Mail', 'Sunrise', 'Blue Comet'];
    const cfg = { uid: `04${Math.random().toString(16).slice(2, 14).toUpperCase()}`, name: names[n % names.length], colour: MOD_COLOURS[(n + 2) % MOD_COLOURS.length], cars: 3, speed: 34, at: { id: near.id, p: near.p, s: near.s }, dir: 1 };
    snapshot();
    S.layout.trains.push(cfg);
    if (S.sim) {
      S.sim.world.addTrain(cfg);
      const sec = S.sim.ctl.sec.sectionAt(near.id, near.p, near.s);
      S.sim.ctl.setOccupied(sec, S.sim.ctl.occ[sec] + 1, cfg.name);
    }
    S.mode = null; changed(); S.simStale = false; renderAll();
    return;
  }
  S.mode = null;
  changed(); renderAll();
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
    S.tab = b.dataset.tab; S.mode = null;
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
  if (e.key === 'Escape') { S.mode = null; updateHint(); return; }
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
void pathPoints;
