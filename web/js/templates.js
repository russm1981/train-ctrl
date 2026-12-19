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

// Oval with a passing loop on the top straight, two point modules, block signals and two trains.
// Traffic runs clockwise. Sections: west junction, main platform, loop platform, east junction, far side.
export function passingLoop() {
  const layout = emptyLayout();
  layout.name = 'Oval with passing loop';
  const tr = new Track(layout);
  const p0 = start(tr);
  const top = chain(tr, tr.conns.get(`${p0.id}:1`), ['SWL', ...Array(8).fill('S16'), 'SWR<']);
  const swA = top[0], swB = top[9];
  const rest = chain(tr, tr.conns.get(`${swB.id}:0`),
    ['S16', ...Array(8).fill('C40R'), ...Array(14).fill('S16'), ...Array(8).fill('C40R')]);
  const siding = chain(tr, tr.conns.get(`${swA.id}:2`), ['C40R', ...Array(6).fill('S16'), 'C40R']);
  tr.rebuild();

  const bottom = rest.slice(9, 23), left = rest.slice(23);
  const pos = (pc, s, p = 0) => ({ id: pc.id, p, s });
  const sig = (pc, s) => ({ at: pos(pc, s), dir: 1, lights: 3 });

  layout.modules = [
    {
      uid: 'm1', name: 'west-junction', mac: '', x: 32, y: -18,
      sites: [
        { center: pos(p0, 8), pair: false, nfc: true },
        { center: pos(top[1], 8), pair: false },
        { center: pos(siding[1], 8), pair: false },
      ],
      servos: [{ piece: swA.id, invert: false }],
      chains: [[sig(left[7], 12)], []],
    },
    {
      uid: 'm2', name: 'east-junction', mac: '', x: 176, y: -26,
      sites: [
        { center: pos(top[8], 8), pair: true },
        { center: pos(siding[6], 8), pair: false },
      ],
      servos: [{ piece: swB.id, invert: false }],
      chains: [[sig(top[7], 14), sig(siding[5], 14)], []],
    },
    {
      uid: 'm3', name: 'far-side', mac: '', x: 122, y: 68,
      sites: [{ center: pos(bottom[6], 8), pair: true, nfc: true }],
      servos: [{ crossing: 'x1', at: pos(bottom[9], 8), invert: false }],
      chains: [[{ ...sig(bottom[5], 14), both: true }], [{ xing: 'x1', at: pos(bottom[9], 8) }]],
    },
  ];
  layout.platforms = [
    { uid: 'p1', station: 'Westbrook', at: pos(top[4], 16), len: 96, side: 1, dwell: 8 },
    { uid: 'p2', station: 'Westbrook', at: pos(siding[2], 16), len: 96, side: -1, dwell: 8 },
  ];
  layout.crossings = [{ uid: 'x1', name: 'Mill Lane', at: pos(bottom[9], 8) }];
  layout.trains = [
    { uid: 't1', tag: '04A1B2C3D4E580', name: 'Crocodile', type: 'electric', carType: 'wagon', colour: '#3c7a3a', cars: 3, speed: 36, at: pos(bottom[13], 14), dir: 1, hub: '', mode: 'auto', cruise: 75, stations: false, port: 'A' },
    { uid: 't2', tag: '04F6E5D4C3B280', name: 'Horizon Express', type: 'highspeed', carType: 'coach', colour: '#c0392b', cars: 3, speed: 40, at: pos(top[6], 10), dir: 1, hub: '', mode: 'auto', cruise: 80, stations: true, port: 'A' },
  ];
  return layout;
}

export const TEMPLATES = { passingLoop, simpleOval };
