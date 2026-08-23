/**
 * Live word count in the status bar.
 *
 * Demonstrates: a UI slot, reading the live editor, and subscribing to an
 * event from inside a React component.
 */

import { useEffect, useState } from "react";

import { blockText, useCell, useCtx } from "@/kernel";
import type { Context, Editor } from "@/kernel";

export const name = "word-count";

// The plugin stays unmounted until both services exist, and unloads again if
// either goes away. Load order is a consequence of this, never of list order.
export const inject = ["ui", "editor"];

function countWords(editor: Editor): number {
  // `blockText` rather than reading `block.content` directly: a table holds its
  // text in the cells of a `tableContent` object, not in a flat array, and
  // mapping over it as though it were one is a TypeError rather than a wrong
  // count.
  const walk = (blocks: any[]): string[] =>
    blocks.flatMap((block) => [blockText(block.content), ...walk(block.children ?? [])]);

  return walk(editor.document as any[])
    .join(" ")
    .split(/\s+/)
    .filter(Boolean).length;
}

function WordCount() {
  const ctx = useCtx();
  const editor = useCell(ctx.editor.current);
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (!editor) {
      setCount(0);
      return;
    }

    const measure = () => setCount(countWords(editor));
    measure();
    // ctx.on returns a disposer. Wrap it: it returns a boolean, and React's
    // cleanup type wants void.
    const dispose = ctx.on("editor/changed", measure);
    return () => {
      dispose();
    };
  }, [ctx, editor]);

  return (
    <span className="muted">
      {count} {count === 1 ? "word" : "words"}
    </span>
  );
}

export function apply(ctx: Context) {
  ctx.ui.slot("statusbar.left", WordCount);
}
