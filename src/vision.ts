import type { SetupConfig } from './setupConfig';

/**
 * Whether to show the model pictures (inspect_pdf's page images). "imageInput" in setup.json: 'on' always,
 * 'off' never, 'auto' (default) until the server rejects a request that carries one - then never again for
 * that model in this VS Code session, and the conversation goes on with the text layout only.
 */

const rejectedModels = new Set<string>();

export function imagesAllowed(cfg: Pick<SetupConfig, 'imageInput'>, modelKey: string): boolean {
  if (cfg.imageInput === 'off') return false;
  if (cfg.imageInput === 'on') return true;
  return !rejectedModels.has(modelKey);
}

export function markImagesRejected(modelKey: string): void {
  rejectedModels.add(modelKey);
}

/** For tests. */
export function resetImageSupport(): void {
  rejectedModels.clear();
}

/**
 * Whether a failed request's error looks like the server refusing pictures: a text-only model or a server that
 * only takes string content. Servers word this many ways, so this is deliberately broad; it is only consulted
 * when the request actually carried a picture.
 */
export function looksLikeImageRejection(message: string): boolean {
  return /image|vision|multimodal|multi-modal|image_url|mm_proj|mmproj|content (?:must|should) be a string|expected (?:a )?string|invalid (?:type|content)|unsupported content|content.*\b(?:array|list)\b|not support/i.test(
    message
  );
}
