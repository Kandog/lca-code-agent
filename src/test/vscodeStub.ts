/**
 * Minimal stand-in for the `vscode` module, used only by the tools
 * integration test (esbuild aliases `vscode` to this file for that build).
 * The workspace root comes from the LCA_TEST_ROOT environment variable, and
 * `getDiagnostics` returns whatever the test puts in `fakeDiagnostics`.
 */
type Listener = (e: { uris: { toString(): string }[] }) => void;
const listeners = new Set<Listener>();

export const fakeDiagnostics = new Map<string, any[]>();

export class Uri {
  constructor(public fsPath: string) {}
  static file(p: string): Uri {
    return new Uri(p);
  }
  toString(): string {
    return 'file:///' + this.fsPath.replace(/\\/g, '/');
  }
}

export enum DiagnosticSeverity {
  Error = 0,
  Warning = 1,
}

export const workspace = {
  get workspaceFolders() {
    return [{ uri: { fsPath: process.env.LCA_TEST_ROOT || '' } }];
  },
  getConfiguration: () => ({ get: () => undefined }),
  openTextDocument: async (uri: Uri) => {
    setTimeout(() => listeners.forEach((l) => l({ uris: [uri] })), 0);
    return {};
  },
};

export const languages = {
  getDiagnostics: (uri: Uri) => fakeDiagnostics.get(uri.fsPath.toLowerCase()) || [],
  onDidChangeDiagnostics: (l: Listener) => {
    listeners.add(l);
    return { dispose: () => listeners.delete(l) };
  },
};

export const window = {
  createOutputChannel: () => ({ appendLine: () => undefined, show: () => undefined }),
};
