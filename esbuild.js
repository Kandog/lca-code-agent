const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const watch = process.argv.includes('--watch');
const testBuild = process.argv.includes('--test');

/**
 * pdf.js (inspect_pdf) decides once, when it loads, whether it runs in Node.js or in a web page. It takes an
 * Electron process that is not the main one for a web page - and VS Code runs extensions in exactly such a
 * process (process.type "utility"), where pdf.js then fails with "document is not defined". The extension
 * only ever runs pdf.js in Node, so the bundled copy is told so. The chat panel uses its own, unchanged copy.
 */
const PDFJS_ELECTRON_CHECK = '!(process.versions.electron && process.type && process.type !== "browser")';
const pdfjsInNode = {
  name: 'pdfjs-in-node',
  setup(build) {
    build.onLoad({ filter: /pdfjs-dist[\\/]legacy[\\/]build[\\/]pdf(\.worker)?\.mjs$/ }, async (args) => {
      const source = await fs.promises.readFile(args.path, 'utf8');
      if (!source.includes(PDFJS_ELECTRON_CHECK)) {
        throw new Error(
          `${args.path}: pdf.js's Node.js check has changed, so the fix for running inside VS Code no longer ` +
            'applies. Update PDFJS_ELECTRON_CHECK in esbuild.js for this pdf.js version.'
        );
      }
      return { contents: source.split(PDFJS_ELECTRON_CHECK).join('true'), loader: 'js' };
    });
  },
};

// pdf.js is ESM and reads import.meta.url; in the CommonJS bundle that becomes this file's URL.
const importMetaUrl = {
  define: { 'import.meta.url': 'importMetaUrl' },
  banner: { js: 'var importMetaUrl = require("url").pathToFileURL(__filename).href;' },
  plugins: [pdfjsInNode],
};

const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'out/extension.js',
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: true,
  minify: false,
  logLevel: 'info',
  ...importMetaUrl,
};

// Unit tests cover the modules that don't depend on the vscode API; they're
// bundled to out-test/ and run with Node's built-in test runner (npm test).
const testOptions = {
  entryPoints: ['src/test/agent.test.ts', 'src/test/tools.test.ts', 'src/test/policy.test.ts', 'src/test/review.test.ts', 'src/test/loop.test.ts', 'src/test/compaction.test.ts', 'src/test/pdf.test.ts', 'src/test/vision.test.ts', 'src/test/browser.test.ts'],
  // The tools test runs real file I/O against a temp folder with a minimal
  // stand-in for the vscode API.
  alias: { vscode: './src/test/vscodeStub.ts' },
  bundle: true,
  outdir: 'out-test',
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  logLevel: 'warning',
  ...importMetaUrl,
};

/**
 * pdf.js files the extension ships in media/pdfjs/: the browser build that draws page pictures in the chat
 * panel, and the font and character-map data both sides use. node_modules is not packaged, so they are copied.
 */
function copyPdfjsAssets() {
  const src = path.join(__dirname, 'node_modules', 'pdfjs-dist');
  const dest = path.join(__dirname, 'media', 'pdfjs');
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) fs.copyFileSync(path.join(src, 'build', f), path.join(dest, f));
  for (const d of ['standard_fonts', 'cmaps']) fs.cpSync(path.join(src, d), path.join(dest, d), { recursive: true });
  fs.copyFileSync(path.join(src, 'LICENSE'), path.join(dest, 'LICENSE'));
}

async function run() {
  copyPdfjsAssets();
  if (testBuild) {
    await esbuild.build(testOptions);
  } else if (watch) {
    const ctx = await esbuild.context(options);
    await ctx.watch();
    console.log('esbuild watching...');
  } else {
    await esbuild.build(options);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
