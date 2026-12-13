# Building the LCA Code Agent `.vsix`

Steps to produce an installable `lca-code-agent-<version>.vsix` from this folder, and to
publish it as a GitHub Release.

## Prerequisites

- **Node.js 20+** (tested with Node 24) and **npm**. Check with `node -v` and `npm -v`.
  The bundle targets Node 20, the runtime VS Code 1.90+ uses for extensions.
- Internet access to the npm registry when you run `npm install`.
- To publish a release: the GitHub CLI (`gh`), signed in with `gh auth login`.

All other tools (TypeScript, esbuild, `vsce`) are dev dependencies and are installed
by `npm install`. Nothing needs to be installed globally.

## What is (and isn't) in git

`node_modules/`, `out-test/`, `media/pdfjs/` and `*.vsix` are listed in `.gitignore`.
They are rebuilt from the source:

| Folder | Made by |
|---|---|
| `node_modules/` | `npm install` |
| `media/pdfjs/` | `npm run build`, which copies pdf.js's browser build, fonts and character maps out of `node_modules/pdfjs-dist` |
| `out-test/` | `npm test` |
| `*.vsix` | `npx vsce package`. Published files are attached to GitHub Releases, not committed |

`out/extension.js` is still committed.

## 1. Open a terminal in the extension folder

```bash
cd C:/Scott/Project/LCA/lca-code-agent
```

(The old `lca-code-agent-source` folder was merged into this one on 2026-12-13 and moved
to `C:/Scott/Project/LCA/archive/`. Don't build from there.)

## 2. Install dependencies

Needed after a fresh clone, and again whenever `package.json` dependencies change:

```bash
npm install
```

This also installs `pdfjs-dist` (PDF inspection and rendering) and its optional native
`@napi-rs/canvas` package for your platform.

npm may show an `install-scripts` warning for `keytar` (a dependency of `vsce`). You can
ignore it: the build works without that script.

## 3. Set the version number

Each new `.vsix` should have a higher version than the last one, or VS Code may keep
using the old installed copy. Check the latest release first (`gh release list`), then
run this, which updates both `package.json` and `package-lock.json`:

```bash
npm version 0.13.1 --no-git-tag-version
```

Replace `0.13.1` with the version you want.

## 4. Build

Typechecks the TypeScript, bundles everything into `out/extension.js`, and refreshes
`media/pdfjs/`:

```bash
npm run build
```

If the typecheck fails, fix the errors it reports before you package.

## 5. Run the tests

```bash
npm test
```

All tests should pass before you package; one test that needs symlink rights is skipped
on Windows without Developer Mode. The tests cover edit matching, read/edit tracking,
search, commands, review, compaction, conversation handling, PDF inspection and vision.

## 6. Package the `.vsix`

```bash
npx vsce package
```

This writes `lca-code-agent-<version>.vsix` (about 3 MB) into this folder. These warnings
are expected:

- `extension.js is large`: it bundles the MCP SDK and pdf.js.
- `A 'repository' field is missing` and `LICENSE ... not found`: harmless for a local
  install.

## 7. Install it in VS Code

In VS Code, open the Extensions view, click the **`...`** menu, choose
**Install from VSIX...**, and select the new file. Or install it from a terminal:

```bash
code --install-extension lca-code-agent-0.13.1.vsix
```

Then run **Developer: Reload Window** so the new version is loaded.
VS Code 1.90 or later is required.

## 8. Commit, push and publish a release

```bash
git add -A
git commit -m "Release v0.13.1: <summary>"
git push origin main
gh release create v0.13.1 lca-code-agent-0.13.1.vsix --target main --title "v0.13.1" --notes "<what changed>"
```

`gh release create` makes the `v<version>` tag on the pushed commit and attaches the
`.vsix`, so others can download it from the repository's Releases page.

## Quick reference

```bash
npm install
npm version <x.y.z> --no-git-tag-version
npm run build
npm test
npx vsce package
git add -A && git commit -m "Release v<x.y.z>" && git push origin main
gh release create v<x.y.z> lca-code-agent-<x.y.z>.vsix --target main --title "v<x.y.z>" --notes "..."
```

## Troubleshooting

| Problem | Fix |
|---|---|
| `This is not the tsc command you are looking for`, or `Cannot find module 'pdfjs-dist'` | `npm install` hasn't been run yet (normal after a fresh clone). |
| `ENOENT ... node_modules/pdfjs-dist/...` during the build | Same as above: run `npm install`. The build copies `media/pdfjs/` from there. |
| Build fails with `pdf.js's Node.js check has changed` | `pdfjs-dist` was upgraded. Keep the version pinned in `package.json` (`4.10.38`), or update `PDFJS_ELECTRON_CHECK` in `esbuild.js` to match the new pdf.js source. |
| `esbuild` fails with a missing-binary error | Delete `node_modules`, run `npm install`, and if needed run `npm install-scripts approve esbuild`. |
| PDF pages don't show in the chat panel of the installed extension | `media/pdfjs/` was missing when you packaged. Run `npm run build` before `npx vsce package`. |
| VS Code still behaves like the old version | Make sure the version number went up, then reload the window. |
| `gh release create` says the tag already exists | That version was already released. Raise the version and package again. |
