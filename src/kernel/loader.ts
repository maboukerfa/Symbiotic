"use client";

import { Context, Service, type Fiber } from "cordis";

import { Cell } from "./registry";
import { pluginRequire } from "./runtime";
import type { PluginRecord, PluginStatus, SettingField, SettingsSchema } from "./types";

/** Mirrors Cordis's `const enum FiberState`, which `isolatedModules` cannot import. */
const FIBER_ACTIVE = 2;

type PluginExports = {
  name?: string;
  inject?: unknown;
  apply?: (ctx: Context, config: any) => void;
  settings?: unknown;
  default?: unknown;
  [key: string]: unknown;
};

const FIELD_TYPES = new Set(["boolean", "string", "number", "select"]);

/**
 * Validates a `settings` export before the panel tries to render it.
 *
 * This arrives from plugin source that is edited live, so it is untrusted
 * shape-wise: a half-typed field must degrade to "no settings" rather than
 * throw inside the panel's render.
 */
function isSettingsSchema(value: unknown): value is SettingsSchema {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  return Object.values(value as Record<string, unknown>).every((field) => {
    if (!field || typeof field !== "object") {
      return false;
    }
    const candidate = field as Partial<SettingField>;
    if (typeof candidate.label !== "string" || !FIELD_TYPES.has(candidate.type as string)) {
      return false;
    }
    if (candidate.type === "select") {
      return (
        Array.isArray(candidate.options) &&
        candidate.options.every((option) => option && typeof option.value === "string")
      );
    }
    return true;
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function json<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await fetch(input, init);
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `${input} failed: ${response.status}`);
  }
  return (await response.json()) as T;
}

/**
 * Turns a plugin module's exports into something `ctx.plugin()` accepts.
 *
 * The named-export shape (`inject` + `apply`) is the one dsh plugins use, so a
 * plugin written here reads the same as one written there. A default export is
 * accepted too, which is what lets a plugin be a `Service` subclass.
 */
function toPlugin(id: string, exports: PluginExports): any {
  if (typeof exports.apply === "function") {
    const plugin: Record<string, unknown> = {
      name: typeof exports.name === "string" ? exports.name : id,
      apply: exports.apply,
    };
    // Pass through the optional metadata Cordis understands, and only that:
    // an unknown key here would be silently ignored, which reads as a bug.
    for (const key of ["inject", "Config", "reusable", "reactive"] as const) {
      if (exports[key] !== undefined) {
        plugin[key] = exports[key];
      }
    }
    return plugin;
  }

  const fallback = exports.default as { apply?: unknown } | undefined;
  if (typeof fallback === "function" || typeof fallback?.apply === "function") {
    return fallback;
  }

  throw new Error(
    `plugin "${id}" exports neither apply() nor a default export — ` +
      `add \`export function apply(ctx) { … }\``,
  );
}

/**
 * Loads plugins from the server, mounts them on the root context, and keeps
 * them in step with the files on disk.
 *
 * Two behaviors are worth knowing about:
 *
 * **Rollback.** If a new version fails to compile or throws while mounting, the
 * previously working version stays mounted and the failure is reported instead.
 * A typo mid-edit therefore never leaves you with a half-dead app.
 *
 * **Arrow methods.** Every method here is an arrow field, unlike the other
 * services. Cordis rebinds `this.ctx` in a normal service method to the
 * *caller's* context — exactly what you want for `ctx.commands.register()`, and
 * exactly what you do not want here, where plugins must always be mounted on
 * the root context no matter who asked for the reload.
 */
export class PluginLoader extends Service {
  readonly statuses = new Cell<readonly PluginStatus[]>([]);

  private root: Context;
  private fibers = new Map<string, Fiber>();
  /** Last version that mounted cleanly, kept so a failed reload can roll back. */
  private lastGood = new Map<string, { plugin: unknown; config: unknown }>();
  private state = new Map<string, PluginStatus>();
  private stream: EventSource | null = null;

  constructor(ctx: Context) {
    super(ctx, "plugins");
    this.root = ctx;
  }

  /** Mounts everything on disk, then follows file changes. */
  start = async (): Promise<void> => {
    await this.reloadAll();
    this.watch();
  };

