import { encodePng, unpack1bpp } from './pngEncode';
import { describeDesign, DesignText } from './pdfDesign';

/**
 * The engine behind inspect_pdf: reads a PDF with pdf.js (bundled into the extension - no Python, no native
 * libraries) and describes each page as compact text a model can rebuild the page from:
 *   FONT   fonts used (real names read from the embedded font files), embedded or not
 *   IMAGE  placed raster images (and, with extractImages, PNG files of them)
 *   RECT / LINE / POLY / SHAPE   vector graphics, in paint order (later items are drawn on top)
 *   STYLE / TEXT   text runs with box, baseline, font, size, color, bold/italic
 * Coordinates are PDF points with the origin at the TOP-LEFT of the page.
 */

export interface LayoutOptions {
  /** "1", "2-4", "1,3"; all pages when omitted. */
  pages?: string;
  region?: number[];
  include?: string[];
  extractImages?: boolean;
  /** Folder holding pdf.js's standard_fonts/ and cmaps/ (with trailing slash). */
  assetsDir?: string;
  fileName: string;
}

export interface ExtractedImage {
  name: string;
  png: Buffer;
}

export interface LayoutResult {
  text: string;
  /** 1-based numbers of the pages described. */
  pages: number[];
  /** Page sizes in points, by page number. */
  sizes: Record<number, { width: number; height: number }>;
  images: ExtractedImage[];
}

export class LayoutError extends Error {}

let pdfjsModule: any;

/** Loads pdf.js on first use (it is big), running its worker code in this thread. */
export function loadPdfjs(): any {
  if (!pdfjsModule) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    // While loading, pdf.js looks for optional canvas packages that only on-screen rendering needs (pages are
    // drawn in the chat panel instead) and warns when they are missing; those warnings are noise here.
    const log = console.log;
    const warn = console.warn;
    const quiet = (orig: (...a: any[]) => void) => (...a: any[]) => {
      if (typeof a[0] === 'string' && /^Warning: Cannot (polyfill|load|access)/.test(a[0])) return;
      orig.apply(console, a);
    };
    console.log = quiet(log);
    console.warn = quiet(warn);
    try {
      const worker = require('pdfjs-dist/legacy/build/pdf.worker.mjs');
      (globalThis as any).pdfjsWorker = worker;
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      pdfjsModule = require('pdfjs-dist/legacy/build/pdf.mjs');
    } finally {
      console.log = log;
      console.warn = warn;
    }
    pdfjsModule.GlobalWorkerOptions.workerSrc = 'pdf.worker.mjs';
  }
  return pdfjsModule;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Mat = [number, number, number, number, number, number];
interface Pt {
  x: number;
  y: number;
}

/** Applies m first, then t. */
function mul(t: Mat, m: Mat): Mat {
  return [
    t[0] * m[0] + t[2] * m[1],
    t[1] * m[0] + t[3] * m[1],
    t[0] * m[2] + t[2] * m[3],
    t[1] * m[2] + t[3] * m[3],
    t[0] * m[4] + t[2] * m[5] + t[4],
    t[1] * m[4] + t[3] * m[5] + t[5],
  ];
}

function apply(t: Mat, x: number, y: number): Pt {
  return { x: t[0] * x + t[2] * y + t[4], y: t[1] * x + t[3] * y + t[5] };
}

function scaleOf(t: Mat): number {
  return Math.sqrt(Math.abs(t[0] * t[3] - t[1] * t[2]));
}

/** A number with one decimal, without a trailing ".0". */
export function n(v: number): string {
  let s = (Math.round(v * 10) / 10).toFixed(1);
  if (s.endsWith('.0')) s = s.slice(0, -2);
  return s === '-0' ? '0' : s;
}

type Box = [number, number, number, number];

function box(r: Box): string {
  return `[${n(r[0])} ${n(r[1])} ${n(r[2])} ${n(r[3])}]`;
}

function pt(p: Pt): string {
  return `(${n(p.x)},${n(p.y)})`;
}

function bboxOf(points: Pt[]): Box {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const p of points) {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return [x0, y0, x1, y1];
}

