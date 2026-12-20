// Bring layouts saved by older versions up to the current format.
import { PIECES } from './pieces.js';
import { PLATFORM_OK } from './layout.js';
import { uid } from './hw.js';
import { upgradeTrain } from './trains.js';

export function migrate(layout, track) {
  layout.modules ||= [];
  layout.trains ||= [];
  layout.platformSegs ||= [];
  layout.stations ||= [];

  // v2 overlays: level crossings become LX track pieces, platforms become segments
  const lxOf = new Map();
  for (const x of layout.crossings || []) {
    const pc = track.piece(x.at.id);
    if (pc && (pc.t === 'S16' || pc.t === 'LX')) { pc.t = 'LX'; pc.name = x.name || pc.name || ''; lxOf.set(x.uid, pc.id); }
  }
  for (const pl of layout.platforms || []) {
    const seen = new Set();
    for (const dir of [1, -1]) {
      for (const sp of track.route({ ...pl.at, dir }, (pl.len || 96) / 2, () => 0).spans) {
        const pc = track.piece(sp.id);
        if (!pc || seen.has(pc.id) || !PLATFORM_OK(pc.t) || Math.abs(sp.s1 - sp.s0) < 4) continue;
        seen.add(pc.id);
        const side = (pl.side || 1) * (sp.dir === dir ? 1 : -1);
        layout.platformSegs.push({ piece: pc.id, side, station: pl.station || 'Station' });
      }
    }
    if (pl.station && !layout.stations.some((s) => s.name === pl.station)) layout.stations.push({ name: pl.station, dwell: pl.dwell ?? 8 });
  }
  delete layout.crossings;
  delete layout.platforms;

  // v2 modules: sites/chains -> detectors/strings
  for (const m of layout.modules) {
    if (m.sites) {
      m.detectors = [];
      m.nfc = null;
      for (const s of m.sites) {
        const at = [s.center];
        if (s.pair) at.splice(0, 1, track.offset({ ...s.center, dir: 1 }, -4, () => 0), track.offset({ ...s.center, dir: 1 }, 4, () => 0));
        const made = at.map((a) => ({ uid: uid('d'), at: a, auto: false }));
        m.detectors.push(...made);
        if (s.nfc && !m.nfc) m.nfc = made[0].uid;
      }
      delete m.sites;
    }
    if (m.chains) {
      m.strings = m.chains.map((ch) => ch.map((h) => (h.xing ? { uid: uid('i'), xing: lxOf.get(h.xing) } : { uid: uid('s'), at: h.at, dir: h.dir, lights: h.lights || 3, both: !!h.both, det: null })).filter((h) => !('xing' in h) || h.xing));
      delete m.chains;
    }
    m.strings ||= [[], []];
    m.detectors ||= [];
    m.servos = (m.servos || []).map((s) => (s.crossing ? { piece: lxOf.get(s.crossing), spot: 0, invert: !!s.invert } : { piece: s.piece, spot: s.spot || 0, invert: !!s.invert })).filter((s) => s.piece != null);
  }
  // one servo per spot: an older layout's single crossing servo becomes barrier A
  layout.settings = { opMode: 'auto', ...(layout.settings || {}) };
  layout.trains.forEach(upgradeTrain);
  for (const pc of layout.pieces) if (!PIECES[pc.t]) throw new Error(`unknown piece type ${pc.t}`);
  layout.version = 3;
  return layout;
}
