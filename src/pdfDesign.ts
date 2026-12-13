/**
 * The DESIGN part of inspect_pdf's listing: the rules a page follows, worked out from its drawings and text, so
 * a model can draw NEW content in the same style (e.g. an org chart from other data) instead of copying the page
 * item by item. It names the box styles with their sizes and how text sits inside them, how boxes are arranged
 * (rows, vertical stacks, gaps), and how connector lines run between boxes.
 *
 * Works on the listing's own drawing lines (RECT/SHAPE/LINE/POLY, as pdfLayout formats them) and on the page's
 * text lines, so it describes exactly what the rest of the listing shows.
 */

export type Box = [number, number, number, number];

export interface DesignText {
  text: string;
  box: Box;
  baseY: number;
  font: string;
  size: number;
  color: string;
}

interface Framed {
  box: Box;
  fill?: string;
  stroke?: string;
  width?: number;
  dash?: string;
  inner?: number;
  radius?: number;
}

interface Pt {
  x: number;
  y: number;
}

interface Connector {
  points: Pt[];
  curved?: boolean;
  stroke?: string;
  width?: number;
  dash?: string;
}

const NUM = '-?\\d+(?:\\.\\d+)?';

function r1(v: number): string {
  const s = (Math.round(v * 10) / 10).toFixed(1);
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}

function median(values: number[]): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** "12" or "9-17 (typical 12)". */
function spread(values: number[]): string {
  if (!values.length) return '?';
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  if (hi - lo < 1) return r1(median(values));
  return `${r1(lo)}-${r1(hi)} (typical ${r1(median(values))})`;
}

