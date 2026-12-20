// A module as placed on the plan, and what that means for the real board.
//
// module = { uid, name, mac, x, y,
//   detectors: [{ uid, at, auto }]            up to 3 TCRT5000 detectors
//   nfc: detector uid | null                   the PN5180 sits with one detector
//   strings: [[item...], [item...]]            two daisy-chained signal strings
//     item = { uid, at, dir, lights: 3|2, both, det, plain }   a signal (det: its detector's uid;
//                                                              plain: a signal with no detector of its own)
//          | { uid, xing: pieceId, side: 0|1 }                 one side of a level crossing's lights (2 pixels)
//   servos: [{ piece, spot, invert }] }        up to 2: one servo spot each on a switch or a level crossing
//
// Two detectors of one module within 12 studs of each other become a pair (direction + speed).

import { pieceLabel } from './pieces.js';

export const LIMITS = { detectors: 3, nfc: 1, strings: 2, perString: 5, servos: 2 };
export const STUD_CM = 0.8;
export const SIGNAL_DET_OFFSET = 6;    // studs from a signal to its detector, in the signal's direction
const PAIR_MAX = 12, PAIR_MIN = 3;

export const modId = (m) => (m.name || m.mac || m.uid).trim();
export const uid = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

// Heads a string item uses: a signal facing both ways is two heads back to back.
export const itemHeads = (it) => (it.xing ? 1 : it.both ? 2 : 1);
export const itemPixels = (it) => (it.xing ? 2 : it.lights * (it.both ? 2 : 1));
export const stringHeads = (s) => (s || []).reduce((t, it) => t + itemHeads(it), 0);

export function usage(mod) {
  return {
    detectors: (mod.detectors || []).length,
    nfc: mod.nfc ? 1 : 0,
    strings: (mod.strings || [[], []]).map(stringHeads),
    servos: (mod.servos || []).length,
  };
}

// Is position q within a route's spans? Returns the distance along the route, or -1.
function along(spans, q) {
  for (const sp of spans) {
    if (sp.id !== q.id || sp.p !== q.p) continue;
    if (q.s < Math.min(sp.s0, sp.s1) - 0.01 || q.s > Math.max(sp.s0, sp.s1) + 0.01) continue;
    return sp.d0 + Math.abs(q.s - sp.s0);
  }
  return -1;
}

export function moduleHw(track, mod) {
  const dets = (mod.detectors || []).filter((d) => track.piece(d.at.id));
  const sensors = dets.map((d) => ({ pos: d.at, uid: d.uid }));

  // pair up detectors that sit close together along the track
  const used = new Set(), sites = [];
  for (let i = 0; i < dets.length; i++) {
    if (used.has(i)) continue;
    let pair = null;
    for (const dir of [1, -1]) {
      const r = track.route({ ...dets[i].at, dir }, PAIR_MAX, () => 0);
      for (let j = 0; j < dets.length && !pair; j++) {
        if (j === i || used.has(j)) continue;
        const d = along(r.spans, dets[j].at);
        if (d >= PAIR_MIN) pair = { j, d, back: dir < 0 };
      }
      if (pair) break;
    }
    if (pair) {
      used.add(i); used.add(pair.j);
      const [a, b] = pair.back ? [pair.j, i] : [i, pair.j];
      const mid = track.route({ ...dets[a].at, dir: 1 }, pair.d / 2, () => 0);
      const last = mid.spans[mid.spans.length - 1];
      // the centre's own path direction decides which sensor is "first"
      const order = last.dir > 0 ? [a, b] : [b, a];
      sites.push({ center: { id: last.id, p: last.p, s: last.s1 }, pair: true, spacing: pair.d, sensors: order, nfc: [a, b].some((k) => dets[k].uid === mod.nfc) });
    } else {
      used.add(i);
      sites.push({ center: dets[i].at, pair: false, spacing: 0, sensors: [i], nfc: dets[i].uid === mod.nfc });
    }
  }
  const nfcSite = sites.findIndex((s) => s.nfc);
  sites.forEach((s, si) => s.sensors.forEach((k) => { sensors[k].site = si; }));

  // signal strings: pixel offsets follow the order along the string
  const heads = [], xlights = [], chainPixels = [];
  (mod.strings || [[], []]).forEach((chain, c) => {
    let off = 0;
    chain.forEach((h, pos) => {
      if (h.xing) { xlights.push({ chain: c, offset: off, pos, xing: `lx${h.xing}`, piece: h.xing }); off += 2; return; }
      if (!track.piece(h.at.id)) return;
      heads.push({ chain: c, offset: off, pos, twin: h.both ? 0 : null, head: h, postDir: h.dir, item: h });
      off += h.lights;
      if (h.both) {
        heads.push({ chain: c, offset: off, pos, twin: 1, head: { ...h, dir: -h.dir }, postDir: h.dir, item: h });
        off += h.lights;
      }
    });
    chainPixels[c] = off;
  });
  while (chainPixels.length < 2) chainPixels.push(0);

  const nfcMask = nfcSite >= 0 ? sites[nfcSite].sensors.reduce((m, i) => m | (1 << i), 0) : 0;
  const cfg = {
    set: {
      name: modId(mod).slice(0, 23),
      ir: { n: sensors.length },
      sites: sites.map((s) => (s.pair ? [s.sensors[0], s.sensors[1], Math.round(s.spacing * 8)] : [s.sensors[0], -1, 0])),
      nfc: { en: nfcSite >= 0 ? 1 : 0, sens: nfcMask },
      chain: { 0: { n: chainPixels[0] }, 1: { n: chainPixels[1] } },
    },
  };
  return { sensors, sites, nfcSite, heads, xlights, chainPixels, cfg };
}

