// Headless test: track geometry closes, and two trains run the example layout for
// five simulated minutes under signal control without colliding.
import assert from 'node:assert/strict';
import { Track } from '../web/js/layout.js';
import { PIECES } from '../web/js/pieces.js';
import { passingLoop, simpleOval } from '../web/js/templates.js';
import { LocalBus } from '../web/js/bus.js';
import { SimWorld, SimModule } from '../web/js/sim.js';
import { Controller } from '../web/js/controller.js';

const [x, y, h] = PIECES.SW.conns[2];
assert.ok(Math.abs(x - 32.693) < 0.01 && Math.abs(y - 12.955) < 0.01 && Math.abs(h - 22.5) < 0.01, 'switch geometry');
for (const make of [simpleOval, passingLoop]) {
  const L = make();
  assert.equal(new Track(L).openConns().length, 0, `${L.name} closes`);
}

const L = passingLoop();
const track = new Track(L), bus = new LocalBus(), world = new SimWorld(track, L);
const ctl = new Controller(bus, track, L, { clock: () => world.time });
clearInterval(ctl.timer);
world.modules = L.modules.map((m) => new SimModule(world, bus, m));
for (const t of L.trains) {
  world.addTrain(t);
  const s = ctl.sec.sectionAt(t.at.id, t.at.p, t.at.s);
  ctl.setOccupied(s, ctl.occ[s] + 1, t.name);
}
const dist = world.trains.map(() => 0);
const tick = () => new Promise((r) => setImmediate(r));
for (let i = 0; i < 6000; i++) {
  const v = world.trains.map((t) => t.v);
  world.step(0.05);
  v.forEach((vv, k) => { dist[k] += vv * 0.05; });
  if (i % 4 === 0) ctl.update();
  await tick();
  const [a, b] = world.trains.map((t) => t._cars.flat());
  for (const p of a) for (const q of b) {
    assert.ok(!(p.id === q.id && p.p === q.p && p.lo < q.hi && q.lo < p.hi), `collision at ${world.time.toFixed(1)} s`);
  }
}
for (const d of dist) assert.ok(d > 3000, `trains keep moving (${dist.map(Math.round)})`);
console.log('ok: geometry closes; 300 s simulated, distances', dist.map(Math.round));
process.exit(0);
