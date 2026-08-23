import type { NextConfig } from "next";

const config: NextConfig = {
  // Several lockfiles exist above this directory; pin the root so Next.js does
  // not infer one of them and trace files from outside the project.
  outputFileTracingRoot: import.meta.dirname,
  // Native / node-only modules must not be traced into the client bundle.
  // `chokidar` is used by the plugin file watcher, `sucrase` by the
  // server-side transpiler that turns plugin .tsx files into loadable JS.
  // `yjs` must resolve to one instance per process. The sync server imports it
  // directly while Next would otherwise bundle a second copy into the server
  // build of the editor's client component, and two Yjs instances break the
  // constructor checks every shared type relies on.
  serverExternalPackages: ["better-sqlite3", "chokidar", "sucrase", "yjs"],
  // The dev overlay badge sits on top of the status bar, which is a plugin
  // surface here — plugins render into `statusbar.left`.
  devIndicators: false,
};

export default config;