// Cable runs from the module to each accessory, as straight-line distances.
export function cableRuns(track, mod) {
  const runs = [];
  const from = { x: mod.x, y: mod.y };
  const add = (kind, pose, label, start = from) => runs.push({ kind, x0: start.x, y0: start.y, x: pose.x, y: pose.y, cm: Math.hypot(pose.x - start.x, pose.y - start.y) * STUD_CM, label });
  for (const d of mod.detectors || []) if (track.piece(d.at.id)) add('ir', track.pose(d.at), 'detector');
  for (const sv of mod.servos || []) {
    const pc = track.piece(sv.piece);
    const sp = pc && track.servoSpotOf(pc, sv.spot || 0);
    if (sp) add('servo', sp, sp.label ? `servo · ${sp.label.toLowerCase()}` : 'servo');
  }
  (mod.strings || []).forEach((chain, c) => {
    let prev = from;
    chain.forEach((h, i) => {
      const pc = track.piece(h.xing || h.at?.id);
      if (!pc) return;
      const q = h.xing ? track.servoSpotOf(pc, h.side || 0) : track.pose(h.at);
      add('signal', q, `string ${c + 1}.${i + 1}`, prev);
      prev = q;
    });
  });
  return runs;
}

// Detectors (of any module) at or just beyond a position, in a direction.
export function detectorAhead(track, layout, at, dir, reach = SIGNAL_DET_OFFSET + 10) {
  const r = track.route({ ...at, dir }, reach, () => 0);
  for (const m of layout.modules) for (const d of m.detectors || []) {
    if (along(r.spans, d.at) >= 0) return { m, d };
  }
  return null;
}

// Things that will stop the layout working, or that the user probably wants to know.
export function checks(track, layout) {
  const out = [];
  for (const m of layout.modules) {
    const name = modId(m);
    if (!m.mac) out.push({ level: 'info', m, msg: `${name} isn't linked to a real module yet. With the Pi running, press the module's BOOT button.` });
    (m.strings || []).forEach((chain) => chain.forEach((h) => {
      if (h.xing || h.plain || !track.piece(h.at.id)) return;
      // a signal needs a detector at it or just beyond it, in each direction it faces
      for (const dir of h.both ? [h.dir, -h.dir] : [h.dir]) {
        if (!detectorAhead(track, layout, h.at, dir)) out.push({ level: 'warn', m, item: h, msg: `A signal on ${name} has no detector just past it, so it can't tell when a train has gone by. Give that module a free detector, or drop one within 16 studs beyond the signal.` });
      }
    }));
  }
  for (const pc of layout.pieces) {
    const spots = track.servoSpotsOf(pc);
    if (!spots.length) continue;
    const taken = new Set(layout.modules.flatMap((m) => (m.servos || []).filter((s) => s.piece === pc.id).map((s) => s.spot || 0)));
    const name = pieceLabel(pc), ref = pc.name || `#${pc.id}`;
    if (pc.t === 'LX' && taken.size < spots.length) out.push({ level: 'info', msg: `Level crossing ${ref} has ${taken.size} of its ${spots.length} barrier servos: drag a module's servo into each barrier's circle.` });
    else if (pc.t !== 'LX' && taken.size && taken.size < spots.length) out.push({ level: 'warn', msg: `${name} ${ref} has ${taken.size} of its ${spots.length} servos, so the controller can't set all of it: add a servo to each circle, or remove them all and set it by hand.` });
  }
  return out;
}
