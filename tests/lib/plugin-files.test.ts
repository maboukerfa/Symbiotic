import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  compile,
  createPlugin,
  deletePlugin,
  getPlugin,
  listPlugins,
  pluginDir,
  renamePlugin,
  setPluginState,
  writePluginSource,
} from "@/lib/plugin-files";

/**
 * The plugin directory against a real temporary one.
 *
 * `pluginDir()` re-reads `PLUGIN_DIR` on every call, so pointing the env var at
 * a temp directory is the whole of the setup — no module mocking, and the code
 * under test does exactly what it does in production, including touching disk.
 */

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "symbiotic-plugins-"));
  process.env.PLUGIN_DIR = dir;
});

afterEach(() => {
  delete process.env.PLUGIN_DIR;
  rmSync(dir, { recursive: true, force: true });
});

/** Writes a plugin file directly, bypassing the API under test. */
function put(file: string, source: string): void {
  writeFileSync(join(dir, file), source);
}

function putConfig(config: unknown): void {
  writeFileSync(join(dir, "harness.json"), JSON.stringify(config, null, 2));
}

function readConfig(): { entries?: Record<string, unknown> } {
  return JSON.parse(readFileSync(join(dir, "harness.json"), "utf8"));
}

const SOURCE = `export const name = "demo";\nexport function apply() {}\n`;

describe("pluginDir", () => {
  it("resolves PLUGIN_DIR and creates it if it is not there", () => {
    const nested = join(dir, "does", "not", "exist");
    process.env.PLUGIN_DIR = nested;

    expect(pluginDir()).toBe(nested);
    expect(readdirSync(nested)).toEqual([]);
  });
});

