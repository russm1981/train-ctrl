// Train types with simplified side-view icons, and helpers for train records.
// Icons are generic shapes for each kind of LEGO train, drawn in the train's own colour.

export const LOCO_TYPES = {
  steam: { name: 'Steam locomotive', example: 'e.g. 10194, 10277-style' },
  diesel: { name: 'Diesel locomotive', example: 'e.g. cargo train sets' },
  electric: { name: 'Electric locomotive', example: 'e.g. box-cab electrics' },
  highspeed: { name: 'High-speed train', example: 'e.g. 60337 Express' },
  shunter: { name: 'Shunter', example: 'small yard engine' },
  tram: { name: 'Tram / railcar', example: 'single unit' },
};

export const CAR_TYPES = {
  coach: 'Passenger coaches',
  wagon: 'Freight wagons',
  container: 'Container flats',
  tank: 'Tank wagons',
};

const shade = (hex, f) => {
  const n = parseInt(hex.replace('#', ''), 16);
  const ch = (s) => Math.max(0, Math.min(255, Math.round(((n >> s) & 255) * f)));
  return `#${[16, 8, 0].map((s) => ch(s).toString(16).padStart(2, '0')).join('')}`;
};

const wheels = (xs, y = 21, r = 2.4) => xs.map((x) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#2b2d31"/><circle cx="${x}" cy="${y}" r="${r * 0.4}" fill="#8b8f96"/>`).join('');
const windows = (x0, n, step, y = 7, w = 4, h = 4) => Array.from({ length: n }, (_, i) => `<rect x="${x0 + i * step}" y="${y}" width="${w}" height="${h}" rx=".8" fill="#cfe6ff"/>`).join('');

function locoSvg(type, c) {
  const d = shade(c, 0.65), l = shade(c, 1.25);
  switch (type) {
    case 'steam':
      return `<rect x="3" y="17" width="40" height="2" fill="#2b2d31"/>
        <rect x="6" y="9" width="24" height="9" rx="4" fill="${c}"/><rect x="9" y="4" width="3.5" height="6" fill="${d}"/>
        <rect x="18" y="6.5" width="4" height="3.5" rx="2" fill="${d}"/><rect x="28" y="4" width="11" height="14" rx="1" fill="${d}"/>
        <rect x="30.5" y="7" width="6" height="4" rx=".6" fill="#cfe6ff"/><rect x="26" y="2.5" width="15" height="2" rx="1" fill="${d}"/>
        <rect x="44" y="9" width="16" height="9" rx="1" fill="${c}"/><rect x="44" y="8" width="16" height="2" fill="${d}"/>
        ${wheels([12, 19, 26], 20.5, 3.2)}${wheels([9, 34, 48, 56], 21, 2)}`;
    case 'diesel':
      return `<rect x="3" y="7" width="56" height="12" rx="2" fill="${c}"/><rect x="3" y="15" width="56" height="2" fill="${d}"/>
        <rect x="3" y="4" width="12" height="4" rx="1" fill="${d}"/>${windows(5, 2, 5)}
        <rect x="18" y="9" width="36" height="5" rx="1" fill="${l}" opacity=".55"/>${wheels([9, 15, 47, 53])}`;
    case 'electric':
      return `<path d="M14 3 L24 0.8 L34 3" stroke="#3a3d42" stroke-width="1" fill="none"/><rect x="16" y="3" width="16" height="1.4" fill="#3a3d42"/>
        <rect x="3" y="4.5" width="56" height="14.5" rx="2.5" fill="${c}"/><rect x="3" y="15" width="56" height="2" fill="${l}"/>
        ${windows(5, 1, 0, 7, 5, 4.5)}${windows(52, 1, 0, 7, 5, 4.5)}${windows(15, 6, 6, 8, 3.5, 3)}${wheels([10, 17, 45, 52])}`;
    case 'highspeed':
      return `<path d="M3 19 L3 8 Q3 4.5 7 4.5 L44 4.5 Q52 4.5 60 15 L61 19 Z" fill="${c}"/>
        <path d="M46 6 Q51 7 55 12 L47 12 Z" fill="#1f2328"/><rect x="3" y="14" width="56" height="2.2" fill="${l}"/>
        ${windows(7, 6, 6, 7.5, 4, 3.5)}${wheels([10, 17, 44, 51])}`;
    case 'shunter':
      return `<rect x="6" y="9" width="30" height="10" rx="2" fill="${c}"/><rect x="34" y="4" width="16" height="15" rx="1.5" fill="${d}"/>
        ${windows(37, 2, 6, 7, 4, 4)}<rect x="9" y="11" width="22" height="2" fill="${l}" opacity=".6"/>${wheels([14, 24, 40])}
        <rect x="3" y="16" width="50" height="2" fill="#2b2d31"/>`;
    case 'tram':
      return `<path d="M18 3 L28 0.8 L38 3" stroke="#3a3d42" stroke-width="1" fill="none"/>
        <rect x="3" y="3.5" width="56" height="15.5" rx="4" fill="${c}"/><rect x="3" y="14" width="56" height="2" fill="#fff" opacity=".7"/>
        ${windows(6, 8, 6.5, 6.5, 4.5, 5)}${wheels([12, 20, 42, 50])}`;
    default:
      return locoSvg('diesel', c);
  }
}

function carSvg(type, c) {
  const d = shade(c, 0.7);
  switch (type) {
    case 'wagon':
      return `<rect x="3" y="6" width="56" height="12" rx="1" fill="${d}"/>${[12, 22, 32, 42, 52].map((x) => `<rect x="${x - 3}" y="7" width="1.2" height="10" fill="${shade(c, 0.5)}"/>`).join('')}${wheels([10, 16, 46, 52])}`;
    case 'container':
      return `<rect x="3" y="16" width="56" height="2" fill="#3a3d42"/><rect x="4" y="6" width="26" height="10" fill="${c}"/><rect x="32" y="6" width="26" height="10" fill="${d}"/>${wheels([10, 16, 46, 52])}`;
    case 'tank':
      return `<rect x="3" y="16" width="56" height="2" fill="#3a3d42"/><rect x="5" y="6" width="52" height="10" rx="5" fill="${c}"/><rect x="29" y="3.5" width="4" height="3" fill="${d}"/>${wheels([10, 16, 46, 52])}`;
    default:
      return `<rect x="3" y="4" width="56" height="15" rx="2.5" fill="${c}"/><rect x="3" y="14.5" width="56" height="1.6" fill="${shade(c, 1.3)}"/>${windows(7, 8, 6.4, 7, 4, 4)}${wheels([10, 16, 46, 52])}`;
  }
}

// Whole-train icon: loco plus up to two cars, as an SVG string.
export function trainIcon(t, { width = 150, cars = 2 } = {}) {
  const c = t.colour || '#c0392b';
  const n = Math.min(cars, t.cars ? t.cars - 1 : 0);
  const W = 64 * (1 + n);
  let g = `<g>${locoSvg(t.type || 'diesel', c)}</g>`;
  for (let i = 0; i < n; i++) g += `<g transform="translate(${64 * (i + 1)} 0)">${carSvg(t.carType || 'coach', c)}</g>`;
  return `<svg viewBox="0 0 ${W} 24" width="${width}" height="${(width * 24) / W}" role="img" aria-label="${LOCO_TYPES[t.type]?.name || 'train'}">${g}</svg>`;
}

export function locoIcon(type, colour, width = 72) {
  return `<svg viewBox="0 0 64 24" width="${width}" height="${(width * 24) / 64}" aria-hidden="true">${locoSvg(type, colour)}</svg>`;
}

const NAMES = ['Emerald Express', 'Cargo Runner', 'Night Mail', 'Sunrise', 'Blue Comet', 'Coastal', 'Highlander'];
const COLOURS = ['#237841', '#b35c00', '#2471a3', '#c0392b', '#7b3fa0', '#008b8b', '#a83279'];

export function newTrain(n) {
  return {
    uid: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
    name: NAMES[n % NAMES.length], type: 'diesel', carType: 'coach', colour: COLOURS[n % COLOURS.length], cars: 3,
    tag: '', hub: '', hubName: '', port: 'A', invert: false,
    mode: 'auto', cruise: 70, stations: true,
    speed: 34,           // simulation: top speed in studs/s at full power
    at: null, dir: 1,
  };
}

// Older layouts kept the NFC uid in `uid`; move it to `tag`.
export function upgradeTrain(t, i) {
  if (!t.tag && /^[0-9A-F]{8,20}$/i.test(t.uid || '')) t.tag = t.uid;
  if (!t.uid || t.uid === t.tag) t.uid = `t${i}${(t.tag || '').slice(-4).toLowerCase()}`;
  t.type ||= i % 2 ? 'highspeed' : 'electric';
  t.carType ||= 'coach';
  t.mode ||= 'auto';
  t.cruise ??= 75;
  t.stations ??= true;
  t.port ||= 'A';
  t.hub ??= '';
  return t;
}
