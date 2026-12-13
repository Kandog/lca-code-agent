import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

// Run the way VS Code runs extensions: in an Electron "utility" process. pdf.js once took such a process for
// a web page and failed with "document is not defined" (esbuild.js now bundles it to always run as Node).
(process.versions as any).electron = (process.versions as any).electron || '35.0.0';
(process as any).type = 'utility';

// Must be set before the module under test (via the vscode stub) reads it.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-pdf-test-'));
process.env.LCA_TEST_ROOT = root;

import { inspectPdf, capOutput, setPdfPageRenderer, setPdfAssetsDir, PageRenderRequest } from '../pdfInspect';
import { fontFileName, parsePages } from '../pdfLayout';
import { encodePng } from '../pngEncode';
import { tinyPdf } from './pdfFixture';

/** A 1 x 1 PNG as a data URL, standing in for a page picture drawn by the chat panel. */
const DOT = `data:image/png;base64,${encodePng(1, 1, new Uint8Array([255, 255, 255]), 3).toString('base64')}`;

before(() => {
  setPdfAssetsDir(path.join(__dirname, '..', 'node_modules', 'pdfjs-dist'));
  fs.writeFileSync(path.join(root, 'tiny.pdf'), tinyPdf());
  fs.writeFileSync(path.join(root, 'notes.txt'), 'not a pdf');
});
after(() => {
  setPdfPageRenderer(undefined);
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* leftover temp folder is harmless */
  }
});

test('capOutput keeps whole lines and says how to see the rest', () => {
  const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
  assert.equal(capOutput(text, 10_000), text);
  const short = capOutput(text, 50);
  assert.match(short, /^line 0\nline 1\n/);
  assert.match(short, /Output shortened: showing \d+ of 100 lines/);
});

test('page lists are parsed and checked against the page count', () => {
  assert.deepEqual(parsePages(undefined, 3), [1, 2, 3]);
  assert.deepEqual(parsePages('1,3', 3), [1, 3]);
  assert.deepEqual(parsePages('2-', 3), [2, 3]);
  assert.throws(() => parsePages('5', 3), /page 5 is out of range; the PDF has 3 page/);
  assert.throws(() => parsePages('one', 3), /"pages" must look like/);
});

test('the PNG encoder writes a valid header and size', () => {
  const png = encodePng(3, 2, new Uint8Array(3 * 2 * 4), 4);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 3);
  assert.equal(png.readUInt32BE(20), 2);
  // The pixel data inflates back to 2 rows of (1 filter byte + 3 x 4 bytes).
  const idatLen = png.readUInt32BE(33);
  assert.equal(zlib.inflateSync(png.subarray(41, 41 + idatLen)).length, 2 * (1 + 12));
});

test("a font file's own name is read from its name table", () => {
  // A minimal sfnt with only a "name" table holding full name "Calibri Bold" (Windows, UTF-16BE).
  const full = Buffer.from('Calibri Bold', 'utf16le').swap16();
  const name = Buffer.alloc(6 + 12);
  name.writeUInt16BE(0, 0);
  name.writeUInt16BE(1, 2);
  name.writeUInt16BE(18, 4);
  name.writeUInt16BE(3, 6); // platform
  name.writeUInt16BE(1, 8); // encoding
  name.writeUInt16BE(0x409, 10); // language
  name.writeUInt16BE(4, 12); // nameID: full name
  name.writeUInt16BE(full.length, 14);
  name.writeUInt16BE(0, 16);
  const table = Buffer.concat([name, full]);
  const head = Buffer.alloc(12 + 16);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt16BE(1, 4);
  head.write('name', 12, 'latin1');
  head.writeUInt32BE(28, 20);
  head.writeUInt32BE(table.length, 24);
  assert.equal(fontFileName(new Uint8Array(Buffer.concat([head, table]))), 'Calibri Bold');
  assert.equal(fontFileName(new Uint8Array(4)), undefined);
});

test('inspect_pdf refuses a file that is not a PDF', async () => {
  const r = await inspectPdf('notes.txt');
  assert.equal(r.ok, false);
  assert.match(r.output, /not a PDF/);
});

test('inspect_pdf refuses a path outside the project', async () => {
  const r = await inspectPdf('../elsewhere.pdf');
  assert.equal(r.ok, false);
  assert.match(r.output, /copy it into the project/);
});

