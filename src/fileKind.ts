import * as fs from 'fs/promises';
import { resolveSafePathReal } from './pathGuard';
import type { ToolResult } from './tools';
import type { ImageAttachment } from './types';

/**
 * What a file really is, from its first bytes (not its name), so each file goes to the tool that can read it:
 * PDFs to inspect_pdf, pictures to viewImage, text to read_file. A model that calls the wrong one - inspect_pdf
 * on a screenshot, read_file on a PDF - gets the right answer instead of an error.
 */
export type FileKind = 'pdf' | 'image' | 'binary' | 'text';

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp';

// Raw bytes of a picture sent to the model: base64 of this stays under the 5 MB most servers accept.
const MAX_ATTACH_BYTES = 3_700_000;
const MAX_IMAGE_BYTES = 50_000_000;

export function imageFormat(buf: Buffer): ImageFormat | undefined {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return 'gif';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf.length >= 26 && buf.toString('latin1', 0, 2) === 'BM') return 'bmp';
  return undefined;
}

export function kindOf(head: Buffer): FileKind {
  if (head.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  if (imageFormat(head)) return 'image';
  const n = Math.min(head.length, 8000);
  for (let i = 0; i < n; i++) if (head[i] === 0) return 'binary';
  return 'text';
}

async function readHead(absPath: string, bytes: number): Promise<Buffer> {
  const handle = await fs.open(absPath, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The kind of a project file, or undefined when it can't be read (the tool then reports why itself). */
export async function sniffFile(relPath: unknown): Promise<FileKind | undefined> {
  if (!relPath || typeof relPath !== 'string') return undefined;
  try {
    const abs = await resolveSafePathReal(relPath);
    const stat = await fs.stat(abs);
    if (!stat.isFile()) return undefined;
    return kindOf(await readHead(abs, 8000));
  } catch {
    return undefined;
  }
}

/** Width and height in pixels, read from the file header. */
export function imageSize(buf: Buffer, format: ImageFormat): { width: number; height: number } | undefined {
  try {
    switch (format) {
      case 'png':
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      case 'gif':
        return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
      case 'bmp':
        return { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) };
      case 'webp': {
        const chunk = buf.toString('latin1', 12, 16);
        if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
        if (chunk === 'VP8L') {
          const b = buf.readUInt32LE(21);
          return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) };
        }
        if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
        return undefined;
      }
      case 'jpeg': {
        let i = 2;
        while (i + 9 < buf.length) {
          if (buf[i] !== 0xff) return undefined;
          const marker = buf[i + 1];
          // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC), hold the frame size.
          if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
          }
          i += 2 + buf.readUInt16BE(i + 2);
        }
        return undefined;
      }
    }
  } catch {
    return undefined;
  }
}

/**
 * Shows a picture (PNG, JPEG, GIF, WebP, BMP) to the model: its format and size as text, and - when the model
 * takes images and the file is PNG or JPEG of a sendable size - the picture itself.
 */
export async function viewImage(relPath: string, opts: { attachImages?: boolean } = {}): Promise<ToolResult> {
  try {
    if (!relPath || typeof relPath !== 'string') return { ok: false, output: 'Error: "path" is required.' };
    const abs = await resolveSafePathReal(relPath);
    const stat = await fs.stat(abs);
    if (stat.isDirectory()) return { ok: false, output: `Error: "${relPath}" is a directory, not an image.` };
    if (stat.size > MAX_IMAGE_BYTES) return { ok: false, output: `Error: ${relPath} is over ${MAX_IMAGE_BYTES / 1e6} MB.` };
    const buf = await fs.readFile(abs);
    const format = imageFormat(buf);
    if (!format) return { ok: false, output: `Error: ${relPath} is not an image file (PNG, JPEG, GIF, WebP or BMP).` };
    const size = imageSize(buf, format);
    const dims = size ? `${size.width} x ${size.height} px` : 'size unknown';
    const kb = `${Math.round(stat.size / 1024)} KB`;
    let output = `${relPath}: ${format.toUpperCase()} image, ${dims}, ${kb}.`;

    if (!opts.attachImages) {
      output +=
        '\n[This model is not set up to take pictures (or the server rejected them), so only the file details are ' +
        'shown. To learn more, analyze it with a script via execute_command, or ask the user what it shows.]';
      return { ok: true, output };
    }
    if (format !== 'png' && format !== 'jpeg') {
      output += `\n[${format.toUpperCase()} pictures can't be sent to the model; convert it to PNG with a script via execute_command to see it.]`;
      return { ok: true, output };
    }
    if (stat.size > MAX_ATTACH_BYTES) {
      output += `\n[Too large to send to the model (over ${(MAX_ATTACH_BYTES / 1e6).toFixed(1)} MB); make a smaller copy with a script via execute_command to see it.]`;
      return { ok: true, output };
    }
    const image: ImageAttachment = {
      mediaType: format === 'png' ? 'image/png' : 'image/jpeg',
      data: buf.toString('base64'),
      caption: `${relPath} (${dims})`,
    };
    output += '\nThe picture is attached.';
    return { ok: true, output, images: [image] };
  } catch (err: any) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}

