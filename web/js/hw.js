// What each placed module physically has: sensors, sites, NFC, servos and signal pixels,
// plus the "cfg" message that configures the real module to match.

export const PAIR_SPACING = 8;      // studs between the two sensors of a pair (64 mm)
export const MAX_SENSORS = 4;
export const STUD_CM = 0.8;

export const modId = (m) => (m.name || m.mac || m.uid).trim();

export function moduleHw(track, mod) {
  const straight = () => 0;
  const sensors = [], sites = [];
  for (const site of mod.sites || []) {
    const idx = [];
    if (site.pair) {
      const a = track.offset({ ...site.center, dir: 1 }, -PAIR_SPACING / 2, straight);
      const b = track.offset({ ...site.center, dir: 1 }, PAIR_SPACING / 2, straight);
      idx.push(sensors.push({ pos: a, site: sites.length }) - 1, sensors.push({ pos: b, site: sites.length }) - 1);
    } else {
      idx.push(sensors.push({ pos: site.center, site: sites.length }) - 1);
    }
    sites.push({ ...site, sensors: idx });
  }
  const nfcSite = sites.findIndex((s) => s.nfc);
  const heads = [], chainPixels = [];
  // Signals are daisy-chained: pixel offsets follow the order along the chain.
  // A signal facing both ways is two heads back to back on one post, wired one after the other.
  // Level-crossing lights are 2 pixels in the chain, flashing together while the crossing is closed.
  const xlights = [];
  (mod.chains || [[], []]).forEach((chain, c) => {
    let off = 0;
    chain.forEach((h, pos) => {
      if (h.xing) { xlights.push({ chain: c, offset: off, pos, xing: h.xing, at: h.at }); off += 2; return; }
      heads.push({ chain: c, offset: off, pos, twin: h.both ? 0 : null, head: h, postDir: h.dir });
      off += h.lights;
      if (h.both) {
        heads.push({ chain: c, offset: off, pos, twin: 1, head: { ...h, dir: -h.dir }, postDir: h.dir });
        off += h.lights;
      }
    });
    chainPixels[c] = off;
  });
  while (chainPixels.length < 2) chainPixels.push(0);

  const warnings = [];
  if (sensors.length > MAX_SENSORS) warnings.push(`${sensors.length} sensors placed, the board has ${MAX_SENSORS} inputs`);
  if (sensors.length === MAX_SENSORS) warnings.push('uses sensor 4 (J12), which is not fitted on the first boards');
  if (sites.filter((s) => s.nfc).length > 1) warnings.push('only one NFC reader per module: the first NFC site is used');
  if ((mod.servos || []).length > 2) warnings.push('more than 2 servos needs the PCA9685 expansion board');
  chainPixels.forEach((n, c) => { if (n > 16) warnings.push(`chain ${c} has ${n} pixels, the limit is 16`); });

  const nfcMask = nfcSite >= 0 ? sites[nfcSite].sensors.reduce((m, i) => m | (1 << i), 0) : 0;
  const cfg = {
    set: {
      name: modId(mod).slice(0, 23),
      ir: { n: Math.min(sensors.length, MAX_SENSORS) },
      sites: sites.slice(0, 4).map((s) => (s.pair ? [s.sensors[0], s.sensors[1], 64] : [s.sensors[0], -1, 0])),
      nfc: { en: nfcSite >= 0 ? 1 : 0, sens: nfcMask },
      chain: { 0: { n: chainPixels[0] }, 1: { n: chainPixels[1] } },
    },
  };
  return { sensors, sites, nfcSite, heads, xlights, chainPixels, warnings, cfg };
}

// Cable runs from the module to each accessory, as straight-line distances.
export function cableRuns(track, mod, hw) {
  const runs = [];
  const from = { x: mod.x, y: mod.y };
  const add = (kind, pose, label) => {
    const d = Math.hypot(pose.x - from.x, pose.y - from.y) * STUD_CM;
    runs.push({ kind, x: pose.x, y: pose.y, cm: d, label });
  };
  hw.sensors.forEach((s, i) => add('ir', track.pose(s.pos), `IR ${i + 1}`));
  (mod.servos || []).forEach((sv, i) => {
    if (sv.crossing) { if (sv.at) add('servo', track.pose(sv.at), `Barrier ${i + 1}`); return; }
    const pc = track.piece(sv.piece);
    if (pc) add('servo', track.pose({ id: pc.id, p: 0, s: 6 }), `Servo ${i + 1}`);
  });
  // signal leads run module -> first signal -> next signal ... along each chain
  (mod.chains || []).forEach((chain, c) => {
    let prev = from;
    chain.forEach((h, i) => {
      const q = track.pose(h.at);
      runs.push({ kind: 'signal', x0: prev.x, y0: prev.y, x: q.x, y: q.y, cm: Math.hypot(q.x - prev.x, q.y - prev.y) * STUD_CM, label: `Chain ${c + 1}.${i + 1}` });
      prev = q;
    });
  });
  return runs;
}
