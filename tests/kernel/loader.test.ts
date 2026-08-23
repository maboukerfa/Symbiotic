import { Context, Service } from "cordis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PluginLoader } from "@/kernel/loader";
import { compile } from "@/lib/plugin-files";
import type { PluginRecord, PluginStatus } from "@/kernel/types";

/**
 * The hot-reload seam, and the rollback that makes it safe to edit a plugin
 * while the app is running.
 *
 * The loader talks to the server over `fetch` and follows changes over an
 * `EventSource`. `fetch` is stubbed here; `EventSource` needs no stubbing at
 * all, because `watch()` checks for it and does nothing when it is undefined —
 * which it is in Node. So the mounting logic is exercised exactly as written,
 * with the file watching simply switched off.
 *
 * Plugin sources are compiled with the real `compile()` the server uses, so
 * what is evaluated here is what the browser would evaluate.
 */

/** Somewhere for a mounted plugin to leave a mark that outlives its fiber. */
class Marks extends Service {
  readonly seen = new Set<string>();

  constructor(ctx: Context) {
    super(ctx, "marks");
  }

  add(name: string): () => void {
    this.seen.add(name);
    return () => this.seen.delete(name);
  }
}

declare module "cordis" {
  interface Context {
    /** Test-only, so a plugin mounted here can be observed from outside it. */
    marks: Marks;
  }
}

let ctx: Context;
let loader: PluginLoader;
let marks: Marks;
/** What `GET /api/plugins` currently answers with, keyed by id. */
let served: Map<string, PluginRecord>;

/** Builds a record the way `listPlugins()` would, compiling for real. */
function record(id: string, source: string, overrides: Partial<PluginRecord> = {}): PluginRecord {
  const file = `${id}.tsx`;
  return {
    id,
    file,
    source,
    ...compile(source, file),
    disabled: false,
    config: {},
    mtime: Date.now(),
    ...overrides,
  };
}

function serve(...records: PluginRecord[]): void {
  for (const entry of records) {
    served.set(entry.id, entry);
  }
}

const statusOf = (id: string): PluginStatus | undefined =>
  loader.list().find((status) => status.record.id === id);

/** A plugin that registers a mark named after itself while it is mounted. */
const marking = (name: string) => `
  export const name = ${JSON.stringify(name)};
  export const inject = ["marks"];
  export function apply(ctx) {
    ctx.effect(() => ctx.marks.add(${JSON.stringify(name)}));
  }
`;

beforeEach(async () => {
  served = new Map();

  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      Promise.resolve({
        ok: status < 400,
        status,
        json: () => Promise.resolve(body),
      } as Response);

    if (url === "/api/plugins" && init?.method !== "POST") {
      return json([...served.values()]);
    }

    const single = /^\/api\/plugins\/([^/]+)$/.exec(url);
    if (single) {
      const found = served.get(single[1]);
      return found ? json(found) : json({ error: "not found" }, 404);
    }

    return json({ error: `unexpected request: ${url}` }, 500);
  });

  ctx = new Context();
  await ctx.plugin(Marks);
  marks = ctx.marks as Marks;
  await ctx.plugin(PluginLoader);
  loader = ctx.plugins as PluginLoader;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("mounting", () => {
  it("mounts every plugin the server lists", async () => {
    serve(record("alpha", marking("alpha")), record("beta", marking("beta")));
    await loader.reloadAll();

    expect([...marks.seen].sort()).toEqual(["alpha", "beta"]);
    expect(statusOf("alpha")?.state).toBe("active");
  });

  it("lists statuses sorted by id", async () => {
    serve(record("zulu", marking("zulu")), record("alpha", marking("alpha")));
    await loader.reloadAll();

    expect(loader.list().map((status) => status.record.id)).toEqual(["alpha", "zulu"]);
  });

  it("passes the record's config to the plugin", async () => {
    const source = `
      export const inject = ["marks"];
      export function apply(ctx, config) {
        ctx.effect(() => ctx.marks.add("size:" + config.size));
      }
    `;
    serve(record("demo", source, { config: { size: 12 } }));
    await loader.reloadAll();

    expect(marks.seen.has("size:12")).toBe(true);
  });

  it("reports a plugin waiting on a service as pending, not failed", async () => {
    // `pending` means it mounted and is waiting for something it injected;
    // Cordis activates it by itself the moment that service appears.
    const source = `
      export const inject = ["nothingProvidesThis"];
      export function apply() {}
    `;
    serve(record("waiting", source));
    await loader.reloadAll();

    expect(statusOf("waiting")?.state).toBe("pending");
    expect(statusOf("waiting")?.error).toBeNull();
  });

  it("mirrors Cordis's active fiber state", async () => {
    // The loader hand-copies `FiberState.ACTIVE` because `isolatedModules`
    // cannot import a `const enum`, so nothing links the two at compile time.
    // If Cordis renumbers, every healthy plugin silently reports "pending".
    serve(record("alpha", marking("alpha")));
    await loader.reloadAll();

    expect(statusOf("alpha")?.state).toBe("active");
  });

  it("unmounts a plugin whose file disappeared", async () => {
    serve(record("alpha", marking("alpha")));
    await loader.reloadAll();

    served.delete("alpha");
    await loader.reloadAll();

    expect(marks.seen.has("alpha")).toBe(false);
    expect(statusOf("alpha")).toBeUndefined();
  });
});