  stop = async (): Promise<void> => {
    this.stream?.close();
    this.stream = null;
    await Promise.all([...this.fibers.values()].map((fiber) => fiber.dispose()));
    this.fibers.clear();
    this.lastGood.clear();
    this.state.clear();
    this.publish();
  };

  list = (): readonly PluginStatus[] => this.statuses.get();

  reloadAll = async (): Promise<void> => {
    const records = await json<PluginRecord[]>("/api/plugins");
    const present = new Set(records.map((record) => record.id));

    // Drop plugins whose files disappeared while we were not looking.
    for (const id of [...this.fibers.keys()]) {
      if (!present.has(id)) {
        await this.unmount(id);
      }
    }

    for (const record of records) {
      if (this.isCurrent(record)) {
        continue;
      }
      await this.apply(record);
    }
    this.publish();
  };

  /**
   * True when a record already matches what is mounted, so a rescan can skip it.
   *
   * A rescan runs whenever the entry list changes, which means toggling one
   * plugin would otherwise unmount and remount every other one. That is not
   * merely wasteful: a plugin contributing `ctx.ui.wrap()` would have its
   * wrapper torn out and rebuilt, remounting the React tree underneath it —
   * so disabling any plugin would blow away the live editor.
   *
   * Failures are never current, so a rescan retries them.
   */
  private isCurrent = (record: PluginRecord): boolean => {
    const status = this.state.get(record.id);
    if (!status || status.state === "failed") {
      return false;
    }

    const mounted = this.fibers.has(record.id);
    if (record.disabled) {
      return status.state === "disabled" && !mounted;
    }

    const previous = status.record;
    return (
      mounted &&
      !previous.disabled &&
      previous.mtime === record.mtime &&
      JSON.stringify(previous.config) === JSON.stringify(record.config)
    );
  };

  reload = async (id: string): Promise<void> => {
    const record = await json<PluginRecord | null>(`/api/plugins/${id}`).catch(() => null);
    if (record) {
      await this.apply(record);
    } else {
      await this.unmount(id);
    }
    this.publish();
  };