function attrs(rest: string): Omit<Framed, 'box'> {
  const fill = rest.match(/fill=(#[0-9a-f]{6}|none)/i)?.[1];
  const stroke = rest.match(/stroke=(#[0-9a-f]{6})/i)?.[1];
  const width = rest.match(new RegExp(`width=(${NUM})`))?.[1];
  const dash = rest.match(/dash=\[([^\]]*)\]/)?.[1];
  const inner = rest.match(new RegExp(`inner_border_inset=(${NUM})`))?.[1];
  const radius = rest.match(new RegExp(`radius=(${NUM})`))?.[1];
  return {
    fill: fill && fill !== 'none' ? fill.toLowerCase() : undefined,
    stroke: stroke?.toLowerCase(),
    width: width !== undefined ? Number(width) : undefined,
    dash,
    inner: inner !== undefined ? Number(inner) : undefined,
    radius: radius !== undefined ? Number(radius) : undefined,
  };
}

function parseDrawings(lines: string[]): { framed: Framed[]; connectors: Connector[]; arrowheads: number } {
  const framed: Framed[] = [];
  const connectors: Connector[] = [];
  let arrowheads = 0;
  const pointRe = new RegExp(`\\((${NUM}),(${NUM})\\)`, 'g');
  for (const line of lines.flatMap((l) => l.split('\n'))) {
    const shape = line.match(new RegExp(`^(RECT|SHAPE) \\[(${NUM}) (${NUM}) (${NUM}) (${NUM})\\](.*)$`));
    if (shape) {
      const rest = shape[6];
      if (shape[1] === 'SHAPE' && !/rounded-rect/.test(rest)) continue;
      framed.push({ box: [+shape[2], +shape[3], +shape[4], +shape[5]], ...attrs(rest) });
      continue;
    }
    const curve = line.match(new RegExp(`^CURVE \\((${NUM}),(${NUM})\\) -> \\((${NUM}),(${NUM})\\)(.*)$`));
    if (curve) {
      const a = attrs(curve[5].replace(/box=\[[^\]]*\]/, ''));
      connectors.push({ points: [{ x: +curve[1], y: +curve[2] }, { x: +curve[3], y: +curve[4] }], curved: true, stroke: a.stroke, width: a.width, dash: a.dash });
      continue;
    }
    const m = line.match(/^(LINE|POLY)( closed)?\s(.*)$/);
    if (!m || /too many points/.test(m[3])) continue;
    const points = [...m[3].matchAll(pointRe)].map((p) => ({ x: +p[1], y: +p[2] }));
    if (m[2]) {
      // A small filled triangle is an arrowhead.
      const xs = points.map((p) => p.x);
      const ys = points.map((p) => p.y);
      if (points.length <= 4 && /fill=#/.test(m[3]) && Math.max(...xs) - Math.min(...xs) < 12 && Math.max(...ys) - Math.min(...ys) < 12) arrowheads++;
      continue;
    }
    if (points.length < 2) continue;
    const a = attrs(m[3].replace(pointRe, ''));
    connectors.push({ points, stroke: a.stroke, width: a.width, dash: a.dash });
  }
  return { framed, connectors, arrowheads };
}

/** Joins the pieces one visible box is painted with (a fill, then a border, maybe drawn a little apart). */
function mergeFramed(items: Framed[]): Framed[] {
  const out: Framed[] = [];
  for (const it of items) {
    const twin = out.find((o) => o.box.every((v, i) => Math.abs(v - it.box[i]) <= 1.5));
    if (!twin) {
      out.push({ ...it, box: [...it.box] as Box });
      continue;
    }
    twin.fill ??= it.fill;
    if (it.stroke && !twin.stroke) {
      twin.stroke = it.stroke;
      twin.width = it.width;
      twin.dash = it.dash;
    }
    twin.inner ??= it.inner;
    twin.radius ??= it.radius;
  }
  return out;
}

function styleKey(b: Framed): string {
  const parts = [
    `fill ${b.fill ?? 'none'}`,
    `border ${b.stroke} ${r1(b.width ?? 1)} pt`,
    b.dash ? `dashed [${b.dash}]` : 'solid',
  ];
  if (b.inner) parts.push(`double (second line ${r1(b.inner)} pt inside)`);
  if (b.radius) parts.push(`rounded corners radius ${r1(Math.round(b.radius * 2) / 2)}`);
  return parts.join(', ');
}

const inside = (t: DesignText, b: Box) => {
  const cx = (t.box[0] + t.box[2]) / 2;
  const cy = (t.box[1] + t.box[3]) / 2;
  return cx > b[0] && cx < b[2] && cy > b[1] && cy < b[3];
};

const fontSpec = (t: DesignText) => `${t.font} ${r1(t.size)}pt${t.color !== '#000000' ? ` ${t.color}` : ''}`;

function mostCommon(values: string[]): [string, number] {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
}

/** Groups numbers that lie within tol of their neighbour. */
function cluster<T>(items: T[], key: (t: T) => number, tol: number): T[][] {
  const sorted = [...items].sort((a, b) => key(a) - key(b));
  const groups: T[][] = [];
  for (const it of sorted) {
    const g = groups[groups.length - 1];
    if (g && key(it) - key(g[g.length - 1]) <= tol) g.push(it);
    else groups.push([it]);
  }
  return groups;
}

type Edge = 'top' | 'bottom' | 'left' | 'right';

function touches(p: Pt, b: Box): Edge | undefined {
  const tol = 1.5;
  const withinX = p.x >= b[0] - tol && p.x <= b[2] + tol;
  const withinY = p.y >= b[1] - tol && p.y <= b[3] + tol;
  if (withinX && Math.abs(p.y - b[3]) <= tol) return 'bottom';
  if (withinX && Math.abs(p.y - b[1]) <= tol) return 'top';
  if (withinY && Math.abs(p.x - b[0]) <= tol) return 'left';
  if (withinY && Math.abs(p.x - b[2]) <= tol) return 'right';
  return undefined;
}

/**
 * The DESIGN lines for one page, or [] when the page has too few boxes to have a design worth describing.
 * texts: the page's horizontal, visible text lines.
 */
export function describeDesign(width: number, height: number, drawingLines: string[], texts: DesignText[]): string[] {
  const { framed, connectors, arrowheads } = parseDrawings(drawingLines);
  const boxes = mergeFramed(framed).filter((b) => {
    const w = b.box[2] - b.box[0];
    const h = b.box[3] - b.box[1];
    return b.stroke && w >= 20 && h >= 10 && !(w > 0.9 * width && h > 0.9 * height);
  });
  if (boxes.length < 2) return [];

  const out: string[] = [];
  out.push('DESIGN (the rules this page follows, measured from it - use them to lay out NEW content in the same style):');

  // Where the content sits on the page.
  const all: Box[] = [...boxes.map((b) => b.box), ...texts.map((t) => t.box)];
  const x0 = Math.min(...all.map((b) => b[0]));
  const y0 = Math.min(...all.map((b) => b[1]));
  const x1 = Math.max(...all.map((b) => b[2]));
  const y1 = Math.max(...all.map((b) => b[3]));
  out.push(
    `  Page ${r1(width)} x ${r1(height)} pt ${width > height ? 'landscape' : 'portrait'}; content spans x ${r1(x0)}-${r1(x1)}, ` +
      `y ${r1(y0)}-${r1(y1)} (margins: left ${r1(x0)}, right ${r1(width - x1)}, top ${r1(y0)}, bottom ${r1(height - y1)}).`
  );

  // Which box each text line belongs to (the smallest one around it).
  const owner = new Map<DesignText, Framed>();
  for (const t of texts) {
    let best: Framed | undefined;
    for (const b of boxes) {
      if (!inside(t, b.box)) continue;
      if (!best || (b.box[2] - b.box[0]) * (b.box[3] - b.box[1]) < (best.box[2] - best.box[0]) * (best.box[3] - best.box[1])) best = b;
    }
    if (best) owner.set(t, best);
  }
  const textOf = (b: Framed) => texts.filter((t) => owner.get(t) === b).sort((p, q) => p.baseY - q.baseY || p.box[0] - q.box[0]);

  // Boxes with a connector leaving their bottom edge: the ones others hang from.
  const parents = new Set<Framed>();
  for (const c of connectors) {
    if (c.dash) continue;
    for (const p of [c.points[0], c.points[c.points.length - 1]]) {
      const b = boxes.find((x) => touches(p, x.box) === 'bottom');
      if (b) parents.add(b);
    }
  }

  // Box styles.
  const groups = new Map<string, Framed[]>();
  for (const b of boxes) {
    const k = styleKey(b);
    groups.set(k, [...(groups.get(k) || []), b]);
  }
  const styleName = new Map<Framed, string>();
  const sortedGroups = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  sortedGroups.forEach(([, list], i) => list.forEach((b) => styleName.set(b, `B${i + 1}`)));
  out.push(`  Box styles (${boxes.length} boxes with a border):`);
  sortedGroups.forEach(([key, list], i) => {
    const ws = list.map((b) => b.box[2] - b.box[0]);
    const hs = list.map((b) => b.box[3] - b.box[1]);
    const parentCount = list.filter((b) => parents.has(b)).length;
    out.push(
      `    B${i + 1}: ${list.length} box(es), ${key}; width ${spread(ws)}, height ${spread(hs)}` +
        (parentCount ? `; ${parentCount} of ${list.length} have a connector going down to boxes below them` : '') +
        '.'
    );

    // How text sits inside this style of box.
    const filled = list.map((b) => ({ b, lines: textOf(b) })).filter((e) => e.lines.length);
    if (!filled.length) return;
    const first = mostCommon(filled.map((e) => fontSpec(e.lines[0])));
    const rest = mostCommon(filled.flatMap((e) => e.lines.slice(1).filter((t) => fontSpec(t) !== first[0]).map(fontSpec)));
    const firstFontLines = filled.map((e) => e.lines.filter((t) => fontSpec(t) === first[0]).length);
    const counts = filled.map((e) => e.lines.length);
    const topPad = filled.map((e) => e.lines[0].baseY - e.b.box[1]);
    const bottomPad = filled.map((e) => e.b.box[3] - e.lines[e.lines.length - 1].box[3]);
    const pitch = filled.flatMap((e) => e.lines.slice(1).map((t, j) => t.baseY - e.lines[j].baseY).filter((d) => d > 1));
    const offsets = filled.flatMap((e) => e.lines.map((t) => (t.box[0] + t.box[2]) / 2 - (e.b.box[0] + e.b.box[2]) / 2));
    const lefts = filled.flatMap((e) => e.lines.map((t) => t.box[0] - e.b.box[0]));
    const centred = Math.abs(median(offsets.map(Math.abs))) < 2;
    const align = centred
      ? 'each line centred in the box'
      : `lines left-aligned ${spread(lefts)} pt in from the box's left edge`;
    let textLine =
      `       Text: ${spread(counts)} line(s); first line ${first[0]}` +
      (rest[1] && Math.max(...firstFontLines) > 1 ? ` (long text in this font wraps onto up to ${Math.max(...firstFontLines)} lines)` : '') +
      (rest[1] ? `; then ${rest[0]}` : first[0] && filled.every((e) => e.lines.every((t) => fontSpec(t) === first[0])) ? ' (all lines alike)' : '') +
      `; ${align}; first baseline ${spread(topPad)} pt below the box top`;
    if (pitch.length) textLine += `, baselines ${spread(pitch)} pt apart`;
    textLine += `, ${spread(bottomPad)} pt free under the last line.`;
    out.push(textLine);
    const ex = filled.reduce((a, b) => (b.lines.length > a.lines.length ? b : a));
    out.push(
      `       Example [${ex.b.box.map(r1).join(' ')}]: ` +
        ex.lines.map((t) => `${JSON.stringify(t.text)} (${fontSpec(t)}, base_y +${r1(t.baseY - ex.b.box[1])})`).join(' / ')
    );
  });

  // Arrangement: rows of boxes with the same top, and vertical stacks with the same left edge.
  const rows = cluster(boxes, (b) => b.box[1], 2).filter((g) => g.length >= 2);
  if (rows.length) {
    out.push('  Rows (boxes whose tops line up):');
    for (const row of rows.slice(0, 10)) {
      const xs = [...row].sort((a, b) => a.box[0] - b.box[0]);
      const gaps = xs.slice(1).map((b, i) => b.box[0] - xs[i].box[2]).filter((g) => g > 0);
      out.push(
        `    y=${r1(row[0].box[1])}: ${row.length} boxes (${[...new Set(xs.map((b) => styleName.get(b)))].join(', ')}), ` +
          `x from ${r1(xs[0].box[0])} to ${r1(xs[xs.length - 1].box[2])}${gaps.length ? `, gaps between them ${spread(gaps)}` : ''}.`
      );
    }
    const levels = rows.map((r) => r[0].box[1]);
    if (levels.length > 1) {
      const spacing = levels.slice(1).map((y, i) => y - levels[i]);
      out.push(`    Row tops are ${spread(spacing)} pt apart.`);
    }
  }
  const stacks: Framed[][] = [];
  for (const col of cluster(boxes, (b) => b.box[0], 3)) {
    const byY = [...col].sort((a, b) => a.box[1] - b.box[1]);
    let run: Framed[] = [];
    for (const b of byY) {
      const prev = run[run.length - 1];
      if (prev && b.box[1] - prev.box[3] >= 0 && b.box[1] - prev.box[3] <= 40) run.push(b);
      else {
        if (run.length >= 2) stacks.push(run);
        run = [b];
      }
    }
    if (run.length >= 2) stacks.push(run);
  }
  if (stacks.length) {
    const gaps = stacks.flatMap((s) => s.slice(1).map((b, i) => b.box[1] - s[i].box[3]));
    out.push(
      `  Vertical stacks (boxes under each other, same left edge): ${stacks.length} stack(s) of ${spread(stacks.map((s) => s.length))} boxes; ` +
        `gap between boxes ${spread(gaps)} pt; box width in a stack ${spread(stacks.flatMap((s) => s.map((b) => b.box[2] - b.box[0])))}.`
    );
    for (const s of stacks.slice(0, 6)) {
      out.push(`    x=${r1(s[0].box[0])}: ${s.length} boxes from y=${r1(s[0].box[1])} to ${r1(s[s.length - 1].box[3])}`);
    }
  }

  // Connectors.
  if (connectors.length) {
    const curved = connectors.filter((c) => c.curved).length;
    const orth = connectors.filter((c) => !c.curved && c.points.slice(1).every((p, i) => Math.abs(p.x - c.points[i].x) < 0.8 || Math.abs(p.y - c.points[i].y) < 0.8));
    const solid = connectors.filter((c) => !c.dash);
    const ends: Record<Edge, number> = { top: 0, bottom: 0, left: 0, right: 0 };
    const centredEnds = { top: 0, bottom: 0 };
    const drops: number[] = [];
    const stubs: number[] = [];
    for (const c of solid) {
      for (const [p, q] of [
        [c.points[0], c.points[1]],
        [c.points[c.points.length - 1], c.points[c.points.length - 2]],
      ]) {
        const hit = boxes.map((b) => ({ b, e: touches(p, b.box) })).find((h) => h.e);
        if (!hit?.e) continue;
        ends[hit.e]++;
        const len = Math.hypot(q.x - p.x, q.y - p.y);
        if (hit.e === 'top' || hit.e === 'bottom') {
          if (Math.abs(p.x - (hit.b.box[0] + hit.b.box[2]) / 2) < 2.5) centredEnds[hit.e]++;
          drops.push(len);
        } else {
          stubs.push(len);
        }
      }
    }
    const styles = mostCommon(solid.map((c) => `${c.stroke ?? '?'} ${r1(c.width ?? 1)} pt`));
    out.push(
      `  Connectors: ${connectors.length} line(s)/polyline(s)` +
        (solid.length ? `, mostly ${styles[0]} solid` : '') +
        (connectors.length - solid.length ? `, ${connectors.length - solid.length} dashed` : '') +
        `; ${orth.length === connectors.length ? 'all' : `${orth.length} of ${connectors.length}`} run only horizontally/vertically (elbow connectors, no diagonals or curves)` +
        (curved ? `; ${curved} are curves` : '') +
        (arrowheads ? `; ${arrowheads} arrowhead(s)` : '; no arrowheads') +
        '.'
    );
    const endParts: string[] = [];
    if (ends.bottom) endParts.push(`${ends.bottom} leave a box's bottom edge${centredEnds.bottom ? ` (${centredEnds.bottom} at its centre)` : ''}`);
    if (ends.top) endParts.push(`${ends.top} enter a box's top edge${centredEnds.top ? ` (${centredEnds.top} at its centre)` : ''}`);
    if (ends.left) endParts.push(`${ends.left} meet a box's left side`);
    if (ends.right) endParts.push(`${ends.right} meet a box's right side`);
    if (endParts.length) out.push(`    Connector ends: ${endParts.join('; ')}.`);
    if (drops.length) out.push(`    First/last segment at a top or bottom edge: ${spread(drops)} pt long.`);
    if (stubs.length) out.push(`    Segment into a box's side: ${spread(stubs)} pt long (a vertical line runs beside a stack, with a short stub into each box).`);
  }

  // Text that is not in a box: titles, headings, notes.
  const loose = texts.filter((t) => !owner.has(t)).sort((a, b) => b.size - a.size || a.box[1] - b.box[1]);
  if (loose.length) {
    out.push('  Text outside boxes (largest first):');
    for (const t of loose.slice(0, 6)) {
      const cx = (t.box[0] + t.box[2]) / 2;
      const where = Math.abs(cx - width / 2) < 6 ? `centred on the page (x=${r1(cx)})` : `at x=${r1(t.box[0])}`;
      out.push(`    ${JSON.stringify(t.text.length > 60 ? t.text.slice(0, 57) + '...' : t.text)} ${fontSpec(t)}, ${where}, base_y=${r1(t.baseY)}`);
    }
  }
  return out;
}
