/**
 * Dark mode, as a plugin.
 *
 * Nothing in the core knows this exists. The plugin contributes the entire dark
 * palette, drives BlockNote's own colour scheme, adds a command, a keybinding,
 * and a status-bar switch — and unloading it removes all of that, leaving the
 * light app the core ships.
 *
 * Demonstrates `ctx.ui.wrap()`: a slot draws *at* a point, a wrapper renders
 * *around* the whole shell, which is what you need to supply React context —
 * here BlockNote's `colorSchemePreference`.
 */

import { BlockNoteContext } from "@blocknote/react";
import { useMemo } from "react";

import { Cell, useCell } from "@/kernel";
import type { Context } from "@/kernel";

export const name = "dark-mode";
export const inject = ["ui", "commands"];

type Mode = "system" | "light" | "dark";
type Scheme = "light" | "dark";

const STORAGE_KEY = "harness:theme";
const MODES: Mode[] = ["system", "light", "dark"];
const ICONS: Record<Mode, string> = { system: "◐", light: "☀", dark: "☾" };

function load(): Mode {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return MODES.includes(stored as Mode) ? (stored as Mode) : "system";
  } catch {
    // Private browsing, blocked storage — fall back to following the OS.
    return "system";
  }
}

function prefersDark(): boolean {
  return typeof matchMedia === "function"
    ? matchMedia("(prefers-color-scheme: dark)").matches
    : false;
}

// Module state: reset when the plugin reloads, but immediately restored from
// localStorage, so a hot reload keeps the theme you were looking at.
const mode = new Cell<Mode>(load());
const systemDark = new Cell<boolean>(prefersDark());

function scheme(current: Mode, dark: boolean): Scheme {
  return current === "system" ? (dark ? "dark" : "light") : current;
}

/**
 * The dark palette, redefining exactly the variables `globals.css` declares on
 * `:root`. Scoping to an attribute rather than a media query is what lets the
 * switch force a scheme against the OS preference.
 */
const STYLES = `
html[data-theme="dark"] {
  --bg: #16181c;
  --bg-sunken: #101216;
  --bg-raised: #1d2026;
  --border: #2c3039;
  --text: #e6e8ec;
  --text-muted: #9099a6;
  --accent: #6d95ff;
  --accent-soft: #1e2740;
  --danger: #ff7b7b;
  --danger-soft: #341d1f;
  --warn: #e0b341;
  --ok: #56c98d;
  color-scheme: dark;
}
html[data-theme="dark"] .notification,
html[data-theme="dark"] .palette {
  box-shadow: 0 12px 40px rgb(0 0 0 / 0.5);
}
`;

/** Hands BlockNote the same scheme the chrome is using. */
function ThemeProvider({ children }: { children: React.ReactNode }) {
  const current = useCell(mode);
  const dark = useCell(systemDark);
  const value = useMemo(
    () => ({ colorSchemePreference: scheme(current, dark) }),
    [current, dark],
  );

  return <BlockNoteContext.Provider value={value}>{children}</BlockNoteContext.Provider>;
}

function ThemeSwitch() {
  const current = useCell(mode);
  const dark = useCell(systemDark);

  return (
    <button
      className="ghost tiny"
      title={`Theme: ${current} (currently ${scheme(current, dark)})`}
      onClick={() => setMode(MODES[(MODES.indexOf(current) + 1) % MODES.length])}
    >
      {ICONS[current]} {current}
    </button>
  );
}

function setMode(next: Mode): void {
  mode.set(next);
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Not persisting is survivable; the switch still works for this session.
  }
}

export function apply(ctx: Context) {
  // 1. The palette. Removed with the plugin.
  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = name;
    style.textContent = STYLES;
    document.head.append(style);
    return () => style.remove();
  }, "dark palette");

  // 2. Follow the OS while the mode is "system".
  ctx.effect(() => {
    if (typeof matchMedia !== "function") {
      return () => {};
    }
    const query = matchMedia("(prefers-color-scheme: dark)");
    const update = () => systemDark.set(query.matches);
    query.addEventListener("change", update);
    update();
    return () => query.removeEventListener("change", update);
  }, "system colour-scheme watch");

  // 3. Reflect the resolved scheme onto <html>, and clean the attribute up on
  //    unload so the core's light palette is genuinely what remains.
  ctx.effect(() => {
    const apply = () => {
      document.documentElement.dataset.theme = scheme(mode.get(), systemDark.get());
    };
    apply();
    const disposers = [mode.subscribe(apply), systemDark.subscribe(apply)];
    return () => {
      for (const dispose of disposers) {
        dispose();
      }
      delete document.documentElement.dataset.theme;
    };
  }, "html[data-theme]");

  // 4. Give BlockNote the matching scheme.
  ctx.ui.wrap(ThemeProvider, { title: name });

  // 5. Ways to drive it.
  ctx.ui.slot("statusbar.right", ThemeSwitch, { order: -10 });

  ctx.commands.register({
    id: "dark-mode.toggle",
    title: "Toggle dark mode",
    keybinding: "mod+shift+l",
    run: () => setMode(scheme(mode.get(), systemDark.get()) === "dark" ? "light" : "dark"),
  });

  ctx.commands.register({
    id: "dark-mode.system",
    title: "Use the system theme",
    run: () => setMode("system"),
  });
}
