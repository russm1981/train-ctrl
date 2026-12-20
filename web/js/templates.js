// Starter layouts, built with the same attach logic as the editor.
import { emptyLayout, Track } from './layout.js';

// Chain pieces from an open connector. Items: 'S16', 'C40R', 'C40L', 'SWR', 'SWL' (attached at the
// points end), 'SWR<' / 'SWL<' (attached by the straight end, i.e. reversed). Returns the pieces added.
export function chain(track, from, items) {
  let target = from, added = [];
  for (const it of items) {
    const reversed = it.endsWith('<');
    const code = reversed ? it.slice(0, -1) : it;
    let t = code, m = false;
    if (/^C\d+[LR]$/.test(code)) { t = code.slice(0, -1); m = code.endsWith('L'); }
    if (code === 'SWR' || code === 'SWL') { t = 'SW'; m = code === 'SWL'; }
    const k = reversed ? 1 : 0;
    const pc = track.add(t, m, k, target);
    added.push(pc);
    const outK = reversed ? 0 : 1;
    target = track.conns.get(`${pc.id}:${outK}`);
  }
  return added;
}

function start(track, t = 'S16') {
  return track.addFree(t, 0, 0, 0, false);
}

export function simpleOval() {
  const layout = emptyLayout();
  layout.name = 'Simple oval';
  const tr = new Track(layout);
  const first = start(tr);
  chain(tr, tr.conns.get(`${first.id}:1`), ['S16', 'S16', ...Array(8).fill('C40R'), 'S16', 'S16', 'S16', ...Array(8).fill('C40R')]);
  return layout;
}

// Oval with a passing loop and a two-platform station on the top, a level crossing at the bottom,
// three modules and two trains. Traffic runs clockwise.
export function passingLoop() {
  const layout = emptyLayout();
  layout.name = 'Oval with passing loop';
  const tr = new Track(layout);
  const p0 = start(tr);
  const top = chain(tr, tr.conns.get(`${p0.id}:1`), ['SWL', ...Array(8).fill('S16'), 'SWR<']);
  const swA = top[0], swB = top[9];
  const bottomItems = Array(14).fill('S16');
  bottomItems[9] = 'LX';
  const rest = chain(tr, tr.conns.get(`${swB.id}:0`), ['S16', ...Array(8).fill('C40R'), ...bottomItems, ...Array(8).fill('C40R')]);
  const siding = chain(tr, tr.conns.get(`${swA.id}:2`), ['C40R', ...Array(6).fill('S16'), 'C40R']);
  tr.rebuild();
  const bottom = rest.slice(9, 23), left = rest.slice(23);
  const lx = bottom[9];
  lx.name = 'Mill Lane';
  const pos = (pc, s, p = 0) => ({ id: pc.id, p, s });
  const det = (id, pc, s) => ({ uid: id, at: pos(pc, s), auto: false });
  const sig = (id, pc, s, d) => ({ uid: id, at: pos(pc, s), dir: 1, lights: 3, both: false, det: d });

  layout.modules = [
    {
      uid: 'm1', name: 'west-junction', mac: '', x: 32, y: -18,
      detectors: [det('d1', p0, 8), det('d2', top[1], 8), det('d3', siding[1], 8)],
      nfc: 'd1',
      strings: [[sig('s1', left[7], 12, 'd1')], []],
      servos: [{ piece: swA.id, spot: 0, invert: false }],
    },
    {
      uid: 'm2', name: 'east-junction', mac: '', x: 176, y: -26,
      detectors: [det('d4', top[8], 4), det('d5', top[8], 12), det('d6', siding[6], 8)],
      nfc: null,
      strings: [[sig('s2', top[7], 14, 'd4'), sig('s3', siding[5], 14, 'd6')], []],
      servos: [{ piece: swB.id, spot: 0, invert: false }],
    },
    {
      uid: 'm3', name: 'far-side', mac: '', x: 122, y: 68,
      detectors: [det('d7', bottom[6], 4), det('d8', bottom[6], 12)],
      nfc: 'd7',
      strings: [[sig('s4', bottom[5], 14, 'd7')], [{ uid: 'i1', xing: lx.id, side: 0 }, { uid: 'i2', xing: lx.id, side: 1 }]],
      servos: [{ piece: lx.id, spot: 0, invert: false }, { piece: lx.id, spot: 1, invert: false }],
    },
  ];
  layout.platformSegs = [
    ...top.slice(2, 7).map((pc) => ({ piece: pc.id, side: 1, station: 'Westbrook' })),
    ...siding.slice(1, 6).map((pc) => ({ piece: pc.id, side: -1, station: 'Westbrook' })),
  ];
  layout.stations = [{ name: 'Westbrook', dwell: 8 }];
  layout.trains = [
    { uid: 't1', tag: '04A1B2C3D4E580', name: 'Crocodile', type: 'electric', carType: 'wagon', colour: '#3c7a3a', cars: 3, speed: 36, at: pos(bottom[13], 14), dir: 1, hub: '', mode: 'auto', cruise: 75, stations: false, port: 'A' },
    { uid: 't2', tag: '04F6E5D4C3B280', name: 'Horizon Express', type: 'highspeed', carType: 'coach', colour: '#c0392b', cars: 3, speed: 40, at: pos(top[6], 6), dir: 1, hub: '', mode: 'auto', cruise: 80, stations: true, port: 'A' },
  ];
  return layout;
}

export const TEMPLATES = { passingLoop, simpleOval };