  setDisabled = async (id: string, disabled: boolean): Promise<void> => {
    const record = await json<PluginRecord>(`/api/plugins/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ disabled }),
    });
    await this.apply(record);
    this.publish();
  };

  /**
   * Writes a plugin's config to the entry list and remounts it with the new
   * values. Source is untouched — configuring a plugin never edits its code.
   */
  configure = async (id: string, config: Record<string, unknown>): Promise<void> => {
    const record = await json<PluginRecord>(`/api/plugins/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config }),
    });
    await this.apply(record);
    this.publish();
  };

  /** Writes new source to disk. The file watcher then drives the reload. */
  save = async (id: string, source: string): Promise<void> => {
    const record = await json<PluginRecord>(`/api/plugins/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source }),
    });
    await this.apply(record);
    this.publish();
  };

  /**
   * Renames a plugin and remounts it under the new id.
   *
   * The old fiber is disposed first: the id is the plugin's identity here, so
   * the same code under two ids would briefly register everything twice.
   *
   * @returns the new record, so a caller holding the old id can follow it.
   */
  rename = async (id: string, nextId: string): Promise<PluginRecord> => {
    const record = await json<PluginRecord>(`/api/plugins/${id}/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: nextId }),
    });

    await this.unmount(id);
    await this.apply(record);
    this.publish();
    return record;
  };

  create = async (id: string): Promise<PluginRecord> => {
    const record = await json<PluginRecord>("/api/plugins", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    await this.apply(record);
    this.publish();
    return record;
  };

  remove = async (id: string): Promise<void> => {
    await json(`/api/plugins/${id}`, { method: "DELETE" });
    await this.unmount(id);
    this.publish();
  };

  /** Subscribes to plugin-directory changes and reloads what moved. */
  private watch = (): void => {
    if (this.stream || typeof EventSource === "undefined") {
      return;
    }

    const stream = new EventSource("/api/plugins/watch");
    this.stream = stream;

    stream.addEventListener("plugins/changed", (event) => {
      const { changes } = JSON.parse((event as MessageEvent<string>).data) as {
        changes: { id: string; event: string }[];
      };

      void (async () => {
        for (const change of changes) {
          // "*" is the entry list itself changing — no single owning plugin.
          await (change.id === "*" ? this.reloadAll() : this.reload(change.id));
        }
      })().catch((error: unknown) => this.root.logger("plugins").error(error));
    });

    // EventSource reconnects on its own; a full reload on reconnect closes the
    // gap of any change that happened while the stream was down.
    stream.onerror = () => {
      if (stream.readyState === EventSource.CLOSED) {
        this.stream = null;
      }
    };
  };

  private apply = async (record: PluginRecord): Promise<void> => {
    if (record.disabled) {
      await this.unmount(record.id, { keepLastGood: true });
      this.set(record, "disabled", null, false);
      return;
    }

    if (!record.code) {
      // Does not compile — keep whatever is already running.
      this.set(record, "failed", record.error, this.fibers.has(record.id));
      return;
    }

    let plugin: unknown;
    try {
      plugin = this.evaluate(record);
    } catch (error) {
      this.set(record, "failed", message(error), this.fibers.has(record.id));
      return;
    }

    // Dispose before mounting so the two versions never both contribute UI.
    await this.unmount(record.id, { keepLastGood: true });

    try {
      const fiber = await this.root.plugin(plugin as never, record.config as never);
      this.fibers.set(record.id, fiber);
      this.lastGood.set(record.id, { plugin, config: record.config });
      this.set(
        record,
        fiber.state === FIBER_ACTIVE ? "active" : "pending",
        null,
        false,
      );
    } catch (error) {
      this.set(record, "failed", message(error), await this.rollback(record.id));
    }
  };

  /**
   * Re-mounts the last version that worked.
   *
   * @returns true if a previous version is now running, so the caller can
   *   report the plugin as stale rather than simply broken.
   */
  private rollback = async (id: string): Promise<boolean> => {
    const previous = this.lastGood.get(id);
    if (!previous) {
      return false;
    }

    try {
      const fiber = await this.root.plugin(previous.plugin as never, previous.config as never);
      this.fibers.set(id, fiber);
      return true;
    } catch {
      // The previous version no longer mounts either (its dependencies may
      // have gone). Nothing left to fall back to.
      this.lastGood.delete(id);
      return false;
    }
  };

  private unmount = async (
    id: string,
    options: { keepLastGood?: boolean } = {},
  ): Promise<void> => {
    const fiber = this.fibers.get(id);
    if (fiber) {
      this.fibers.delete(id);
      await fiber.dispose();
    }
    if (!options.keepLastGood) {
      this.lastGood.delete(id);
      this.state.delete(id);
    }
  };

  /**
   * Runs a plugin's compiled module and returns what it exported.
   *
   * Note that this does NOT mount anything — `apply` runs only when the plugin
   * is handed to `ctx.plugin()`. That separation is what lets a disabled
   * plugin's `settings` be read for the panel without activating it.
   *
   * `sourceURL` is what makes a plugin's stack traces and devtools sources show
   * its own file name instead of an anonymous eval frame.
   */
  private evaluateExports = (record: PluginRecord): PluginExports => {
    const module = { exports: {} as PluginExports };
    const factory = new Function(
      "require",
      "module",
      "exports",
      `${record.code}\n//# sourceURL=harness-plugin/${record.file}`,
    ) as (
      require: typeof pluginRequire,
      module: { exports: PluginExports },
      exports: PluginExports,
    ) => void;

    factory(pluginRequire, module, module.exports);
    return module.exports;
  };

  private evaluate = (record: PluginRecord): unknown =>
    toPlugin(record.id, this.evaluateExports(record));

  /**
   * Reads a plugin's declared settings without mounting it.
   *
   * Failures are swallowed: a plugin that does not compile, or is mid-edit,
   * simply has no settings form. Its compile error is already reported.
   */
  private readSettings = (record: PluginRecord): SettingsSchema | null => {
    if (!record.code) {
      return null;
    }
    try {
      const { settings } = this.evaluateExports(record);
      return isSettingsSchema(settings) ? settings : null;
    } catch {
      return null;
    }
  };

  private set = (
    record: PluginRecord,
    state: PluginStatus["state"],
    error: string | null,
    staleCode: boolean,
  ): void => {
    this.state.set(record.id, {
      record,
      state,
      error,
      staleCode,
      settings: this.readSettings(record),
    });
  };

  private publish = (): void => {
    this.statuses.set(
      [...this.state.values()].sort((a, b) => a.record.id.localeCompare(b.record.id)),
    );
    this.root.emit("plugins/changed", this.statuses.get());
  };
}