describe("listPlugins", () => {
  it("takes the id from the file name", () => {
    put("word-count.tsx", SOURCE);

    const [plugin] = listPlugins();
    expect(plugin.id).toBe("word-count");
    expect(plugin.file).toBe("word-count.tsx");
  });

  it("lists every source extension, sorted", () => {
    put("c.tsx", SOURCE);
    put("a.ts", SOURCE);
    put("b.jsx", SOURCE);
    put("d.js", SOURCE);

    expect(listPlugins().map((plugin) => plugin.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("ignores files that are not plugin source", () => {
    put("real.tsx", SOURCE);
    put("notes.md", "# not a plugin");
    putConfig({});

    expect(listPlugins().map((plugin) => plugin.id)).toEqual(["real"]);
  });

  it("ignores dotfiles, which are an author's scratch copies", () => {
    put("real.tsx", SOURCE);
    put(".backup.tsx", SOURCE);

    expect(listPlugins().map((plugin) => plugin.id)).toEqual(["real"]);
  });

  it("reports a compile failure as data rather than throwing", () => {
    // One broken file must not take down the scan — the panel needs to show
    // the error next to the plugin that caused it.
    put("good.tsx", SOURCE);
    put("broken.tsx", "export function apply( {{{ syntax error");

    const plugins = listPlugins();
    const broken = plugins.find((plugin) => plugin.id === "broken")!;
    const good = plugins.find((plugin) => plugin.id === "good")!;

    expect(broken.code).toBeNull();
    expect(broken.error).toBeTruthy();
    expect(good.code).toBeTruthy();
    expect(good.error).toBeNull();
  });

  it("carries the entry list's disabled flag and config onto each plugin", () => {
    put("demo.tsx", SOURCE);
    putConfig({ entries: { demo: { disabled: true, config: { size: 12 } } } });

    const [plugin] = listPlugins();
    expect(plugin.disabled).toBe(true);
    expect(plugin.config).toEqual({ size: 12 });
  });

  it("falls back to enabled with no config when the entry list is malformed", () => {
    put("demo.tsx", SOURCE);
    writeFileSync(join(dir, "harness.json"), "{ not json");

    const [plugin] = listPlugins();
    expect(plugin.disabled).toBe(false);
    expect(plugin.config).toEqual({});
  });
});

describe("getPlugin", () => {
  it("finds a plugin by id whatever its extension", () => {
    put("demo.ts", SOURCE);
    expect(getPlugin("demo")?.file).toBe("demo.ts");
  });

  it("returns null for an id with no file", () => {
    expect(getPlugin("missing")).toBeNull();
  });

  it("rejects an id that would escape the plugin directory", () => {
    // Ids arrive from HTTP request paths, so this is the trust boundary.
    for (const id of ["../evil", "../../etc/passwd", "a/b", "a\\b", "/absolute", ".", ".."]) {
      expect(() => getPlugin(id), id).toThrow(/invalid plugin id|escapes the plugin directory/);
    }
  });

  it("rejects an empty id and one starting with a dot or dash", () => {
    for (const id of ["", ".hidden", "-dash"]) {
      expect(() => getPlugin(id), id).toThrow(/invalid plugin id/);
    }
  });

  it("accepts letters, digits, dots, dashes and underscores", () => {
    put("a.b-c_d1.tsx", SOURCE);
    expect(getPlugin("a.b-c_d1")?.id).toBe("a.b-c_d1");
  });
});

describe("createPlugin", () => {
  it("writes a .tsx file and returns the entry", () => {
    const plugin = createPlugin("fresh", SOURCE);

    expect(plugin.file).toBe("fresh.tsx");
    expect(readFileSync(join(dir, "fresh.tsx"), "utf8")).toBe(SOURCE);
    expect(plugin.code).toBeTruthy();
  });

  it("refuses to clobber an existing id, whatever its extension", () => {
    put("taken.ts", SOURCE);
    expect(() => createPlugin("taken", SOURCE)).toThrow(/already exists/);
  });

  it("rejects an id that escapes the directory", () => {
    expect(() => createPlugin("../evil", SOURCE)).toThrow(
      /invalid plugin id|escapes the plugin directory/,
    );
  });
});

describe("writePluginSource", () => {
  it("overwrites in place, keeping the original extension", () => {
    put("demo.ts", SOURCE);
    const plugin = writePluginSource("demo", "export function apply() { /* v2 */ }\n");

    expect(plugin.file).toBe("demo.ts");
    expect(readdirSync(dir)).toEqual(["demo.ts"]);
    expect(plugin.source).toContain("v2");
  });

  it("throws for a plugin that is not there", () => {
    expect(() => writePluginSource("missing", SOURCE)).toThrow(/no such plugin/);
  });
});

describe("renamePlugin", () => {
  it("moves the file, keeping the extension", () => {
    put("old.ts", SOURCE);
    const plugin = renamePlugin("old", "new");

    expect(plugin.id).toBe("new");
    expect(plugin.file).toBe("new.ts");
    expect(readdirSync(dir)).toEqual(["new.ts"]);
  });

  it("rewrites `export const name` when it still matches the old id", () => {
    put("old.tsx", `export const name = "old";\nexport function apply() {}\n`);
    renamePlugin("old", "new");

    expect(readFileSync(join(dir, "new.tsx"), "utf8")).toContain(`export const name = "new"`);
  });

  it("rewrites a single-quoted declaration too", () => {
    put("old.tsx", `export const name = 'old';\n`);
    renamePlugin("old", "new");

    expect(readFileSync(join(dir, "new.tsx"), "utf8")).toContain(`export const name = 'new'`);
  });

  it("leaves a deliberately different declared name alone", () => {
    // A plugin that declares a name other than its id has said something on
    // purpose; silently rewriting it would be the rename overreaching.
    put("old.tsx", `export const name = "Something Else";\n`);
    renamePlugin("old", "new");

    expect(readFileSync(join(dir, "new.tsx"), "utf8")).toContain(`"Something Else"`);
  });

  it("does not rewrite a name that merely contains the old id", () => {
    put("old.tsx", `export const name = "older";\n`);
    renamePlugin("old", "new");

    expect(readFileSync(join(dir, "new.tsx"), "utf8")).toContain(`"older"`);
  });

  it("treats the old id as literal text, not as a pattern", () => {
    put("a.b.tsx", `export const name = "a.b";\n`);
    renamePlugin("a.b", "c");

    expect(readFileSync(join(dir, "c.tsx"), "utf8")).toContain(`export const name = "c"`);
  });

  it("carries the entry across, so a rename neither re-enables nor loses config", () => {
    put("old.tsx", SOURCE);
    putConfig({ entries: { old: { disabled: true, config: { size: 12 } } } });

    const plugin = renamePlugin("old", "new");

    expect(plugin.disabled).toBe(true);
    expect(plugin.config).toEqual({ size: 12 });
    expect(readConfig().entries).toEqual({ new: { disabled: true, config: { size: 12 } } });
  });

  it("leaves other plugins' entries untouched", () => {
    put("old.tsx", SOURCE);
    put("other.tsx", SOURCE);
    putConfig({ entries: { old: { disabled: true }, other: { disabled: true } } });

    renamePlugin("old", "new");

    expect(readConfig().entries).toEqual({ new: { disabled: true }, other: { disabled: true } });
  });

  it("does not write an entry list for a plugin that had no entry", () => {
    put("old.tsx", SOURCE);
    renamePlugin("old", "new");

    expect(readdirSync(dir)).toEqual(["new.tsx"]);
  });

  it("is a no-op when the id is unchanged", () => {
    put("same.tsx", SOURCE);
    expect(renamePlugin("same", "same").id).toBe("same");
    expect(readdirSync(dir)).toEqual(["same.tsx"]);
  });

  it("refuses a target that already exists", () => {
    put("old.tsx", SOURCE);
    put("taken.tsx", SOURCE);

    expect(() => renamePlugin("old", "taken")).toThrow(/already exists/);
    // And leaves both files where they were.
    expect(readdirSync(dir).sort()).toEqual(["old.tsx", "taken.tsx"]);
  });

  it("refuses an invalid target id", () => {
    put("old.tsx", SOURCE);

    expect(() => renamePlugin("old", "../evil")).toThrow(/invalid plugin id/);
    expect(readdirSync(dir)).toEqual(["old.tsx"]);
  });

  it("throws for a plugin that is not there", () => {
    expect(() => renamePlugin("missing", "new")).toThrow(/no such plugin/);
  });
});

describe("deletePlugin", () => {
  it("removes the file and its entry", () => {
    put("demo.tsx", SOURCE);
    putConfig({ entries: { demo: { disabled: true }, other: { disabled: false } } });

    expect(deletePlugin("demo")).toBe(true);
    expect(readdirSync(dir)).toEqual(["harness.json"]);
    expect(readConfig().entries).toEqual({ other: { disabled: false } });
  });

  it("returns false for a plugin that is not there", () => {
    expect(deletePlugin("missing")).toBe(false);
  });
});

describe("setPluginState", () => {
  it("writes disabled without touching the source", () => {
    put("demo.tsx", SOURCE);
    const plugin = setPluginState("demo", { disabled: true });

    expect(plugin?.disabled).toBe(true);
    expect(readFileSync(join(dir, "demo.tsx"), "utf8")).toBe(SOURCE);
  });

  it("writes config without clearing disabled", () => {
    put("demo.tsx", SOURCE);
    setPluginState("demo", { disabled: true });
    const plugin = setPluginState("demo", { config: { size: 12 } });

    expect(plugin?.disabled).toBe(true);
    expect(plugin?.config).toEqual({ size: 12 });
  });

  it("replaces config wholesale rather than merging", () => {
    put("demo.tsx", SOURCE);
    setPluginState("demo", { config: { a: 1, b: 2 } });
    const plugin = setPluginState("demo", { config: { a: 9 } });

    expect(plugin?.config).toEqual({ a: 9 });
  });

  it("returns null for a plugin that is not there", () => {
    expect(setPluginState("missing", { disabled: true })).toBeNull();
  });
});

describe("compile", () => {
  it("lowers TypeScript and JSX to something the browser can evaluate", () => {
    const { code, error } = compile(
      `const x: number = 1;\nexport const el = <div className="a">{x}</div>;\n`,
      "demo.tsx",
    );

    expect(error).toBeNull();
    // ESM is lowered to CommonJS, which is what the client's `require` shim needs.
    expect(code).toContain("exports");
    expect(code).not.toContain(": number");
  });

  it("returns the message rather than throwing when source does not compile", () => {
    const { code, error } = compile("export function apply( {{{", "demo.tsx");

    expect(code).toBeNull();
    expect(typeof error).toBe("string");
  });
});
