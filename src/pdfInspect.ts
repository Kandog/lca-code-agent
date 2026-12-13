import * as fs from 'fs/promises';
import * as path from 'path';
import { resolveSafePathReal, getWorkspaceRootReal } from './pathGuard';
import { describePdf, LayoutError } from './pdfLayout';
import type { ToolResult } from './tools';
import type { ImageAttachment } from './types';

/**
 * inspect_pdf: describes a PDF's layout as text (page size, fonts, images, boxes, lines, text runs with exact
 * positions and styles), and - for a model that takes images - attaches pictures of the pages too, the way
 * Claude Code shows a PDF to Claude. Everything runs inside the extension: pdf.js reads the PDF (pdfLayout.ts)
 * and the chat panel draws the pictures (media/pdfRender.js). No Python, no native libraries, no network.
 */

export interface InspectPdfOptions {
  /** "1", "2-4", "1,3"; all pages when omitted. */
  pages?: string;
  /** [x0, y0, x1, y1] in points: only list what overlaps this area. */
  region?: number[];
  /** Which sections to list; all when omitted. */
  include?: string[];
  /** Save the embedded raster images (logos, photos) as PNG files. */
  extract_images?: boolean;
  /** Save a PNG picture of each listed page. */
  render?: boolean;
  /** Attach pictures of the pages for the model (only when it takes images). */
  attachImages?: boolean;
}

export interface PageRenderRequest {
  data: Uint8Array;
  pages: number[];
  /** Longest side of each picture, in pixels. */
  maxPx: number;
  /** Never enlarge more than this. */
  maxScale: number;
}
export interface PageImage {
  page: number;
  dataUrl: string;
  width: number;
  height: number;
}
export type PageRenderer = (req: PageRenderRequest) => Promise<PageImage[]>;

// What a model can usefully take in one result; more is shortened, keeping whole lines.
export const MAX_PDF_OUTPUT_CHARS = 40_000;
// Pictures attached to one result; more pages are listed as text only.
export const MAX_ATTACHED_PAGES = 4;
// Longest side of an attached picture: about what vision models read at full detail.
const ATTACH_MAX_PX = 1568;
// Saved page pictures (render): 2 pixels per point.
const RENDER_SCALE = 2;
const MAX_PDF_BYTES = 100_000_000;
const SECTIONS = ['fonts', 'images', 'drawings', 'text'];

let pageRenderer: PageRenderer | undefined;
let assetsDir: string | undefined;

/** The chat panel registers how pages are drawn (ChatViewProvider); tests can put in their own. */
export function setPdfPageRenderer(renderer: PageRenderer | undefined): void {
  pageRenderer = renderer;
}

/** Folder with pdf.js's standard_fonts/ and cmaps/ (media/pdfjs in the extension). */
export function setPdfAssetsDir(dir: string | undefined): void {
  assetsDir = dir;
}

/** Shortens on whole lines and says how to see the rest. */
export function capOutput(text: string, max = MAX_PDF_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf('\n', max);
  const kept = text.slice(0, cut > 0 ? cut : max);
  const shownLines = kept.split('\n').length;
  const totalLines = text.split('\n').length;
  return (
    kept +
    `\n[Output shortened: showing ${shownLines} of ${totalLines} lines. Call inspect_pdf again with "pages" ` +
    '(one page at a time), "region" (part of a page) or "include" (e.g. ["text"]) to see the rest.]'
  );
}

/** Folder for saved images and page pictures: .lca/pdf/<file name>/ in the project. */
function outputDirFor(root: string, pdfPath: string): string {
  const stem = path.basename(pdfPath, path.extname(pdfPath)).replace(/[^\w.-]+/g, '_').slice(0, 80) || 'pdf';
  return path.join(root, '.lca', 'pdf', stem);
}

function validRegion(r: unknown): number[] | undefined {
  if (!Array.isArray(r) || r.length !== 4) return undefined;
  const nums = r.map(Number);
  return nums.every((v) => Number.isFinite(v)) ? nums : undefined;
}

function decodeDataUrl(url: string): { mediaType: 'image/png' | 'image/jpeg'; data: string } | undefined {
  const m = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(url);
  return m ? { mediaType: m[1] as 'image/png' | 'image/jpeg', data: m[2] } : undefined;
}

/** Pages drawn by the chat panel; errors become a short reason instead of failing the whole tool. */
async function drawPages(req: PageRenderRequest): Promise<{ images: PageImage[]; error?: string }> {
  if (!pageRenderer) return { images: [], error: 'no page renderer is available (the LCA chat panel is not running)' };
  try {
    return { images: await pageRenderer(req) };
  } catch (err: any) {
    return { images: [], error: err?.message || String(err) };
  }
}