function hex(rgb: ArrayLike<number> | null | undefined): string | null {
  if (!rgb) return null;
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`;
}

function same(a: Box, b: Box, tol = 0.3): boolean {
  return a.every((v, i) => Math.abs(v - b[i]) <= tol);
}

export function parsePages(spec: string | undefined, count: number): number[] {
  if (!spec || !String(spec).trim()) return Array.from({ length: count }, (_, i) => i + 1);
  const out: number[] = [];
  for (const part of String(spec).replace(/\s+/g, '').split(',')) {
    if (!part) continue;
    const m = part.match(/^(\d*)-(\d*)$/);
    if (m) {
      const a = m[1] ? Number(m[1]) : 1;
      const b = m[2] ? Math.min(Number(m[2]), count) : count;
      for (let p = a; p <= b; p++) out.push(p);
    } else if (/^\d+$/.test(part)) {
      out.push(Number(part));
    } else {
      throw new LayoutError('Error: "pages" must look like "1", "2-4" or "1,3".');
    }
  }
  const bad = out.find((p) => p < 1 || p > count);
  if (bad !== undefined) throw new LayoutError(`Error: page ${bad} is out of range; the PDF has ${count} page(s).`);
  return out;
}

/** The full name stored in a TrueType/OpenType font's "name" table, e.g. "Calibri Bold". */
export function fontFileName(data: Uint8Array | undefined): string | undefined {
  if (!data || data.length < 12) return undefined;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  try {
    const numTables = dv.getUint16(4);
    let nameOff = -1;
    for (let i = 0; i < numTables; i++) {
      const rec = 12 + i * 16;
      const tag = String.fromCharCode(data[rec], data[rec + 1], data[rec + 2], data[rec + 3]);
      if (tag === 'name') nameOff = dv.getUint32(rec + 8);
    }
    if (nameOff < 0) return undefined;
    const count = dv.getUint16(nameOff + 2);
    const strings = nameOff + dv.getUint16(nameOff + 4);
    const found: Record<string, string> = {};
    for (let i = 0; i < count; i++) {
      const r = nameOff + 6 + i * 12;
      const platform = dv.getUint16(r);
      const nameId = dv.getUint16(r + 6);
      const len = dv.getUint16(r + 8);
      const off = strings + dv.getUint16(r + 10);
      if (![1, 2, 4].includes(nameId) || off + len > data.length) continue;
      let s = '';
      if (platform === 3 || platform === 0) {
        for (let k = 0; k + 1 < len; k += 2) s += String.fromCharCode(dv.getUint16(off + k));
      } else if (platform === 1) {
        for (let k = 0; k < len; k++) s += String.fromCharCode(data[off + k]);
      } else continue;
      s = s.replace(/\0/g, '').trim();
      if (s && !found[`${nameId}`]) found[`${nameId}`] = s;
    }
    const full = found['4'] || (found['1'] ? `${found['1']} ${found['2'] || ''}`.trim() : undefined);
    return full && /[A-Za-z]/.test(full) ? full : undefined;
  } catch {
    return undefined;
  }
}

// The fonts pdf.js ships to stand in for fonts a PDF names but does not contain.
const STAND_IN_FONT = /^(Liberation|Foxit)/i;

function cleanFont(name: string | undefined): string {
  return (name || '').replace(/^[A-Z]{6}\+/, '');
}

// ---------------------------------------------------------------------------
// Drawings
// ---------------------------------------------------------------------------

interface Seg {
  op: 'L' | 'C';
  from: Pt;
  to: Pt;
  /** Curves: the control points. */
  c1?: Pt;
  c2?: Pt;
}
interface SubPath {
  start: Pt;
  segs: Seg[];
  closed: boolean;
  isRect?: boolean;
}

interface DrawItem {
  kind: 'RECT' | 'OTHER';
  box?: Box;
  fill: string[];
  stroke: string[];
  inner?: number;
  text?: string;
}

function pointsOf(sp: SubPath): Pt[] {
  return [sp.start, ...sp.segs.map((s) => s.to)];
}

/** RDP: keeps the corners of a polyline, drops points on straight runs. */
function simplify(points: Pt[], eps: number): Pt[] {
  if (points.length < 3) return points;
  const a = points[0];
  const b = points[points.length - 1];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const norm = Math.hypot(dx, dy) || 1e-9;
  let far = 0;
  let idx = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    const dist = Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / norm;
    if (dist > far) {
      far = dist;
      idx = i;
    }
  }
  if (far <= eps) return [a, b];
  return [...simplify(points.slice(0, idx + 1), eps).slice(0, -1), ...simplify(points.slice(idx), eps)];
}

/**
 * Many small separate pieces = a dashed line drawn dash by dash (printer drivers do this). Returns the corner
 * points, dash length, gap and line width, or undefined when the pieces are not small dashes.
 */
function dashedPath(subs: SubPath[]): { corners: Pt[]; dash: number; gap: number; thick: number } | undefined {
  const exts: [number, number][] = [];
  const centers: Pt[] = [];
  for (const s of subs) {
    const [x0, y0, x1, y1] = bboxOf(pointsOf(s));
    const w = x1 - x0;
    const h = y1 - y0;
    if (Math.max(w, h) > 6 || Math.min(w, h) > 2) return undefined;
    exts.push([w, h]);
    centers.push({ x: (x0 + x1) / 2, y: (y0 + y1) / 2 });
  }
  const steps = centers.slice(1).map((c, i) => Math.hypot(c.x - centers[i].x, c.y - centers[i].y));
  if (Math.max(...steps) > 12) return undefined;
  const median = (v: number[]) => [...v].sort((p, q) => p - q)[Math.floor(v.length / 2)];
  const dash = median(exts.map(([w, h]) => Math.max(w, h)));
  const thick = median(exts.map(([w, h]) => Math.min(w, h)));
  const step = median(steps);
  const corners = simplify(centers, Math.max(0.8, thick * 2)).map((p) => ({ ...p }));
  // Stretch the ends out to the outer edge of the first and last dash.
  for (const [end, nxt] of [
    [0, 1],
    [corners.length - 1, corners.length - 2],
  ]) {
    const a = corners[end];
    const b = corners[nxt];
    const len = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    corners[end] = { x: a.x + ((a.x - b.x) / len) * (dash / 2), y: a.y + ((a.y - b.y) / len) * (dash / 2) };
  }
  return { corners, dash, gap: Math.max(0, step - dash), thick };
}

function axisRect(sp: SubPath): Box | undefined {
  if (sp.isRect) return bboxOf(pointsOf(sp));
  if (sp.segs.some((s) => s.op !== 'L')) return undefined;
  const pts = pointsOf(sp);
  const closedPts = sp.closed || (pts.length >= 2 && Math.abs(pts[0].x - pts[pts.length - 1].x) < 0.05 && Math.abs(pts[0].y - pts[pts.length - 1].y) < 0.05);
  if (!closedPts || pts.length < 4 || pts.length > 5) return undefined;
  const xs = new Set(pts.map((p) => Math.round(p.x * 10)));
  const ys = new Set(pts.map((p) => Math.round(p.y * 10)));
  if (xs.size !== 2 || ys.size !== 2) return undefined;
  // Each edge must be horizontal or vertical.
  const ring = sp.closed ? [...pts, pts[0]] : pts;
  for (let i = 1; i < ring.length; i++) {
    if (Math.abs(ring[i].x - ring[i - 1].x) > 0.05 && Math.abs(ring[i].y - ring[i - 1].y) > 0.05) return undefined;
  }
  return bboxOf(pts);
}

/** One painted path to listing items (merged into the previous RECT where it is the same box's outline). */
/** How far p is from the straight line through a and b. */
function offLine(p: Pt, a: Pt, b: Pt): number {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs((b.x - a.x) * (a.y - p.y) - (a.x - p.x) * (b.y - a.y)) / len;
}

/** A curve whose control points lie on its chord is a straight line (some tools, e.g. Graphviz, draw sides so). */
function straighten(subs: SubPath[]): SubPath[] {
  return subs.map((sp) => ({
    ...sp,
    segs: sp.segs.map((g) =>
      g.op === 'C' && g.c1 && g.c2 && offLine(g.c1, g.from, g.to) < 0.25 && offLine(g.c2, g.from, g.to) < 0.25
        ? { op: 'L' as const, from: g.from, to: g.to }
        : g
    ),
  }));
}

function describePath(
  rawSubs: SubPath[],
  fill: string[],
  stroke: string[],
  fillColor: string | null,
  out: DrawItem[]
): void {
  const subs = straighten(rawSubs);
  const all = subs.flatMap(pointsOf);
  if (!all.length) return;
  const r = bboxOf(all);
  const style = [...fill, ...stroke];
  const styleText = style.length ? ' ' + style.join(' ') : '';

  if (subs.length === 1) {
    const rect = axisRect(subs[0]);
    if (rect) {
      const prev = out[out.length - 1];
      if (prev && prev.kind === 'RECT' && prev.box) {
        // A box is often painted as a fill, then its outline, then an inner outline (double border).
        if (!prev.stroke.length && stroke.length && !fill.length && same(prev.box, rect)) {
          prev.stroke = stroke;
          return;
        }
        const inset = rect[0] - prev.box[0];
        if (
          prev.stroke.join() === stroke.join() &&
          stroke.length &&
          !fill.length &&
          inset > 0 &&
          inset <= 4 &&
          same(rect, [prev.box[0] + inset, prev.box[1] + inset, prev.box[2] - inset, prev.box[3] - inset]) &&
          !prev.inner
        ) {
          prev.inner = inset;
          return;
        }
      }
      out.push({ kind: 'RECT', box: rect, fill, stroke });
      return;
    }
  }

  const onlyLines = subs.every((s) => s.segs.every((g) => g.op === 'L'));
  if (onlyLines) {
    const dashed = subs.length >= 4 ? dashedPath(subs) : undefined;
    if (dashed) {
      const tail = `stroke=${fillColor ?? stroke[0]?.slice(7) ?? '#000000'} width=${n(dashed.thick)} dash=[${n(dashed.dash)} ${n(
        dashed.gap
      )}] (drawn as ${subs.length} filled dashes)`;
      const edge = dashed.corners.map((p) => Math.min(p.x - r[0], r[2] - p.x, p.y - r[1], r[3] - p.y));
      if (dashed.corners.length >= 5 && r[2] - r[0] > 6 && r[3] - r[1] > 6 && Math.max(...edge) <= 3.5) {
        // A dashed box; inner corners = a double border.
        const inner = edge.filter((e) => e > 1).sort((a, b) => a - b);
        const extra = inner.length >= 3 ? ` inner_border_inset=${n(inner[Math.floor(inner.length / 2)])}` : '';
        out.push({ kind: 'OTHER', fill: [], stroke: [], text: `RECT ${box(r)} fill=none ${tail}${extra}` });
      } else if (dashed.corners.length === 2) {
        out.push({ kind: 'OTHER', fill: [], stroke: [], text: `LINE ${pt(dashed.corners[0])} -> ${pt(dashed.corners[1])} ${tail}` });
      } else {
        out.push({ kind: 'OTHER', fill: [], stroke: [], text: `POLY ${dashed.corners.map(pt).join(' ')} ${tail}` });
      }
      return;
    }
    if (all.length > 40) {
      pushOther(out, { kind: 'OTHER', fill, stroke, text: `POLY ${box(r)} points=${all.length} pieces=${subs.length} (too many points to list)` });
      return;
    }
    if (subs.length === 1) {
      const pts = pointsOf(subs[0]);
      if (pts.length === 2) {
        pushOther(out, { kind: 'OTHER', fill, stroke, text: `LINE ${pt(pts[0])} -> ${pt(pts[1])}` });
      } else {
        pushOther(out, { kind: 'OTHER', fill, stroke, text: `POLY${subs[0].closed ? ' closed' : ''} ${pts.map(pt).join(' ')}` });
      }
      return;
    }
    out.push({
      kind: 'OTHER',
      fill,
      stroke,
      text: subs.map((s) => `POLY${s.closed ? ' closed' : ''} ${pointsOf(s).map(pt).join(' ')}`).join(styleText + '\n'),
    });
    return;
  }

  const segs = subs.flatMap((s) => s.segs);
  const curves = segs.filter((s) => s.op === 'C');
  const lines = segs.filter((s) => s.op === 'L');
  let hint = '';
  if (subs.length === 1 && curves.length === 4) {
    if (lines.length >= 2) {
      const rads = curves.map((c) => Math.max(Math.abs(c.from.x - c.to.x), Math.abs(c.from.y - c.to.y))).sort((a, b) => a - b);
      hint = ` rounded-rect radius=${n(rads[1])}`;
    } else {
      hint = Math.abs(r[2] - r[0] - (r[3] - r[1])) < 0.5 ? ' circle' : ' ellipse';
    }
  } else if (curves.length >= 4 && !lines.length && Math.abs(r[2] - r[0] - (r[3] - r[1])) < 0.5) {
    hint = ' circle';
  }
  if (!hint && subs.length === 1 && !subs[0].closed && !fill.length && stroke.length) {
    // An open, stroked curve: a curved connector or arc. Its two ends say what it joins.
    const sp = subs[0];
    const end = sp.segs[sp.segs.length - 1].to;
    pushOther(out, { kind: 'OTHER', fill, stroke, text: `CURVE ${pt(sp.start)} -> ${pt(end)} box=${box(r)} segments=${segs.length}` });
    return;
  }
  pushOther(out, { kind: 'OTHER', fill, stroke, text: `SHAPE ${box(r)}${hint} segments=${segs.length} curves=${curves.length}` });
}

/** Adds a non-box item; a shape painted as a fill and then its outline becomes one item. */
function pushOther(out: DrawItem[], item: DrawItem): void {
  const prev = out[out.length - 1];
  if (prev && prev.kind === 'OTHER' && prev.text === item.text && prev.fill.length && !prev.stroke.length && item.stroke.length && !item.fill.length) {
    prev.stroke = item.stroke;
    return;
  }
  out.push(item);
}

function formatDrawing(it: DrawItem): string {
  const style = [...it.fill, ...it.stroke].join(' ');
  if (it.kind === 'RECT' && it.box) {
    return `RECT ${box(it.box)}${style ? ' ' + style : ''}${it.inner ? ` inner_border_inset=${n(it.inner)}` : ''}`;
  }
  return (it.text || '') + (style ? ' ' + style : '');
}

// ---------------------------------------------------------------------------
// The walk over a page's operator list
// ---------------------------------------------------------------------------

interface GState {
  ctm: Mat;
  fill: Uint8ClampedArray | number[] | null;
  stroke: Uint8ClampedArray | number[] | null;
  fillPattern: boolean;
  strokePattern: boolean;
  lineWidth: number;
  dash: number[];
  fillAlpha: number;
  strokeAlpha: number;
  textRender: number;
  font: string;
}

interface PagePaint {
  drawings: DrawItem[];
  images: { box: Box; objId?: string; inline?: any; width: number; height: number }[];
  /** Characters drawn, in order, with the fill color they were drawn in (text color). */
  glyphs: string;
  glyphColors: (string | null)[];
}

function walkOperators(pdfjs: any, opList: any, base: Mat): PagePaint {
  const OPS = pdfjs.OPS;
  const names: Record<number, string> = {};
  for (const [k, v] of Object.entries(OPS)) names[v as number] = k;

  const paint: PagePaint = { drawings: [], images: [], glyphs: '', glyphColors: [] };
  let gs: GState = {
    ctm: base,
    fill: [0, 0, 0],
    stroke: [0, 0, 0],
    fillPattern: false,
    strokePattern: false,
    lineWidth: 1,
    dash: [],
    fillAlpha: 1,
    strokeAlpha: 1,
    textRender: 0,
    font: '',
  };
  const stack: GState[] = [];
  let subs: SubPath[] = [];

  const flushPath = (mode: { fill: boolean; stroke: boolean; close: boolean }) => {
    if (mode.close) for (const s of subs) s.closed = true;
    if (subs.length && (mode.fill || mode.stroke)) {
      const fill: string[] = [];
      const stroke: string[] = [];
      let fillColor: string | null = null;
      if (mode.fill) {
        fillColor = gs.fillPattern ? 'pattern' : hex(gs.fill);
        fill.push(`fill=${fillColor}`);
        if (gs.fillAlpha < 0.999) fill.push(`fill_opacity=${n(gs.fillAlpha)}`);
      }
      if (mode.stroke) {
        const sc = scaleOf(gs.ctm);
        stroke.push(`stroke=${gs.strokePattern ? 'pattern' : hex(gs.stroke)}`);
        stroke.push(`width=${n(gs.lineWidth * sc)}`);
        if (gs.strokeAlpha < 0.999) stroke.push(`stroke_opacity=${n(gs.strokeAlpha)}`);
        if (gs.dash.length) stroke.push(`dash=[${gs.dash.map((d) => n(d * sc)).join(' ')}]`);
      }
      describePath(subs, fill, stroke, mode.fill && !mode.stroke ? fillColor : null, paint.drawings);
    }
    subs = [];
  };

  const { fnArray, argsArray } = opList;
  for (let i = 0; i < fnArray.length; i++) {
    const op = names[fnArray[i]];
    const args = argsArray[i];
    switch (op) {
      case 'save':
        stack.push({ ...gs, dash: [...gs.dash] });
        break;
      case 'restore':
        if (stack.length) gs = stack.pop()!;
        break;
      case 'transform':
        gs.ctm = mul(gs.ctm, args as Mat);
        break;
      case 'paintFormXObjectBegin':
        stack.push({ ...gs, dash: [...gs.dash] });
        if (args?.[0] && typeof args[0].length === 'number' && args[0].length === 6) {
          gs.ctm = mul(gs.ctm, Array.from(args[0] as ArrayLike<number>) as Mat);
        }
        break;
      case 'paintFormXObjectEnd':
        if (stack.length) gs = stack.pop()!;
        break;
      case 'setLineWidth':
        gs.lineWidth = args[0];
        break;
      case 'setDash':
        gs.dash = Array.from(args[0] || []);
        break;
      case 'setGState':
        for (const [key, value] of args[0] || []) {
          if (key === 'LW') gs.lineWidth = value;
          else if (key === 'D') gs.dash = Array.from(value?.[0] || []);
          else if (key === 'CA') gs.strokeAlpha = value;
          else if (key === 'ca') gs.fillAlpha = value;
        }
        break;
      case 'setFillRGBColor':
        gs.fill = args;
        gs.fillPattern = false;
        break;
      case 'setStrokeRGBColor':
        gs.stroke = args;
        gs.strokePattern = false;
        break;
      case 'setFillColorN':
        gs.fillPattern = true;
        break;
      case 'setStrokeColorN':
        gs.strokePattern = true;
        break;
      case 'setTextRenderingMode':
        gs.textRender = args[0];
        break;
      case 'setFont':
        gs.font = args[0];
        break;
      case 'showText':
      case 'showSpacedText': {
        const color = gs.textRender === 3 ? null : hex(gs.fill);
        for (const g of args[0] || []) {
          if (g && typeof g === 'object' && typeof g.unicode === 'string') {
            for (const ch of g.unicode) {
              if (/\s/.test(ch)) continue;
              paint.glyphs += ch;
              paint.glyphColors.push(color);
            }
          }
        }
        break;
      }
      case 'constructPath': {
        const [ops, coords] = args;
        let k = 0;
        let cur: SubPath | undefined;
        let last: Pt = { x: 0, y: 0 };
        const P = (x: number, y: number) => apply(gs.ctm, x, y);
        for (const o of ops) {
          if (o === OPS.moveTo) {
            last = P(coords[k++], coords[k++]);
            cur = { start: last, segs: [], closed: false };
            subs.push(cur);
          } else if (o === OPS.lineTo) {
            const p = P(coords[k++], coords[k++]);
            if (!cur) subs.push((cur = { start: last, segs: [], closed: false }));
            cur.segs.push({ op: 'L', from: last, to: p });
            last = p;
          } else if (o === OPS.curveTo || o === OPS.curveTo2 || o === OPS.curveTo3) {
            let c1: Pt, c2: Pt, p: Pt;
            if (o === OPS.curveTo) {
              c1 = P(coords[k++], coords[k++]);
              c2 = P(coords[k++], coords[k++]);
              p = P(coords[k++], coords[k++]);
            } else if (o === OPS.curveTo2) {
              c1 = last;
              c2 = P(coords[k++], coords[k++]);
              p = P(coords[k++], coords[k++]);
            } else {
              c1 = P(coords[k++], coords[k++]);
              p = P(coords[k++], coords[k++]);
              c2 = p;
            }
            if (!cur) subs.push((cur = { start: last, segs: [], closed: false }));
            cur.segs.push({ op: 'C', from: last, to: p, c1, c2 });
            last = p;
          } else if (o === OPS.closePath) {
            if (cur) {
              cur.closed = true;
              last = cur.start;
            }
          } else if (o === OPS.rectangle) {
            const x = coords[k++];
            const y = coords[k++];
            const w = coords[k++];
            const h = coords[k++];
            const a = P(x, y);
            const b = P(x + w, y);
            const c = P(x + w, y + h);
            const d = P(x, y + h);
            cur = {
              start: a,
              segs: [
                { op: 'L', from: a, to: b },
                { op: 'L', from: b, to: c },
                { op: 'L', from: c, to: d },
              ],
              closed: true,
            };
            // Only an upright box is a RECT; a rotated one is listed as a closed POLY.
            const axis = Math.abs(a.x - b.x) < 0.01 || Math.abs(a.y - b.y) < 0.01;
            if (axis) cur.isRect = true;
            subs.push(cur);
            last = a;
            cur = undefined;
          }
        }
        break;
      }
      case 'fill':
      case 'eoFill':
        flushPath({ fill: true, stroke: false, close: false });
        break;
      case 'stroke':
        flushPath({ fill: false, stroke: true, close: false });
        break;
      case 'closeStroke':
        flushPath({ fill: false, stroke: true, close: true });
        break;
      case 'fillStroke':
      case 'eoFillStroke':
        flushPath({ fill: true, stroke: true, close: false });
        break;
      case 'closeFillStroke':
      case 'closeEOFillStroke':
        flushPath({ fill: true, stroke: true, close: true });
        break;
      case 'endPath':
        subs = [];
        break;
      case 'paintImageXObject':
      case 'paintImageXObjectRepeat':
      case 'paintInlineImageXObject':
      case 'paintImageMaskXObject': {
        const corners = [apply(gs.ctm, 0, 0), apply(gs.ctm, 1, 0), apply(gs.ctm, 1, 1), apply(gs.ctm, 0, 1)];
        const inline = op === 'paintInlineImageXObject' || op === 'paintImageMaskXObject' ? args[0] : undefined;
        paint.images.push({
          box: bboxOf(corners),
          objId: typeof args[0] === 'string' ? args[0] : undefined,
          inline,
          width: (typeof args[0] === 'string' ? args[1] : inline?.width) ?? 0,
          height: (typeof args[0] === 'string' ? args[2] : inline?.height) ?? 0,
        });
        break;
      }
    }
  }
  return paint;
}

function imageToPng(img: any): Buffer | undefined {
  if (!img || !img.data || !img.width || !img.height) return undefined;
  const { width, height, data, kind } = img;
  if (kind === 1) return encodePng(width, height, unpack1bpp(width, height, data), 1);
  if (kind === 2) return encodePng(width, height, data, 3);
  if (kind === 3) return encodePng(width, height, data, 4);
  return undefined;
}

function getObj(store: any, id: string): Promise<any> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 5000);
    try {
      store.get(id, (v: any) => {
        clearTimeout(timer);
        resolve(v);
      });
    } catch {
      clearTimeout(timer);
      resolve(undefined);
    }
  });
}

// ---------------------------------------------------------------------------
// The page listing
// ---------------------------------------------------------------------------

export async function describePdf(data: Uint8Array, opts: LayoutOptions): Promise<LayoutResult> {
  const pdfjs = loadPdfjs();
  const include = new Set(opts.include?.length ? opts.include : ['fonts', 'images', 'drawings', 'text']);
  const region = opts.region;
  const inRegion = (r: Box) => !region || !(r[2] < region[0] || r[0] > region[2] || r[3] < region[1] || r[1] > region[3]);

  let doc: any;
  try {
    doc = await pdfjs.getDocument({
      data,
      fontExtraProperties: true,
      isEvalSupported: false,
      isOffscreenCanvasSupported: false,
      useSystemFonts: false,
      disableFontFace: true,
      verbosity: 0,
      standardFontDataUrl: opts.assetsDir ? opts.assetsDir + 'standard_fonts/' : undefined,
      cMapUrl: opts.assetsDir ? opts.assetsDir + 'cmaps/' : undefined,
      cMapPacked: true,
    }).promise;
  } catch (err: any) {
    if (err?.name === 'PasswordException') throw new LayoutError('Error: the PDF is password-protected.');
    throw new LayoutError(`Error: could not open the PDF: ${err?.message || err}`);
  }

  try {
    const pages = parsePages(opts.pages, doc.numPages);
    const lines: string[] = [];
    const emit = (s: string) => lines.push(s);
    let producer = '';
    try {
      const meta = await doc.getMetadata();
      producer = meta?.info?.Producer || meta?.info?.Creator || '';
    } catch {
      /* no metadata */
    }
    emit(`PDF ${opts.fileName}: ${doc.numPages} page(s)${producer ? `, made by ${producer}` : ''}`);
    emit('Units: PDF points (1/72 inch). Origin is the TOP-LEFT corner, y grows DOWN. Boxes are [x0 y0 x1 y1].');
    emit('Libraries with a bottom-left origin (reportlab) need y_from_bottom = page_height - y.');
    emit('Drawings are listed in paint order: later items are drawn on top of earlier ones.');
    emit('TEXT lines name a STYLE (font, size, color); base_y is the text baseline, which is where drawString-style calls put y.');

    const realNames = new Map<string, { stored: string; real: string; embedded: boolean; type: string }>();
    const textStyles = new Map<string, string>();
    const savedImages = new Map<string, string>();
    const result: LayoutResult = { text: '', pages, sizes: {}, images: [] };

    for (const pno of pages) {
      const page = await doc.getPage(pno);
      const viewport = page.getViewport({ scale: 1 });
      const W = viewport.width;
      const H = viewport.height;
      result.sizes[pno] = { width: W, height: H };
      const base = viewport.transform as Mat;
      emit('');
      emit(`=== Page ${pno}: ${n(W)} x ${n(H)} pt (${W > H ? 'landscape' : 'portrait'})${page.rotate ? `, rotation ${page.rotate}` : ''} ===`);
      if (region) emit(`Only items overlapping region ${box(region as Box)} are listed.`);

      const opList = await page.getOperatorList();
      const paint = walkOperators(pdfjs, opList, base);
      const tc = await page.getTextContent();

      // Fonts: the stored name, and the real one from the embedded font file.
      const fontIds = new Set<string>(Object.keys(tc.styles || {}));
      opList.fnArray.forEach((f: number, i: number) => {
        if (f === pdfjs.OPS.setFont) fontIds.add(opList.argsArray[i][0]);
      });
      for (const id of fontIds) {
        if (realNames.has(id)) continue;
        let font: any;
        try {
          font = page.commonObjs.has(id) ? page.commonObjs.get(id) : undefined;
        } catch {
          font = undefined;
        }
        if (!font) continue;
        const stored = cleanFont(font.name);
        let fromFile = font.missingFile ? undefined : fontFileName(font.data);
        if (fromFile) fromFile = cleanFont(fromFile);
        // A font the PDF does not contain (e.g. plain Helvetica) is drawn by pdf.js with one of its own bundled
        // stand-ins (Liberation, Foxit): that is not the PDF's font, so report the name the PDF asks for.
        const standIn = !!fromFile && STAND_IN_FONT.test(fromFile) && !STAND_IN_FONT.test(stored);
        if (standIn) fromFile = undefined;
        let real = stored;
        if (fromFile && fromFile.replace(/[\s-]/g, '').toLowerCase() !== stored.replace(/[\s-]/g, '').toLowerCase()) {
          real = fromFile.replace(/ Regular$/, '').replace(/\s+/g, '-');
        }
        realNames.set(id, {
          stored,
          real: real || stored || id,
          embedded: !font.missingFile && !standIn,
          type: standIn ? 'standard' : font.type || font.subtype || '?',
        });
      }
      if (include.has('fonts')) {
        const seen = new Set<string>();
        for (const id of fontIds) {
          const f = realNames.get(id);
          if (!f || seen.has(f.real)) continue;
          seen.add(f.real);
          emit(`FONT ${f.real}${f.real !== f.stored ? ` (stored as ${f.stored})` : ''} type=${f.type} ${f.embedded ? 'embedded' : 'not-embedded'}`);
        }
      }

      if (include.has('images')) {
        let k = 0;
        for (const im of paint.images) {
          if (!inRegion(im.box)) continue;
          k++;
          let desc = `IMAGE ${box(im.box)} ${im.width}x${im.height} px`;
          if (opts.extractImages) {
            const key = im.objId ?? `inline-${pno}-${k}`;
            if (!savedImages.has(key)) {
              let name = `p${pno}_img${k}.png`;
              try {
                const obj = im.inline ?? (im.objId ? await getObj(im.objId.startsWith('g_') ? page.commonObjs : page.objs, im.objId) : undefined);
                const png = imageToPng(obj);
                if (png) result.images.push({ name, png });
                else name = '(could not save: unsupported image format)';
              } catch (err: any) {
                name = `(could not save: ${err?.message || err})`;
              }
              savedImages.set(key, name);
            }
            desc += ` saved=${savedImages.get(key)}`;
          } else if (!im.objId) {
            desc += ' (inline image)';
          }
          emit(desc);
        }
      }

      // Text color: match each text item to the glyphs drawn, in order, ignoring white space.
      let cursor = 0;
      const colorFor = (s: string): string | null | undefined => {
        const key = s.replace(/\s+/g, '');
        if (!key) return undefined;
        let at = paint.glyphs.indexOf(key, cursor);
        if (at < 0) at = paint.glyphs.indexOf(key);
        if (at < 0) return undefined;
        cursor = at + key.length;
        return paint.glyphColors[at];
      };

      interface Run {
        text: string;
        box: Box;
        baseline: Pt;
        size: number;
        font: string;
        color: string;
        dir: Pt;
        invisible: boolean;
      }
      const runs: Run[] = [];
      for (const item of tc.items as any[]) {
        if (typeof item.str !== 'string' || !item.str.trim()) continue;
        const [a, b, c, d, e, f] = item.transform as Mat;
        const size = Math.hypot(c, d) || Math.hypot(a, b);
        const style = tc.styles?.[item.fontName] || {};
        const fontReal = realNames.get(item.fontName)?.real || cleanFont(style.fontFamily) || item.fontName;
        const baseline = apply(base, e, f);
        const dirRaw = { x: base[0] * a + base[2] * b, y: base[1] * a + base[3] * b };
        const dl = Math.hypot(dirRaw.x, dirRaw.y) || 1;
        const dir = { x: dirRaw.x / dl, y: dirRaw.y / dl };
        const ascent = typeof style.ascent === 'number' ? style.ascent : 0.8;
        const descent = typeof style.descent === 'number' ? style.descent : -0.2;
        const width = item.width || 0;
        const color = colorFor(item.str);
        const horizontal = Math.abs(dir.x - 1) < 0.001;
        const bx: Box = horizontal
          ? [baseline.x, baseline.y - ascent * size, baseline.x + width, baseline.y - descent * size]
          : bboxOf([baseline, { x: baseline.x + dir.x * width, y: baseline.y + dir.y * width }]);
        runs.push({
          text: item.str,
          box: bx,
          baseline,
          size,
          font: fontReal,
          color: color ?? '#000000',
          dir,
          invisible: color === null,
        });
      }

      // Join pieces of one line that share a style.
      const merged: Run[] = [];
      for (const r of runs) {
        const prev = merged[merged.length - 1];
        const horizontal = Math.abs(r.dir.x - 1) < 0.001;
        if (
          prev &&
          horizontal &&
          Math.abs(prev.dir.x - 1) < 0.001 &&
          prev.font === r.font &&
          Math.abs(prev.size - r.size) < 0.05 &&
          prev.color === r.color &&
          prev.invisible === r.invisible &&
          Math.abs(prev.baseline.y - r.baseline.y) < 0.5
        ) {
          const gap = r.box[0] - prev.box[2];
          if (gap > -0.5 && gap < 0.6 * r.size) {
            const space = gap > 0.15 * r.size && !/\s$/.test(prev.text) && !/^\s/.test(r.text) ? ' ' : '';
            prev.text += space + r.text;
            prev.box = [Math.min(prev.box[0], r.box[0]), Math.min(prev.box[1], r.box[1]), Math.max(prev.box[2], r.box[2]), Math.max(prev.box[3], r.box[3])];
            continue;
          }
        }
        merged.push({ ...r, box: [...r.box] as Box });
      }

      // The rules the page follows (box styles, arrangement, connectors), for drawing new content in its style.
      if (!region && include.has('drawings')) {
        const texts: DesignText[] = merged
          .filter((r) => !r.invisible && Math.abs(r.dir.x - 1) < 0.001 && r.text.trim())
          .map((r) => ({ text: r.text.trim(), box: r.box, baseY: r.baseline.y, font: r.font, size: r.size, color: r.color }));
        for (const line of describeDesign(W, H, paint.drawings.map(formatDrawing), texts)) emit(line);
      }

      if (include.has('drawings')) {
        for (const it of paint.drawings) {
          if (it.kind === 'RECT' && it.box && !inRegion(it.box)) continue;
          if (it.kind !== 'RECT' && region) {
            const nums = (it.text || '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) || [];
            const xs = nums.filter((_, i) => i % 2 === 0);
            const ys = nums.filter((_, i) => i % 2 === 1);
            if (xs.length && ys.length && !inRegion([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)])) continue;
          }
          emit(formatDrawing(it));
        }
      }

      if (include.has('text')) {
        const rows: [number, number, string][] = [];
        for (const r of merged) {
          if (!r.text.trim() || !inRegion(r.box)) continue;
          const style = [`font=${r.font}`, `size=${n(r.size)}`, `color=${r.color}`];
          if (/bold|black|heavy|semibold|demi/i.test(r.font)) style.push('bold');
          if (/italic|oblique/i.test(r.font)) style.push('italic');
          if (r.invisible) style.push('invisible');
          const key = style.join(' ');
          if (!textStyles.has(key)) {
            textStyles.set(key, `S${textStyles.size + 1}`);
            emit(`STYLE ${textStyles.get(key)} ${key}`);
          }
          const extra = Math.abs(r.dir.x - 1) > 0.001 ? ` dir=${pt(r.dir)}` : '';
          rows.push([
            r.box[1],
            r.box[0],
            `TEXT ${textStyles.get(key)} ${box(r.box)} base_y=${n(r.baseline.y)}${extra} ${JSON.stringify(r.text.trim())}`,
          ]);
        }
        rows.sort((p, q) => Math.round(p[0]) - Math.round(q[0]) || p[1] - q[1]);
        for (const row of rows) emit(row[2]);
      }
      page.cleanup();
    }
    result.text = lines.join('\n');
    return result;
  } finally {
    await doc.destroy();
  }
}
