"use client";

/**
 * React bindings for the kernel.
 *
 * Plugins get these through `import { … } from "@/kernel"`. The important one
 * is `useRegistry`: it turns a plugin registry into a `useSyncExternalStore`
 * source, which is what makes a component re-render the moment a plugin is
 * mounted or unloaded without anything explicitly telling React about it.
 */

import type { Context } from "cordis";
import { Component, createContext, useContext, useMemo, useSyncExternalStore } from "react";

import type { Cell, Registry } from "./registry";
import type { SlotEntry, SlotName } from "./types";

export const KernelContext = createContext<Context | null>(null);

/** The root context. Throws outside the provider, which is always a bug. */
export function useCtx(): Context {
  const ctx = useContext(KernelContext);
  if (!ctx) {
    throw new Error("useCtx() must be used inside <KernelProvider>");
  }
  return ctx;
}

/** Subscribes to a reactive cell (the open note, the live editor, …). */
export function useCell<T>(cell: Cell<T>): T {
  return useSyncExternalStore(cell.subscribe, cell.get, cell.get);
}

/** Subscribes to a plugin registry; re-renders when contributions change. */
export function useRegistry<T>(registry: Registry<T>): readonly T[] {
  return useSyncExternalStore(registry.subscribe, registry.list, registry.list);
}

/** The components plugins have contributed to one slot, in order. */
export function useSlot(name: SlotName): readonly SlotEntry[] {
  const ctx = useCtx();
  const entries = useRegistry(ctx.ui.slots);
  return useMemo(() => entries.filter((entry) => entry.name === name), [entries, name]);
}

/**
 * Contains a render failure to the one plugin that caused it.
 *
 * Without this, a plugin component throwing during render unmounts the whole
 * app — an unacceptable outcome for code you are editing live.
 */
class SlotBoundary extends Component<
  { id: string; children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="slot-error" title={this.state.error.stack ?? undefined}>
          <strong>{this.props.id}</strong> failed to render: {this.state.error.message}
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * Renders the tree without a wrapper that failed.
 *
 * A slot boundary can replace the broken component with an error message,
 * because a slot only draws. A wrapper *contains* the whole app, so the same
 * trick would blank the screen. This one falls back to the unwrapped tree
 * instead: a broken theme provider costs you the theme, not the editor.
 */
class WrapBoundary extends Component<
  { title: string; fallback: React.ReactNode; children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    // eslint-disable-next-line no-console
    console.error(`ui.wrap(${this.props.title}) failed; rendering unwrapped`, error);
  }

  render() {
    return this.state.error ? this.props.fallback : this.props.children;
  }
}

/**
 * Composes every `ctx.ui.wrap()` contribution around the shell.
 *
 * The lowest `order` ends up outermost. Wrappers appear and disappear as their
 * plugins load and unload, which does remount the tree beneath them — so this
 * is for context providers, not for anything that should preserve state.
 */
export function Wrappers({ children }: { children: React.ReactNode }) {
  const ctx = useCtx();
  const entries = useRegistry(ctx.ui.wrappers);

  return entries.reduceRight<React.ReactNode>((inner, entry, index) => {
    const title = entry.title ?? `wrapper#${index}`;
    return (
      <WrapBoundary key={title} title={title} fallback={inner}>
        <entry.component>{inner}</entry.component>
      </WrapBoundary>
    );
  }, children);
}

/**
 * Contains a render failure in the main editor area.
 *
 * The editor is built from whatever schema plugins compose, so a bad
 * contribution can throw during render. Without this the whole tree unmounts
 * and the app goes blank — which is how a single malformed block spec used to
 * present, with only a minified error in the console to go on.
 */
export class EditorBoundary extends Component<
  { children: React.ReactNode; onReset?: () => void },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    // eslint-disable-next-line no-console
    console.error("editor failed to render", error);
  }

  render() {
    if (!this.state.error) {
      return this.props.children;
    }

    return (
      <div className="editor-pane">
        <div className="editor-blocked">
          <h2>The editor could not render</h2>
          <p>{this.state.error.message}</p>
          <p className="muted">
            This usually means a plugin contributed something the editor cannot use. Disable
            recently changed plugins in the panel, or check the console for the full trace.
          </p>
          <button
            className="ghost"
            onClick={() => {
              this.setState({ error: null });
              this.props.onReset?.();
            }}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }
}

/** Renders every plugin contribution for a slot, each isolated from the others. */
export function Slot({ name }: { name: SlotName }) {
  const entries = useSlot(name);

  return (
    <>
      {entries.map((entry, index) => {
        const id = entry.title ?? `${entry.name}#${index}`;
        // The key includes the index because two plugins may contribute
        // indistinguishable entries to the same slot.
        return (
          <SlotBoundary key={`${entry.name}:${index}`} id={id}>
            <entry.component />
          </SlotBoundary>
        );
      })}
    </>
  );
}
