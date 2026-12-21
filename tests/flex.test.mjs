// LEGO flexible track: piece types made on demand, gap solving, parts list.
import assert from 'assert';
import { PIECES, solveFlex, flexKey, worldConns } from '../web/js/pieces.js';
import { Track, emptyLayout } from '../web/js/layout.js';

assert.ok(PIECES['FX:0'].flex === 1 && Math.abs(PIECES['FX:0'].conns[1][0] - 4) < 1e-9, 'one straight segment is 4 studs');
const c = PIECES['FX:5.625,5.625,5.625,5.625'].conns[1], r = PIECES.C40.conns[1];
assert.ok(Math.abs(c[2] - r[2]) < 1e-6 && Math.hypot(c[0] - r[0], c[1] - r[1]) < 0.4, 'four bent segments make about an R40 curve');

// a straight 16-stud gap closes with four straight segments, and the ends link up
const L = emptyLayout(), t = new Track(L);
const a = t.addFree('S16', 0, 0, 0), b = t.addFree('S16', 32, 0, 0);
const [ea] = worldConns(a).filter((x) => x.k === 1), [eb] = worldConns(b).filter((x) => x.k === 0);
const fit = solveFlex(ea, eb);
assert.ok(fit.ok && fit.n === 4, `16-stud gap: ${JSON.stringify(fit)}`);
const f = t.add(flexKey(fit.bends), false, 0, ea);
assert.strictEqual(t.openConns().length, 2, 'only the two outer ends are left open');
assert.deepStrictEqual(t.billOfMaterials().find((x) => x.key === 'FLEX')?.n, 4);

// a gap with a sideways step closes too, by bending
const s = solveFlex({ x: 0, y: 0, h: 0 }, { x: 24, y: 2, h: 180 });
assert.ok(s.ok, `24 x 2 gap: ${JSON.stringify(s)}`);
// but flexible track does not stretch: 10 studs can't be closed with 4-stud pieces
assert.ok(!solveFlex({ x: 0, y: 0, h: 0 }, { x: 10, y: 0, h: 180 }).ok, '10-stud gap is refused');
console.log('ok: flexible track pieces, gap closing and parts list');
