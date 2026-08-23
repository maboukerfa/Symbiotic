/**
 * The plugin directory is this app's equivalent of a DeepSeek Harness profile
 * home: the plugin *code* lives as ordinary files you can open in your own
 * editor, and a sibling `harness.json` holds the entry list — which plugins are
 * disabled and what config each one is mounted with.
 *
 * Nothing here knows what a plugin *does*. It reads files, transpiles them to
 * something the browser can evaluate, and reports failures as data so a broken
 * plugin surfaces in the UI instead of taking down the scan.
 */

import { mkdirSync, readdirSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";

import { transform } from "sucrase";

const SOURCE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"];
const CONFIG_FILE = "harness.json";

/** Ids map 1:1 to file names, so they must not be able to escape the directory. */
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type PluginEntry = {
  id: string;
  /** File name relative to the plugin directory, for display. */
  file: string;
  /** Raw on-disk source, as authored. */
  source: string;
  /** Transpiled CommonJS, or null when the source does not compile. */
  code: string | null;
  /** Compile error message, or null. Non-null implies `code === null`. */
  error: string | null;
  disabled: boolean;
  config: Record<string, unknown>;
  mtime: number;
};

type ConfigFile = {
  entries?: Record<string, { disabled?: boolean; config?: Record<string, unknown> }>;
};

export function pluginDir(): string {
  const dir = resolve(process.env.PLUGIN_DIR ?? "./plugins");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Resolves an id to an absolute path inside the plugin directory.
 *
 * Ids arrive from HTTP request paths, so this is the trust boundary: the
 * pattern check rejects separators and dot segments, and the prefix check
 * catches anything the pattern missed (symlinked dirs, unicode surprises).
 */
function resolveInDir(dir: string, name: string): string {
  if (!ID_PATTERN.test(name)) {
    throw new Error(`invalid plugin id: ${JSON.stringify(name)}`);
  }
  const path = resolve(dir, name);
  if (path !== dir && !path.startsWith(dir + sep)) {
    throw new Error(`plugin id escapes the plugin directory: ${name}`);
  }
  return path;
}

function readConfig(dir: string): ConfigFile {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, CONFIG_FILE), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as ConfigFile;
    }
  } catch {
    // Missing or malformed config is not fatal — every plugin just falls back
    // to "enabled, no config", which is the same state a fresh directory has.
  }
  return {};
}

function writeConfig(dir: string, config: ConfigFile): void {
  writeFileSync(join(dir, CONFIG_FILE), JSON.stringify(config, null, 2) + "\n");
}

/**
 * Compiles plugin source for the browser loader.
 *
 * The `imports` transform lowers ESM to CommonJS, which is what lets the client
 * evaluate a plugin with a `require` shim instead of needing a real module
 * graph. `jsxRuntime: "automatic"` means plugin files never import React just
 * to write JSX, matching how the rest of the app is authored.
 */