test('inspect_pdf checks its arguments', async () => {
  assert.match((await inspectPdf('tiny.pdf', { region: [1, 2] as any })).output, /"region" must be four numbers/);
  assert.match((await inspectPdf('tiny.pdf', { include: ['colors'] })).output, /"include" must list some of/);
  const bad = await inspectPdf('tiny.pdf', { pages: '3' });
  assert.equal(bad.ok, false);
  assert.match(bad.output, /page 3 is out of range; the PDF has 1 page/);
});

test('inspect_pdf lists page size, boxes, lines, images and text with top-left coordinates', async () => {
  const r = await inspectPdf('tiny.pdf');
  assert.ok(r.ok, r.output);
  assert.match(r.output, /=== Page 1: 200 x 100 pt \(landscape\) ===/);
  assert.match(r.output, /FONT Helvetica type=standard not-embedded/);
  // Bottom-up y 20..60 on a 100 pt page is top-down 40..80.
  assert.match(r.output, /RECT \[20 40 80 80\] fill=#0000ff stroke=#ff0000 width=2/);
  assert.match(r.output, /LINE \(100,50\) -> \(180,50\) stroke=#000000 width=1/);
  assert.match(r.output, /IMAGE \[120 70 160 90\] 2x2 px/);
  assert.match(r.output, /STYLE (S\d+) font=Helvetica size=12 color=#ff0000/);
  // Baseline at 70 from the bottom = 30 from the top.
  assert.match(r.output, /TEXT S\d+ \[100 [\d.]+ [\d.]+ [\d.]+\] base_y=30 "Hello"/);
  assert.equal(r.images, undefined);
});

test('inspect_pdf honours region and include', async () => {
  const textOnly = await inspectPdf('tiny.pdf', { include: ['text'] });
  assert.ok(textOnly.ok, textOnly.output);
  assert.doesNotMatch(textOnly.output, /RECT|LINE|IMAGE/);
  assert.match(textOnly.output, /"Hello"/);

  const left = await inspectPdf('tiny.pdf', { region: [0, 0, 90, 100] });
  assert.match(left.output, /RECT \[20 40 80 80\]/);
  assert.doesNotMatch(left.output, /"Hello"|LINE|IMAGE/);
});

test('extract_images saves the embedded image as a PNG under .lca/pdf', async () => {
  const r = await inspectPdf('tiny.pdf', { extract_images: true });
  assert.ok(r.ok, r.output);
  assert.match(r.output, /IMAGE \[120 70 160 90\] 2x2 px saved=p1_img1\.png/);
  const png = fs.readFileSync(path.join(root, '.lca', 'pdf', 'tiny', 'p1_img1.png'));
  assert.equal(png.readUInt32BE(16), 2);
  assert.equal(png.readUInt32BE(20), 2);
});

test('page pictures are attached for a model that takes images', async () => {
  let asked: PageRenderRequest | undefined;
  setPdfPageRenderer(async (req) => {
    asked = req;
    return req.pages.map((page) => ({ page, dataUrl: DOT, width: 400, height: 200 }));
  });
  const r = await inspectPdf('tiny.pdf', { attachImages: true });
  assert.ok(r.ok, r.output);
  assert.deepEqual(asked?.pages, [1]);
  assert.equal(asked?.maxPx, 1568);
  assert.equal(r.images?.length, 1);
  assert.equal(r.images?.[0].mediaType, 'image/png');
  assert.match(r.images![0].caption, /tiny\.pdf page 1 \(400 x 200 px; 1 px = 0\.500 pt\)/);
  assert.match(r.output, /Pictures of page 1 are attached to this result/);

  // Not asked for: no drawing at all.
  asked = undefined;
  const plain = await inspectPdf('tiny.pdf');
  assert.equal(asked, undefined);
  assert.equal(plain.images, undefined);
});

test('without a page renderer the listing still comes back, with a note', async () => {
  setPdfPageRenderer(undefined);
  const r = await inspectPdf('tiny.pdf', { attachImages: true });
  assert.ok(r.ok, r.output);
  assert.equal(r.images, undefined);
  assert.match(r.output, /Page pictures could not be made: no page renderer is available/);
  assert.match(r.output, /"Hello"/);
});

test('render saves page pictures under .lca/pdf', async () => {
  setPdfPageRenderer(async (req) => req.pages.map((page) => ({ page, dataUrl: DOT, width: 400, height: 200 })));
  const r = await inspectPdf('tiny.pdf', { render: true });
  assert.ok(r.ok, r.output);
  assert.match(r.output, /RENDER page 1 saved=page1\.png \(400 x 200 px, 2 px per point\)/);
  assert.ok(fs.existsSync(path.join(root, '.lca', 'pdf', 'tiny', 'page1.png')));
});

test('the DESIGN summary gives box styles, text placement, stacks and connectors', () => {
  // A manager box (double border) over two staff boxes stacked on the left, joined by an elbow connector
  // down a trunk with a stub into each box - the pattern of an org chart.
  const drawings = [
    'RECT [100 50 220 104] fill=#ffffff stroke=#404040 width=0.2 inner_border_inset=1.8',
    'RECT [60 130 160 175] fill=#ffffff stroke=#404040 width=0.2',
    'RECT [60 184 160 229] fill=#ffffff stroke=#404040 width=0.2',
    'POLY (160,104) (160,113) (51,113) (51,206.5) (60,206.5) stroke=#404040 width=1',
    'LINE (60,152.5) -> (51,152.5) stroke=#404040 width=1',
  ];
  const t = (text: string, x0: number, x1: number, baseY: number, font = 'Calibri') => ({
    text,
    box: [x0, baseY - 6.5, x1, baseY + 1.6] as [number, number, number, number],
    baseY,
    font,
    size: 8,
    color: '#000000',
  });
  const texts = [
    t('Manager, Systems', 130, 190, 65, 'Calibri-Bold'),
    t('(0375) 1', 145, 175, 74.6),
    t('Analyst', 95, 125, 145),
    t('(0108) 2', 95, 125, 154.6),
    t('Analyst', 95, 125, 199),
    t('(0108) 2', 95, 125, 208.6),
    t('Technology Division', 100, 300, 20, 'Calibri-Bold'),
  ];
  const { describeDesign } = require('../pdfDesign') as typeof import('../pdfDesign');
  const out = describeDesign(400, 300, drawings, texts).join('\n');
  assert.match(out, /^DESIGN/);
  assert.match(out, /B1: 2 box\(es\), fill #ffffff, border #404040 0\.2 pt, solid; width 100, height 45\./);
  assert.match(out, /B2: 1 box\(es\), .*double \(second line 1\.8 pt inside\).*1 of 1 have a connector going down/);
  assert.match(out, /first line Calibri 8pt \(all lines alike\); each line centred in the box; first baseline 15 pt below the box top, baselines 9\.6 pt apart/);
  assert.match(out, /first line Calibri-Bold 8pt; then Calibri 8pt/);
  assert.match(out, /Vertical stacks .*1 stack\(s\) of 2 boxes; gap between boxes 9 pt/);
  assert.match(out, /Connectors: 2 line\(s\)\/polyline\(s\), mostly #404040 1 pt solid; all run only horizontally\/vertically/);
  assert.match(out, /1 leave a box's bottom edge \(1 at its centre\); 2 meet a box's left side/);
  assert.match(out, /Segment into a box's side: 9 pt long/);
  assert.match(out, /"Technology Division" Calibri-Bold 8pt/);
});

test('a page with fewer than two boxes gets no DESIGN summary', async () => {
  const { describeDesign } = require('../pdfDesign') as typeof import('../pdfDesign');
  assert.deepEqual(describeDesign(200, 100, ['RECT [10 10 50 40] fill=#ffffff stroke=#000000 width=1'], []), []);
});

test('the DESIGN summary reports curved connectors and arrowheads (e.g. a Graphviz chart)', () => {
  const { describeDesign } = require('../pdfDesign') as typeof import('../pdfDesign');
  const out = describeDesign(
    600,
    800,
    [
      'SHAPE [100 100 200 130] rounded-rect radius=6.9 segments=8 curves=4 fill=#ffffff stroke=#404040 width=0.6',
      'SHAPE [300 200 400 230] rounded-rect radius=7 segments=8 curves=4 fill=#ffffff stroke=#404040 width=0.6',
      'CURVE (200,115) -> (294,215) box=[200 115 294 215] segments=3 stroke=#404040 width=0.6',
      'POLY closed (294,212) (300,215) (294,218) fill=#404040 stroke=#404040 width=0.6',
    ],
    []
  ).join('\n');
  assert.match(out, /B1: 2 box\(es\), .*rounded corners radius 7;/);
  assert.match(out, /Connectors: 1 line\(s\)\/polyline\(s\), .*0 of 1 run only horizontally\/vertically.*; 1 are curves; 1 arrowhead\(s\)\./);
});
