"use client";

/**
 * Reading and rewriting the inline content of a block.
 *
 * A block's `content` is not one shape. Most blocks hold a flat array of inline
 * nodes, a code block holds a bare string, and a table holds a `tableContent`
 * object whose text is two levels further down, in the cells of its rows. A
 * plugin that walks the document assuming the first of those breaks the moment
 * a table is inserted — `word-count.tsx` threw, and `mention.tsx` quietly
 * stopped seeing half the document.
 *
 * So the shape is known in one place instead of in every plugin that reads a
 * document. `mapInline` is the whole of it: reading text and rewriting it go
 * through the same traversal, and a container a later BlockNote introduces is
 * taught to both at once.
 *
 * This is the client-side counterpart to `src/lib/blocks.ts`, which walks the
 * same document in its ProseMirror form on the server. They stay separate
 * because they see genuinely different trees — over there a table's cells are
 * ordinary nodes with ordinary `content`, which is why link extraction never
 * had this bug.
 */

/** One run of inline nodes — a paragraph's contents, or one table cell's. */
export type InlineRun = unknown[];

function isRun(value: unknown): value is InlineRun {
  return Array.isArray(value);
}

/**
 * Rewrites every run of inline content in a block's `content`.
 *
 * `fn` is handed each run and returns either the array it was given — meaning
 * it changed nothing — or a replacement. Identity is the signal deliberately:
 * comparing the two would be a deep equality check on every keystroke, and a
 * caller that built a new array has already decided it is different.
 *
 * @returns the rebuilt content, or the original when nothing changed, so a
 *   caller can use `!==` to decide whether a block is worth updating at all.
 *   An update replaces a block's content wholesale, and rewriting one that did
 *   not need it is an edit collaborators would see.
 */
export function mapInline(content: unknown, fn: (run: InlineRun) => InlineRun): unknown {
  if (isRun(content)) {
    return fn(content);
  }

  const table = content as { type?: string; rows?: unknown[] } | null;
  if (table?.type !== "tableContent" || !Array.isArray(table.rows)) {
    // A string, or a container this build has not heard of. Left exactly as it
    // was rather than guessed at — a plugin failing to see text is a bug, but a
    // plugin rewriting a structure it does not understand is a lost document.
    return content;
  }

  let touched = false;
  const rows = table.rows.map((row) => {
    const cells = (row as { cells?: unknown[] } | null)?.cells;
    if (!Array.isArray(cells)) {
      return row;
    }

    let rowTouched = false;
    const next = cells.map((cell) => {
      // Two shapes, both accepted: a cell is either a bare run or an object
      // wrapping one with its own props. BlockNote stores the second.
      if (isRun(cell)) {
        const replaced = fn(cell);
        if (replaced !== cell) {
          rowTouched = true;
        }
        return replaced;
      }

      const inner = (cell as { content?: unknown } | null)?.content;
      if (isRun(inner)) {
        const replaced = fn(inner);
        if (replaced !== inner) {
          rowTouched = true;
          return { ...(cell as object), content: replaced };
        }
      }
      return cell;
    });

    if (!rowTouched) {
      return row;
    }
    touched = true;
    return { ...(row as object), cells: next };
  });

  return touched ? { ...table, rows } : content;
}

/** Every run of inline content in a block's `content`, in document order. */
export function inlineRuns(content: unknown): InlineRun[] {
  const runs: InlineRun[] = [];
  mapInline(content, (run) => {
    runs.push(run);
    return run;
  });
  return runs;
}

/**
 * A block's text.
 *
 * Runs are joined with a space rather than concatenated: two table cells are
 * two pieces of writing, and running them together would turn "a" and "b" into
 * one word.
 */
export function blockText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  return inlineRuns(content)
    .map((run) => run.map((node) => (node as { text?: string } | null)?.text ?? "").join(""))
    .join(" ");
}
