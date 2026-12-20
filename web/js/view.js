// SVG view: pan/zoom and drawing helpers. World units are studs.
import { PIECES, pathPoints } from './pieces.js';

const NS = 'http://www.w3.org/2000/svg';

export function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}

export const ptsAttr = (pts) => pts.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');

export function offsetPts(pts, d) {
  return pts.map((p) => {
    const a = (p.h + 90) * Math.PI / 180;
    return { x: p.x + d * Math.cos(a), y: p.y + d * Math.sin(a), h: p.h };
  });
}

export class View {
  constructor(svg) {
    this.svg = svg;
    this.world = svg.querySelector('#world');
    this.layers = {};
    for (const id of ['Sections', 'Scenery', 'Track', 'Crossings', 'Cables', 'Acc', 'Trains', 'Handles']) this.layers[id.toLowerCase()] = svg.querySelector(`#l${id}`);
    this.grid = svg.querySelector('#gridRect');
    this.cx = 0; this.cy = 0; this.scale = 3;
    this.apply();
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const p = this.toWorld(e);
      const f = Math.exp(-e.deltaY * 0.0015);
      this.zoomAt(p, f);
    }, { passive: false });
    new ResizeObserver(() => this.apply()).observe(svg);
  }

  zoomAt(p, f) {
    const ns = Math.min(30, Math.max(0.4, this.scale * f));
    this.cx = p.x - (p.x - this.cx) * (this.scale / ns);
    this.cy = p.y - (p.y - this.cy) * (this.scale / ns);
    this.scale = ns;
    this.apply();
  }

  apply() {
    const w = this.svg.clientWidth || 800, h = this.svg.clientHeight || 600;
    this.world.setAttribute('transform', `translate(${w / 2 - this.cx * this.scale} ${h / 2 - this.cy * this.scale}) scale(${this.scale})`);
    const x0 = this.cx - w / 2 / this.scale, y0 = this.cy - h / 2 / this.scale;
    const g = 16;
    this.grid.setAttribute('x', Math.floor(x0 / g) * g - g);
    this.grid.setAttribute('y', Math.floor(y0 / g) * g - g);
    this.grid.setAttribute('width', w / this.scale + 3 * g);
    this.grid.setAttribute('height', h / this.scale + 3 * g);
  }

  toWorld(e) {
    const r = this.svg.getBoundingClientRect();
    const w = r.width, h = r.height;
    return { x: this.cx + (e.clientX - r.left - w / 2) / this.scale, y: this.cy + (e.clientY - r.top - h / 2) / this.scale };
  }

  fit(b) {
    const w = this.svg.clientWidth || 800, h = this.svg.clientHeight || 600;
    this.cx = (b.x0 + b.x1) / 2; this.cy = (b.y0 + b.y1) / 2;
    this.scale = Math.min(30, Math.max(0.4, Math.min(w / (b.x1 - b.x0), h / (b.y1 - b.y0)) * 0.92));
    this.apply();
  }
}

// Draw one placed piece. activePath: index of the route currently set (switches), or null.
export function drawPiece(parent, pc, opts = {}) {
  const g = el('g', { class: `piece${opts.selected ? ' trk-sel' : ''}`, 'data-id': pc.id }, parent);
  const def = PIECES[pc.t];
  const paths = def.paths.map((_, i) => i);
  // draw inactive route first so the active one sits on top
  const on = (pi) => def.pathState[pi] === opts.active;
  if (def.isSwitch && opts.active != null) paths.sort((a, b) => (on(a) ? 1 : 0) - (on(b) ? 1 : 0));
  for (const pi of paths) {
    const pts = pathPoints(pc, pi, 1);
    const sub = el('g', { class: def.isSwitch && opts.active != null && !on(pi) ? 'trk-route-off' : '' }, g);
    el('polyline', { points: ptsAttr(pts), class: 'trk-ballast' }, sub);
    el('polyline', { points: ptsAttr(pts), class: 'trk-sleepers' }, sub);
    el('polyline', { points: ptsAttr(offsetPts(pts, 2.6)), class: 'trk-rail' }, sub);
    el('polyline', { points: ptsAttr(offsetPts(pts, -2.6)), class: 'trk-rail' }, sub);
  }
  return g;
}

// Small icon of a piece for the palette.
export function pieceIcon(t, mirrored) {
  const svg = document.createElementNS(NS, 'svg');
  const pc = { id: 0, t, x: 0, y: 0, r: 0, m: !!mirrored };
  const def = PIECES[t];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const all = def.paths.map((_, i) => pathPoints(pc, i, 2));
  for (const pts of all) for (const p of pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  const pad = 6;
  svg.setAttribute('viewBox', `${x0 - pad} ${y0 - pad} ${x1 - x0 + 2 * pad} ${y1 - y0 + 2 * pad}`);
  for (const pts of all) {
    el('polyline', { points: ptsAttr(pts), fill: 'none', stroke: '#9a9ea3', 'stroke-width': 8 }, svg);
    el('polyline', { points: ptsAttr(offsetPts(pts, 2.6)), fill: 'none', stroke: '#4b4f55', 'stroke-width': 0.9 }, svg);
    el('polyline', { points: ptsAttr(offsetPts(pts, -2.6)), fill: 'none', stroke: '#4b4f55', 'stroke-width': 0.9 }, svg);
  }
  return svg;
}
