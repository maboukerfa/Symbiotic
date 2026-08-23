"use client";

/**
 * The module graph a plugin is evaluated against.
 *
 * Plugins are compiled to CommonJS on the server, so loading one means calling
 * its factory with a `require`. There is no bundler in the browser: a plugin can
 * only import what this file deliberately hands it, which is also what keeps
 * plugin code small — React, BlockNote, Cordis, and the kernel are shared with
 * the host rather than re-downloaded per plugin.
 *
 * Adding a module here is how you widen the plugin API.
 */

import * as blocknoteCore from "@blocknote/core";
import * as blocknoteExtensions from "@blocknote/core/extensions";
import * as blocknoteMantine from "@blocknote/mantine";
import * as blocknoteMathBlock from "@blocknote/math-block";
import * as blocknoteReact from "@blocknote/react";
import * as cordis from "cordis";
import * as React from "react";
import * as jsxDevRuntime from "react/jsx-dev-runtime";
import * as jsxRuntime from "react/jsx-runtime";
import * as yjs from "yjs";

import * as kernelDocument from "./document";
import * as kernelReact from "./react";
import * as registry from "./registry";
import * as bm25 from "./search/bm25";

/**
 * Sucrase's interop helpers check `__esModule` before unwrapping `.default`.
 * Webpack namespace objects already carry it, but normalizing means a plugin's
 * `import X from "…"` and `import * as X from "…"` behave the same whatever the
 * bundler decided to emit.
 */
function normalize(namespace: object): object {
  if ("__esModule" in namespace) {
    return namespace;
  }
  return new Proxy(namespace, {
    get(target, prop, receiver) {
      if (prop === "__esModule") {
        return true;
      }
      if (prop === "default" && !(prop in target)) {
        return target;
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      return prop === "__esModule" || prop === "default" || Reflect.has(target, prop);
    },
  });
}

/**
 * Everything a plugin can reach through `import … from "@/kernel"`.
 *
 * Assembled by hand rather than taken from `./index`, which would be circular —
 * that module re-exports this one. The cost is that the two can drift, and a
 * plugin importing something `index.ts` exports but this does not gets
 * `undefined` at the import and a `reading 'call'` error at the first use,
 * which says nothing about the cause. Anything a plugin is meant to import
 * belongs in both.
 */
const kernel = { ...registry, ...kernelReact, ...kernelDocument, ...bm25 };

const MODULES: Record<string, object> = {
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "react/jsx-dev-runtime": jsxDevRuntime,
  "@blocknote/core": blocknoteCore,
  // Carries `insertOrUpdateBlockForSlashMenu`, which slash-menu items need to
  // place the caret correctly when inserting a block.
  "@blocknote/core/extensions": blocknoteExtensions,
  "@blocknote/react": blocknoteReact,
  "@blocknote/mantine": blocknoteMantine,
  // The math specs are in the core schema already, so a plugin never registers
  // them. What it comes here for is `latexToHTMLString`, to render a formula in
  // its own UI — an outline listing equations, a preview in a panel — against
  // the same KaTeX the editor draws with.
  "@blocknote/math-block": blocknoteMathBlock,
  cordis,
  // The document is a Yjs doc; a plugin that wants to observe it directly —
  // rather than through the editor — needs the same Yjs instance the kernel
  // uses, because two copies of Yjs cannot share a type.
  yjs,
  // Both spellings resolve, so a plugin can use the app's path alias or a
  // bare specifier without the loader caring which.
  "@/kernel": kernel,
  "@kernel": kernel,
};

export const AVAILABLE_MODULES = Object.keys(MODULES);

export function pluginRequire(specifier: string): object {
  const module = MODULES[specifier];
  if (!module) {
    throw new Error(
      `cannot import ${JSON.stringify(specifier)} from a plugin. ` +
        `Available modules: ${AVAILABLE_MODULES.join(", ")}`,
    );
  }
  return normalize(module);
}
