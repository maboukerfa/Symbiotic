import { defineConfig } from "vitest/config";

/**
 * Everything here runs in plain Node — there is no jsdom anywhere.
 *
 * That is a property of what is tested rather than a restriction on it. The
 * ranking, the document walk, the plugin directory, the persistence layer and
 * the kernel's containment guarantees are all reachable without a browser:
 * Cordis builds a context standalone, BlockNote assembles a schema headlessly,
 * and `y-prosemirror` turns a Yjs document into ProseMirror JSON with no DOM —
 * which is the same property the sync server already relies on. What genuinely
 * needs a browser (the editor component, the IndexedDB-backed sync client) is
 * left out rather than simulated.
 */
export default defineConfig({
  resolve: {
    // Reads `paths` out of tsconfig.json, so tests import what the app imports:
    // the `@/*` alias, and the `@blocknote/core` mappings that keep one copy.
    tsconfigPaths: true,
    // All three ship more than one copy in this tree, and all three break on
    // identity rather than on shape. Two Yjs instances fail every shared type's
    // constructor check; two `@blocknote/core` copies produce two distinct
    // `BlockNoteEditor` classes — the same duplication `tsconfig.json` maps
    // away for the type checker, and `next.config.ts` handles for the build.
    // `@blocknote/react` is here because the math block's source-preview
    // components read the editor out of its React context, which a second copy
    // would not share.
    dedupe: ["yjs", "@blocknote/core", "@blocknote/react"],
  },
  // tsconfig.json sets `jsx: "preserve"`, because Next.js compiles JSX itself.
  // Vite has no such downstream step — it would hand raw JSX to the parser and
  // fail on the first `.tsx` in the import graph, which the loader reaches
  // through the module map it hands to plugins. Overridden here rather than in
  // tsconfig.json, so the app's own build is untouched.
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // The schema now carries the math block, and `@blocknote/math-block` pulls
    // `katex/dist/katex.min.css` in from its own dist. Dependencies are
    // externalized by default, so Node would load that stylesheet natively and
    // throw on the extension; routed through Vite instead, `css: false` stubs
    // it out and the schema assembles headlessly as everything else here does.
    server: { deps: { inline: ["@blocknote/math-block"] } },
    // `better-sqlite3` is a native module; forks keep each file's handle in its
    // own process rather than sharing one across worker threads.
    pool: "forks",
    // The default, named because tests depend on it: `getDb()` caches its
    // connection on `globalThis`, so a shared registry would leak one file's
    // temporary database into the next.
    isolate: true,
  },
});
