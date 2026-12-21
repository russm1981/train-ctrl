// Russ's layout from Dec 2026: three trains, a passing loop, both-way signals with detectors at the
// post, and a branch. Regression test for: a train placed over a sensor leaving a section occupied
// for ever; auto-routing swinging points between two waiting trains; points moved under a train that
// had been cleared; sensors seeing gaps between cars as new trains. Each seed must keep all three
// trains moving for ten minutes with no SPAD or collision. v2 (21 Dec) has both-way signals with
// detectors at the posts, and plain signals: a signal's block must end at the next signal.
import { readFileSync } from 'fs';
import assert from 'assert';
import { Track } from '../web/js/layout.js';
import { LocalBus } from '../web/js/bus.js';
import { SimWorld, SimModule } from '../web/js/sim.js';
import { Controller } from '../web/js/controller.js';
import { migrate } from '../web/js/migrate.js';

const tick = () => new Promise((r) => setImmediate(r));
const rnd = Math.random;
for (const [fx, seed] of [['three-trains', 0], ['three-trains', 1], ['three-trains', 3], ['three-trains', 5], ['three-trains-v2', 0], ['three-trains-v2', 2]]) {
  let x = seed * 9301 + 7; Math.random = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const L = migrate(JSON.parse(readFileSync(new URL(`./fixtures/${fx}.json`, import.meta.url))));
  const track = new Track(L), bus = new LocalBus(), w = new SimWorld(track, L); w.attachBus(bus);
  const ctl = new Controller(bus, track, L, { clock: () => w.time, sim: true }); clearInterval(ctl.timer);
  w.modules = L.modules.map((m) => new SimModule(w, bus, m));
  L.trains.forEach((t) => { w.addTrain(t); ctl.placeTrain(t.uid, { ...t.at, dir: t.dir }); });
  const bad = []; w.on((e) => { if (e.type === 'spad' || e.type === 'collision') bad.push(`${w.time.toFixed(1)} ${JSON.stringify(e)}`); });
  const mid = {};
  for (let i = 0; i < 600 * 20; i++) {
    w.step(0.05); await tick(); ctl.update();
    if (i === 300 * 20) for (const st of ctl.trains.values()) mid[st.cfg.name] = st.odo || 0;
  }
  assert.deepStrictEqual(bad, [], `${fx} seed ${seed}: ${bad.join('; ')}`);
  for (const st of ctl.trains.values()) {
    assert.ok((st.odo || 0) - mid[st.cfg.name] > 1000, `${fx} seed ${seed}: ${st.cfg.name} stalled in the second five minutes (${st.status})`);
  }
}
Math.random = rnd;
console.log('ok: three trains keep running on both versions of the branch layout (6 runs, 10 min each), no SPADs or collisions');