export async function inspectPdf(relPath: string, opts: InspectPdfOptions = {}): Promise<ToolResult> {
  try {
    if (!relPath || typeof relPath !== 'string') return { ok: false, output: 'Error: "path" is required.' };
    let filePath: string;
    try {
      filePath = await resolveSafePathReal(relPath);
    } catch (err: any) {
      return {
        ok: false,
        output:
          `Error: ${err.message} To inspect a PDF from elsewhere (e.g. Downloads), ask the user to copy it into ` +
          'the project folder first.',
      };
    }
    const stat = await fs.stat(filePath).catch(() => undefined);
    if (!stat) return { ok: false, output: `Error: ${relPath} does not exist.` };
    if (stat.isDirectory()) return { ok: false, output: `Error: "${relPath}" is a directory, not a PDF.` };
    if (stat.size > MAX_PDF_BYTES) return { ok: false, output: `Error: ${relPath} is over ${MAX_PDF_BYTES / 1e6} MB.` };
    const bytes = await fs.readFile(filePath);
    if (!bytes.subarray(0, 1024).includes('%PDF-')) return { ok: false, output: `Error: ${relPath} is not a PDF file.` };

    if (opts.region !== undefined && !validRegion(opts.region)) {
      return { ok: false, output: 'Error: "region" must be four numbers [x0, y0, x1, y1] in points.' };
    }
    const include = Array.isArray(opts.include) ? opts.include.filter((s) => SECTIONS.includes(String(s))) : undefined;
    if (Array.isArray(opts.include) && !include?.length) {
      return { ok: false, output: `Error: "include" must list some of: ${SECTIONS.join(', ')}.` };
    }

    const root = await getWorkspaceRootReal();
    const outDir = outputDirFor(root, filePath);
    const relOut = path.relative(root, outDir).split(path.sep).join('/');
    const assets = assetsDir ? assetsDir.replace(/[\\/]*$/, '/') : undefined;

    let layout;
    try {
      // pdf.js may keep (detach) the buffer it is given, so it gets its own copy.
      layout = await describePdf(new Uint8Array(bytes), {
        fileName: path.basename(filePath),
        pages: opts.pages !== undefined && opts.pages !== null ? String(opts.pages) : undefined,
        region: validRegion(opts.region),
        include,
        extractImages: !!opts.extract_images,
        assetsDir: assets,
      });
    } catch (err: any) {
      if (err instanceof LayoutError) return { ok: false, output: err.message };
      throw err;
    }

    let output = layout.text;
    const notes: string[] = [];

    if (layout.images.length) {
      await fs.mkdir(outDir, { recursive: true });
      for (const im of layout.images) await fs.writeFile(path.join(outDir, im.name), im.png);
    }

    if (opts.render) {
      const drawn = await drawPages({ data: new Uint8Array(bytes), pages: layout.pages, maxPx: 100_000, maxScale: RENDER_SCALE });
      if (drawn.images.length) {
        await fs.mkdir(outDir, { recursive: true });
        for (const im of drawn.images) {
          const decoded = decodeDataUrl(im.dataUrl);
          if (!decoded) continue;
          const name = `page${im.page}.${decoded.mediaType === 'image/png' ? 'png' : 'jpg'}`;
          await fs.writeFile(path.join(outDir, name), Buffer.from(decoded.data, 'base64'));
          output += `\nRENDER page ${im.page} saved=${name} (${im.width} x ${im.height} px, ${RENDER_SCALE} px per point)`;
        }
      } else {
        notes.push(`Page pictures could not be saved: ${drawn.error}.`);
      }
    }

    const images: ImageAttachment[] = [];
    if (opts.attachImages) {
      const pages = layout.pages.slice(0, MAX_ATTACHED_PAGES);
      const drawn = await drawPages({ data: new Uint8Array(bytes), pages, maxPx: ATTACH_MAX_PX, maxScale: 2 });
      for (const im of drawn.images) {
        const decoded = decodeDataUrl(im.dataUrl);
        if (!decoded) continue;
        const size = layout.sizes[im.page];
        const ptPerPx = size ? size.width / im.width : undefined;
        images.push({
          ...decoded,
          caption:
            `${path.basename(filePath)} page ${im.page} (${im.width} x ${im.height} px` +
            (ptPerPx ? `; 1 px = ${ptPerPx.toFixed(3)} pt` : '') +
            ')',
        });
      }
      if (images.length) {
        const shown = drawn.images.map((i) => i.page).join(', ');
        notes.push(
          `Pictures of page ${shown} are attached to this result. Use them to see the overall look (layout, ` +
            'colors, logos, line styles); take exact positions, sizes, fonts and colors from the listing above.' +
            (layout.pages.length > pages.length
              ? ` Only the first ${MAX_ATTACHED_PAGES} pages get pictures per call; ask for other pages with "pages".`
              : '')
        );
      } else if (drawn.error) {
        notes.push(`(Page pictures could not be made: ${drawn.error}. Work from the listing above.)`);
      }
    }

    if (layout.images.length || opts.render) {
      notes.push(
        `Saved files (the "saved=" names above) are in ${relOut}/. Copy any you need into the project's own ` +
          'folders rather than pointing the project at .lca/.'
      );
    }
    if (notes.length) output += '\n\n' + notes.join('\n');
    return { ok: true, output: capOutput(output), images: images.length ? images : undefined };
  } catch (err: any) {
    return { ok: false, output: `Error: ${err?.message || String(err)}` };
  }
}
