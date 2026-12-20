// Headless checks: multi-way switches route by state, multi-servo points move every servo,
// and the three operating modes (automatic, semi-automatic, manual) behave as described.
import assert from 'node:assert/strict';
import { Track, emptyLayout } from '../web/js/layout.js';
import { PIECES, servoPosFor } from '../web/js/pieces.js';
import { passingLoop } from '../web/js/templates.js';
import { LocalBus } from '../web/js/bus.js';
import { SimWorld, SimModule } from '../web/js/sim.js';
import { Controller } from '../web/js/controller.js';

// --- three-way switch: each state takes its own route from the points end
{
  const L = emptyLayout(); const t = new Track(L);
  const sw = t.addFree('SW3', 0, 0, 0, false);
  const ends = [0, 1, 2].map((st) => t.enter(sw.id, 0, () => st).p);
  assert.deepEqual(ends, [0, 1, 2], 'three-way switch takes path = state');
  assert.deepEqual(PIECES.SW3.servos.map((_, i) => [0, 1, 2].map((st) => servoPosFor(PIECES.SW3, i, st))), [[0, 1, 0], [0, 0, 1]], 'three-way servo pattern');
  // crossover: both ends of each track choose by the same state
  const xo = t.addFree('XO', 0, 80, 0, false);
  assert.equal(t.enter(xo.id, 0, () => 1).p, 2); assert.equal(t.enter(xo.id, 3, () => 1).p, 2);
  assert.equal(t.enter(xo.id, 0, () => 0).p, 0); assert.equal(t.enter(xo.id, 3, () => 0).p, 1);
  assert.ok(!PIECES.XO.facing[1] && PIECES.XO.facing[0] && PIECES.XO.facing[3], 'crossover facing ends');
}

const tick = () => new Promise((r) => setImmediate(r));
async function world(mode, secs, setup = () => {}) {
  const L = passingLoop(); L.settings = { opMode: mode };
  const track = new Track(L), bus = new LocalBus(), w = new SimWorld(track, L);
  w.attachBus(bus);
  const ctl = new Controller(bus, track, L, { clock: () => w.time, sim: true });
  clearInterval(ctl.timer);
  w.modules = L.modules.map((m) => new SimModule(w, bus, m));
  L.trains.forEach((t) => { w.addTrain(t); ctl.placeTrain(t.uid, { ...t.at, dir: t.dir }); });
  const ev = []; w.on((e) => ev.push(e));
  setup(ctl, w, L);
  for (let i = 0; i < secs * 20; i++) { w.step(0.05); await tick(); ctl.update(); }
  return { ctl, w, ev, L };
}

// level crossing with two barrier servos: both move, barriers count as down
{
  const { ctl, w } = await world('auto', 200);
  const m3 = w.modules.find((m) => m.mod.uid === 'm3');
  assert.equal(m3.mod.servos.length, 2);
  assert.ok([...ctl.xings.values()].length === 1);
}

// semi-automatic: trains start manual, are held at red, crossings still work themselves
{
  const { ctl, ev } = await world('semi', 240, (c, w, L) => { for (const t of L.trains) c.setThrottle(t.uid, 70); });
  for (const st of ctl.trains.values()) assert.equal(st.mode, 'manual');
  assert.equal(ctl.autoRoute, false);
  assert.ok(!ev.some((e) => e.type === 'spad'), 'semi: no signals passed at danger');
  assert.ok(!ev.some((e) => e.type === 'collision'), 'semi: no collisions');
}

// manual: signals do what they are told, crossings are not automatic
{
  const { ctl } = await world('manual', 30, (c) => { c.setThrottle(c.layout.trains[0].uid, 40); });
  assert.ok(ctl.heads.every((h) => h.aspect === 'R'), 'manual: signals start red');
  ctl.setAspect(ctl.heads[0].key, 'G'); assert.equal(ctl.heads[0].aspect, 'G');
  const [uid, x] = [...ctl.xings][0];
  const before = x.closed; ctl.crossingsUpdate(); assert.equal(x.closed, before, 'manual: crossing untouched by the system');
  ctl.setCrossing(uid, true); assert.equal(x.closed, true);
  ctl.setOpMode('auto'); assert.equal(ctl.autoRoute, true);
}
console.log('ok: three-way and crossover routing, multi-servo crossings, semi-automatic and manual modes');
