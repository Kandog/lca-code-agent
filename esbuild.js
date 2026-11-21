const esbuild = require('esbuild');

const watch = process.argv.includes('--watch');
const testBuild = process.argv.includes('--test');

const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'out/extension.js',
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: true,
  minify: false,
  logLevel: 'info',
};

// Unit tests cover the modules that don't depend on the vscode API; they're
// bundled to out-test/ and run with Node's built-in test runner (npm test).
const testOptions = {
  entryPoints: ['src/test/agent.test.ts', 'src/test/tools.test.ts', 'src/test/policy.test.ts', 'src/test/review.test.ts', 'src/test/loop.test.ts', 'src/test/compaction.test.ts'],
  // The tools test runs real file I/O against a temp folder with a minimal
  // stand-in for the vscode API.
  alias: { vscode: './src/test/vscodeStub.ts' },
  bundle: true,
  outdir: 'out-test',
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  logLevel: 'warning',
};

async function run() {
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