export function compile(source: string, fileName: string): Pick<PluginEntry, "code" | "error"> {
  try {
    const { code } = transform(source, {
      transforms: ["typescript", "jsx", "imports"],
      jsxRuntime: "automatic",
      // Follow the React the browser is running. The automatic runtime emits
      // `jsxDEV` from `react/jsx-dev-runtime` by default, and a production
      // React exports that as `undefined` — every plugin component would then
      // fail to render with "Cannot read properties of undefined (reading
      // 'call')", because that is what sucrase's `jsxDEV.call(…)` becomes.
      production: process.env.NODE_ENV === "production",
      filePath: fileName,
      // Keeps the browser stack traces pointing at the authored line.
      sourceMapOptions: undefined,
    });
    return { code, error: null };
  } catch (error) {
    return { code: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((file) => SOURCE_EXTENSIONS.includes(extname(file)))
    // A dotfile is an author's scratch copy, not a plugin.
    .filter((file) => !file.startsWith("."))
    .sort();
}

function toEntry(dir: string, file: string, config: ConfigFile): PluginEntry {
  const id = basename(file, extname(file));
  const path = join(dir, file);
  const source = readFileSync(path, "utf8");
  const state = config.entries?.[id] ?? {};

  return {
    id,
    file,
    source,
    ...compile(source, file),
    disabled: state.disabled === true,
    config: state.config ?? {},
    mtime: statSync(path).mtimeMs,
  };
}

export function listPlugins(): PluginEntry[] {
  const dir = pluginDir();
  const config = readConfig(dir);
  return sourceFiles(dir).map((file) => toEntry(dir, file, config));
}

export function getPlugin(id: string): PluginEntry | null {
  const dir = pluginDir();
  resolveInDir(dir, id);
  const file = sourceFiles(dir).find((name) => basename(name, extname(name)) === id);
  return file ? toEntry(dir, file, readConfig(dir)) : null;
}

/** Creates a new plugin file. Fails rather than clobbering an existing id. */
export function createPlugin(id: string, source: string): PluginEntry {
  const dir = pluginDir();
  if (getPlugin(id)) {
    throw new Error(`plugin already exists: ${id}`);
  }
  const file = `${id}.tsx`;
  writeFileSync(resolveInDir(dir, file), source);
  return toEntry(dir, file, readConfig(dir));
}

/** Overwrites a plugin's source in place, keeping its original extension. */
export function writePluginSource(id: string, source: string): PluginEntry {
  const dir = pluginDir();
  const existing = getPlugin(id);
  if (!existing) {
    throw new Error(`no such plugin: ${id}`);
  }
  writeFileSync(resolveInDir(dir, existing.file), source);
  return toEntry(dir, existing.file, readConfig(dir));
}

/**
 * Renames a plugin: the file, its entry in the config, and its declared name.
 *
 * The id IS the file name, so a rename moves everything that keys off it. The
 * `export const name` inside the source is rewritten too, but only when it
 * still matches the old id — a plugin that deliberately declares a different
 * name is left alone rather than silently rewritten.
 */
export function renamePlugin(id: string, nextId: string): PluginEntry {
  const dir = pluginDir();

  const existing = getPlugin(id);
  if (!existing) {
    throw new Error(`no such plugin: ${id}`);
  }
  if (nextId === id) {
    return existing;
  }
  if (!ID_PATTERN.test(nextId)) {
    throw new Error(
      `invalid plugin id: ${JSON.stringify(nextId)} — use letters, digits, dots, dashes, underscores`,
    );
  }
  if (getPlugin(nextId)) {
    throw new Error(`a plugin named ${nextId} already exists`);
  }

  const extension = extname(existing.file);
  const nextFile = `${nextId}${extension}`;

  const declared = new RegExp(
    `(export\\s+const\\s+name\\s*=\\s*)(["'])${escapeForRegExp(id)}\\2`,
  );
  const source = declared.test(existing.source)
    ? existing.source.replace(declared, `$1$2${nextId}$2`)
    : existing.source;

  writeFileSync(resolveInDir(dir, nextFile), source);
  rmSync(resolveInDir(dir, existing.file));

  // Carry disabled/config across, so a rename does not silently re-enable a
  // plugin or drop its settings.
  const config = readConfig(dir);
  const entry = config.entries?.[id];
  if (entry) {
    config.entries ??= {};
    config.entries[nextId] = entry;
    delete config.entries[id];
    writeConfig(dir, config);
  }

  return toEntry(dir, nextFile, readConfig(dir));
}

export function deletePlugin(id: string): boolean {
  const dir = pluginDir();
  const existing = getPlugin(id);
  if (!existing) {
    return false;
  }
  rmSync(resolveInDir(dir, existing.file));

  const config = readConfig(dir);
  if (config.entries?.[id]) {
    delete config.entries[id];
    writeConfig(dir, config);
  }
  return true;
}

/**
 * Updates the entry list — the durable half of a plugin's identity.
 *
 * Source lives in the file; "is it mounted, and with what config" lives here,
 * so toggling a plugin off never edits the code you wrote.
 */
export function setPluginState(
  id: string,
  state: { disabled?: boolean; config?: Record<string, unknown> },
): PluginEntry | null {
  const dir = pluginDir();
  if (!getPlugin(id)) {
    return null;
  }

  const config = readConfig(dir);
  config.entries ??= {};
  const entry = (config.entries[id] ??= {});
  if (state.disabled !== undefined) {
    entry.disabled = state.disabled;
  }
  if (state.config !== undefined) {
    entry.config = state.config;
  }
  writeConfig(dir, config);

  return getPlugin(id);
}
