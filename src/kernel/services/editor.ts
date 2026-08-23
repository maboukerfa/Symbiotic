import { Context, Service } from "cordis";

import { Cell, type Disposer } from "../registry";
import type { Editor } from "../types";

/**
 * The live editor handle.
 *
 * The shell owns creating the BlockNote instance; this service publishes it so
 * plugins can read and mutate the open document without importing a React
 * component or reaching for a global. `current` is null between notes and
 * whenever the schema is being rebuilt, so plugins must tolerate its absence.
 */
export class EditorService extends Service {
  readonly current = new Cell<Editor | null>(null);

  constructor(ctx: Context) {
    super(ctx, "editor");
  }

  /**
   * Publishes a mounted editor. Called by the shell, not by plugins.
   *
   * @returns a disposer that retracts the handle, so the mounting component
   *   can hand it straight to a React cleanup.
   */
  attach(editor: Editor): Disposer {
    this.current.set(editor);
    this.ctx.emit("editor/mounted", editor);

    return () => {
      if (this.current.get() === editor) {
        this.current.set(null);
        this.ctx.emit("editor/unmounted", editor);
      }
    };
  }

  get(): Editor | null {
    return this.current.get();
  }

  /** Convenience for the common "act on the editor if there is one" shape. */
  with<T>(callback: (editor: Editor) => T): T | undefined {
    const editor = this.current.get();
    return editor ? callback(editor) : undefined;
  }
}
