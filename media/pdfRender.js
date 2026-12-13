// Draws PDF pages to pictures for inspect_pdf, inside the chat panel: the panel is a browser page with a real
// canvas, so no native library is needed. pdf.js is loaded on first use from media/pdfjs/ (copied there from
// pdfjs-dist by esbuild.js).
(function () {
  let pdfjsPromise = null;

  /** pdf.js and one worker for it, reused by every drawing. */
  function loadPdfjs(base) {
    if (!pdfjsPromise) {
      pdfjsPromise = (async () => {
        const lib = await import(base + 'pdf.min.mjs');
        lib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';
        // Parsing runs in a real background worker, so a hidden panel (whose own timers are slowed down) does
        // not stall it. The panel may not start a worker from the extension's files directly, so it is started
        // from a copy (blob:). If that fails, pdf.js runs its worker code in this page instead.
        let worker = null;
        try {
          const code = await (await fetch(base + 'pdf.worker.min.mjs')).text();
          const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
          worker = new lib.PDFWorker({ port: new Worker(url, { type: 'module' }) });
        } catch (err) {
          globalThis.pdfjsWorker = await import(base + 'pdf.worker.min.mjs');
        }
        return { lib, worker };
      })();
      pdfjsPromise.catch(() => (pdfjsPromise = null));
    }
    return pdfjsPromise;
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // Pictures over this size (as a data URL) are sent as JPEG instead of PNG.
  const MAX_PNG_CHARS = 2000000;

  /**
   * msg: { data: base64 PDF, pages: [1-based], maxPx: longest side in pixels, maxScale }
   * Returns [{ page, dataUrl, width, height }].
   */
  window.lcaRenderPdfPages = async function (msg) {
    const base = document.body.dataset.pdfjs || '';
    if (!base) throw new Error('pdf.js is not available in this panel');
    const { lib, worker } = await loadPdfjs(base);
    const doc = await lib.getDocument({
      data: base64ToBytes(msg.data),
      ...(worker ? { worker } : {}),
      isEvalSupported: false,
      standardFontDataUrl: base + 'standard_fonts/',
      cMapUrl: base + 'cmaps/',
      cMapPacked: true,
      // Fonts and character maps are fetched here and handed to the worker, which may not fetch them itself.
      useWorkerFetch: false,
      verbosity: 0,
    }).promise;
    const images = [];
    try {
      for (const p of msg.pages) {
        const page = await doc.getPage(p);
        const unit = page.getViewport({ scale: 1 });
        const scale = Math.min(msg.maxScale || 2, (msg.maxPx || 1568) / Math.max(unit.width, unit.height));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext('2d');
        // intent "print": draw straight through. The on-screen intent waits for animation frames between slices,
        // which never come while the panel is hidden. It also shows the page as it prints.
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport, intent: 'print' }).promise;
        let dataUrl = canvas.toDataURL('image/png');
        if (dataUrl.length > MAX_PNG_CHARS) dataUrl = canvas.toDataURL('image/jpeg', 0.9);
        images.push({ page: p, dataUrl, width: canvas.width, height: canvas.height });
        page.cleanup();
        canvas.width = 0;
        canvas.height = 0;
      }
    } finally {
      await doc.destroy();
    }
    return images;
  };
})();