describe("plugin shapes", () => {
  it("accepts a default export", async () => {
    const source = `
      export default {
        inject: ["marks"],
        apply(ctx) { ctx.effect(() => ctx.marks.add("via-default")); },
      };
    `;
    serve(record("demo", source));
    await loader.reloadAll();

    expect(marks.seen.has("via-default")).toBe(true);
  });

  it("explains itself when a module exports neither apply nor a default", async () => {
    serve(record("demo", `export const name = "demo";`));
    await loader.reloadAll();

    expect(statusOf("demo")?.state).toBe("failed");
    expect(statusOf("demo")?.error).toMatch(/exports neither apply\(\) nor a default export/);
  });

  it("falls back to the id when the module declares no name", async () => {
    serve(record("demo", `export function apply() {}`));
    await loader.reloadAll();

    expect(statusOf("demo")?.state).toBe("active");
  });
});

describe("failure handling", () => {
  it("keeps the running version when new source does not compile", async () => {
    serve(record("demo", marking("v1")));
    await loader.reloadAll();

    serve(record("demo", "export function apply( {{{ broken", { mtime: Date.now() + 1 }));
    await loader.reloadAll();

    expect(marks.seen.has("v1")).toBe(true);
    expect(statusOf("demo")?.state).toBe("failed");
    expect(statusOf("demo")?.staleCode).toBe(true);
  });

  it("rolls back to the last working version when a new one throws on mount", async () => {
    // A typo mid-edit must never leave a half-dead app.
    serve(record("demo", marking("v1")));
    await loader.reloadAll();
    expect(marks.seen.has("v1")).toBe(true);

    const throwing = `
      export const inject = ["marks"];
      export function apply() { throw new Error("boom"); }
    `;
    serve(record("demo", throwing, { mtime: Date.now() + 1 }));
    await loader.reloadAll();

    expect(statusOf("demo")?.state).toBe("failed");
    expect(statusOf("demo")?.error).toMatch(/boom/);
    // Reported as stale rather than simply broken, because v1 is running again.
    expect(statusOf("demo")?.staleCode).toBe(true);
    expect(marks.seen.has("v1")).toBe(true);
  });

  it("recovers when the source is fixed", async () => {
    serve(record("demo", marking("v1")));
    await loader.reloadAll();

    serve(record("demo", "export function apply( {{{ broken", { mtime: Date.now() + 1 }));
    await loader.reloadAll();

    serve(record("demo", marking("v2"), { mtime: Date.now() + 2 }));
    await loader.reloadAll();

    expect(statusOf("demo")?.state).toBe("active");
    expect(statusOf("demo")?.staleCode).toBe(false);
    expect(marks.seen.has("v2")).toBe(true);
    expect(marks.seen.has("v1")).toBe(false);
  });

  it("reports not stale when the very first version fails", async () => {
    serve(record("demo", "export function apply( {{{ broken"));
    await loader.reloadAll();

    expect(statusOf("demo")?.state).toBe("failed");
    expect(statusOf("demo")?.staleCode).toBe(false);
  });

  it("retries a failed plugin on the next rescan", async () => {
    serve(record("demo", "export function apply( {{{ broken"));
    await loader.reloadAll();

    // Same mtime and config: a healthy plugin would be skipped as current, but
    // a failure never is.
    await loader.reloadAll();

    expect(statusOf("demo")?.state).toBe("failed");
  });

  it("does not let one broken plugin stop the others mounting", async () => {
    serve(record("broken", "export function apply( {{{"), record("fine", marking("fine")));
    await loader.reloadAll();

    expect(marks.seen.has("fine")).toBe(true);
    expect(statusOf("broken")?.state).toBe("failed");
  });
});

describe("disabling", () => {
  it("unmounts a disabled plugin", async () => {
    serve(record("demo", marking("v1")));
    await loader.reloadAll();

    serve(record("demo", marking("v1"), { disabled: true }));
    await loader.reloadAll();

    expect(marks.seen.has("v1")).toBe(false);
    expect(statusOf("demo")?.state).toBe("disabled");
  });

  it("mounts it again when it is re-enabled", async () => {
    serve(record("demo", marking("v1"), { disabled: true }));
    await loader.reloadAll();
    expect(marks.seen.has("v1")).toBe(false);

    serve(record("demo", marking("v1"), { disabled: false }));
    await loader.reloadAll();

    expect(marks.seen.has("v1")).toBe(true);
    expect(statusOf("demo")?.state).toBe("active");
  });

  it("never mounts a disabled plugin in the first place", async () => {
    serve(record("demo", marking("v1"), { disabled: true }));
    await loader.reloadAll();

    expect(marks.seen.size).toBe(0);
    expect(statusOf("demo")?.state).toBe("disabled");
  });
});

