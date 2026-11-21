# Building the LCA Code Agent `.vsix`

Steps to produce an installable `lca-code-agent-<version>.vsix` from this folder.

## Prerequisites

- **Node.js 18+** (tested with Node 24) and **npm** — check with `node -v` and `npm -v`.
- Internet access to the npm registry the first time you run `npm install`.

All other tools (TypeScript, esbuild, `vsce`) are dev dependencies and are installed
by `npm install`. Nothing needs to be installed globally.

## 1. Open a terminal in the extension folder

```bash
cd C:/Scott/Project/LCA/lca-code-agent-source/vscode-openai-agent
```

## 2. Set the version number

Each new `.vsix` should have a higher version than the last one, or VS Code may keep
using the old installed copy. This updates both `package.json` and `package-lock.json`:

```bash
npm version 0.8.2 --no-git-tag-version
```

Replace `0.8.2` with the version you want. You can also edit `"version"` in
`package.json` by hand.

## 3. Install dependencies

Needed the first time, and again whenever `package.json` dependencies change:

```bash
npm install
```

npm may show `install-scripts` warnings for `esbuild` and `keytar`. These can be
ignored: the build works without those scripts.

## 4. Build

Typechecks the TypeScript, then bundles everything into `out/extension.js`:

```bash
npm run build
```

If the typecheck fails, fix the errors it reports before you package.

## 4b. Run the tests

```bash
npm test
```

All tests should pass before you package. They cover the edit matching, read/edit
tracking, search, commands, and conversation handling.

## 5. Package the `.vsix`

```bash
npx vsce package
```

This writes `lca-code-agent-<version>.vsix` into this folder. A warning that
`extension.js is large` is expected, because it bundles the MCP SDK.

## 6. Install it in VS Code

In VS Code, open the Extensions view, click the **`...`** menu, choose
**Install from VSIX...**, and select the new file. Or install it from a terminal:

```bash
code --install-extension lca-code-agent-0.8.2.vsix
```

Then run **Developer: Reload Window** so the new version is loaded.

## Quick reference

```bash
npm version <x.y.z> --no-git-tag-version
npm install
npm run build
npm test
npx vsce package
```

## Troubleshooting

| Problem | Fix |
|---|---|
| `This is not the tsc command you are looking for` | `npm install` hasn't been run yet. |
| `esbuild` fails with a missing-binary error | Delete `node_modules`, run `npm install`, and if needed run `npm install-scripts approve esbuild`. |
| VS Code still behaves like the old version | Make sure the version number went up, then reload the window. |
