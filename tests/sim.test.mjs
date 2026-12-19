// Headless test: track geometry closes, and the controller drives two trains round the example
// layout for ten simulated minutes: no collisions, no signals passed at danger, trains keep
// moving, the passenger train calls at the station and the level crossing works.
import assert from 'node:assert/strict';
import { Track } from '../web/js/layout.js';
import { PIECES } from '../web/js/pieces.js';
import { passingLoop, simpleOval } from '../web/js/templates.js';
import { LocalBus } from '../web/js/bus.js';
import { SimWorld, SimModule } from '../web/js/sim.js';
import { Controller } from '../web/js/controller.js';

const [x, y, h] = PIECES.SW.conns[2];
assert.ok(Math.abs(x - 32.693) < 0.01 && Math.abs(y - 12.955) < 0.01 && Math.abs(h - 22.5) < 0.01, 'switch geometry');
for (const make of [simpleOval, passingLoop]) assert.equal(new Track(make()).openConns().length, 0, `${make.name} closes`);

const L = passingLoop();
const track = new Track(L), bus = new LocalBus(), world = new SimWorld(track, L);
world.attachBus(bus);
const ctl = new Controller(bus, track, L, { clock: () => world.time, sim: true });
clearInterval(ctl.timer);
world.modules = L.modules.map((m) => new SimModule(world, bus, m));
// worst case: real speeds 8% off the nominal ones, one fast and one slow
L.trains.forEach((t, i) => { const tr = world.addTrain(t); tr.bias = i ? 0.92 : 1.08; ctl.placeTrain(t.uid, { ...t.at, dir: t.dir }); });
const events = [], logs = [];
world.on((e) => events.push({ ...e, t: world.time }));
ctl.on((e) => { if (e.type === 'log') logs.push(`${world.time.toFixed(1)} ${e.msg}`); });
const dist = world.trains.map(() => 0);
let xingClosed = 0;
const tick = () => new Promise((r) => setImmediate(r));
const SECONDS = Number(process.env.SIM_SECONDS || 600);
for (let i = 0; i < SECONDS * 20; i++) {
  const v = world.trains.map((t) => t.v);
  world.step(0.05);
  v.forEach((vv, k) => { dist[k] += vv * 0.05; });
  if (i % 4 === 0) ctl.update();
  if ([...world.crossings.values()].some(Boolean)) xingClosed++;
  await tick();
}
const bad = events.filter((e) => ['collision', 'spad', 'buffer'].includes(e.type));
if (process.env.VERBOSE) console.log(logs.join('\n'), '\n', events);
assert.deepEqual(bad, [], `safety events: ${JSON.stringify(bad)}`);
for (const d of dist) assert.ok(d > 3000, `trains keep moving (${dist.map(Math.round)})`);
const calls = logs.filter((l) => l.includes('calling at Westbrook')).length;
assert.ok(calls >= 3, `station calls: ${calls}`);
assert.ok(xingClosed > 0, 'level crossing closed at least once');
console.log(`ok: geometry closes; ${SECONDS} s driven by the controller, distances ${dist.map(Math.round)}, ${calls} station calls, crossing closed ${(xingClosed / 20).toFixed(0)} s, calibration ${[...ctl.trains.values()].map((s) => s.cal.toFixed(1))}`);
process.exit(0);