describe("rescan skipping", () => {
  it("leaves an unchanged plugin mounted rather than remounting it", async () => {
    // A rescan runs whenever the entry list changes, so toggling one plugin
    // would otherwise tear out and rebuild every other one — and a plugin
    // contributing ctx.ui.wrap() would take the live editor down with it.
    let mounts = 0;
    const counting = `
      export const inject = ["marks"];
      export function apply(ctx) { ctx.marks.add("mounted:" + Date.now()); }
    `;
    const entry = record("demo", counting);

    serve(entry);
    await loader.reloadAll();
    mounts = marks.seen.size;

    // Same record: same mtime, same config.
    await loader.reloadAll();

    expect(marks.seen.size).toBe(mounts);
  });

  it("remounts when the file changed", async () => {
    serve(record("demo", marking("v1")));
    await loader.reloadAll();

    serve(record("demo", marking("v2"), { mtime: Date.now() + 1 }));
    await loader.reloadAll();

    expect(marks.seen.has("v2")).toBe(true);
    expect(marks.seen.has("v1")).toBe(false);
  });

  it("remounts when only the config changed", async () => {
    const source = `
      export const inject = ["marks"];
      export function apply(ctx, config) {
        ctx.effect(() => ctx.marks.add("size:" + config.size));
      }
    `;
    const mtime = Date.now();

    serve(record("demo", source, { config: { size: 12 }, mtime }));
    await loader.reloadAll();

    serve(record("demo", source, { config: { size: 14 }, mtime }));
    await loader.reloadAll();

    expect(marks.seen.has("size:14")).toBe(true);
    expect(marks.seen.has("size:12")).toBe(false);
  });

  it("does not remount every other plugin when one is toggled", async () => {
    // Counts mounts rather than checking presence: a plugin torn down and
    // rebuilt ends up looking identical, and the tear-down is the damage.
    const counter = `
      export const inject = ["marks"];
      let mounts = 0;
      export function apply(ctx) {
        ctx.marks.add("mount-" + ++mounts);
      }
    `;
    const mtime = Date.now();
    serve(record("keep", counter, { mtime }), record("toggle", marking("toggle"), { mtime }));
    await loader.reloadAll();
    expect(marks.seen.has("mount-1")).toBe(true);

    serve(record("toggle", marking("toggle"), { mtime, disabled: true }));
    await loader.reloadAll();

    expect(marks.seen.has("toggle")).toBe(false);
    // `keep` was never re-evaluated, so it never reached a second mount.
    expect(marks.seen.has("mount-2")).toBe(false);
  });
});

describe("settings", () => {
  it("reads a settings export without mounting the plugin", async () => {
    const source = `
      export const settings = { size: { label: "Size", type: "number" } };
      export function apply(ctx) { ctx.marks.add("should-not-run"); }
    `;
    serve(record("demo", source, { disabled: true }));
    await loader.reloadAll();

    // Disabled, so `apply` never ran — but the panel still has its form.
    expect(marks.seen.size).toBe(0);
    expect(statusOf("demo")?.settings).toEqual({ size: { label: "Size", type: "number" } });
  });

  it("accepts a select field with options", async () => {
    const source = `
      export const settings = {
        position: { label: "Position", type: "select", options: [{ value: "left" }] },
      };
      export function apply() {}
    `;
    serve(record("demo", source));
    await loader.reloadAll();

    expect(statusOf("demo")?.settings).not.toBeNull();
  });

  it("degrades a malformed settings export to none", async () => {
    // Plugin source is edited live, so a half-typed field must not throw
    // inside the panel's render.
    for (const settings of [
      `"a string"`,
      `[1, 2]`,
      `{ size: { label: 42, type: "number" } }`,
      `{ size: { label: "Size", type: "colour" } }`,
      `{ size: { label: "Size", type: "select" } }`,
    ]) {
      served.clear();
      serve(record("demo", `export const settings = ${settings};\nexport function apply() {}`));
      await loader.reloadAll();

      expect(statusOf("demo")?.settings, settings).toBeNull();
    }
  });

  it("has no settings for a plugin that does not compile", async () => {
    serve(record("demo", "export function apply( {{{"));
    await loader.reloadAll();

    expect(statusOf("demo")?.settings).toBeNull();
  });

  it("swallows a module that throws at evaluation while reading settings", async () => {
    serve(record("demo", `throw new Error("at import time");`));
    await loader.reloadAll();

    expect(statusOf("demo")?.state).toBe("failed");
    expect(statusOf("demo")?.settings).toBeNull();
  });
});

describe("stop", () => {
  it("unmounts everything and clears the list", async () => {
    serve(record("alpha", marking("alpha")), record("beta", marking("beta")));
    await loader.reloadAll();

    await loader.stop();

    expect(marks.seen.size).toBe(0);
    expect(loader.list()).toEqual([]);
  });
});
