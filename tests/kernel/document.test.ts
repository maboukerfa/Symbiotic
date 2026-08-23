import { describe, expect, it } from "vitest";

import { blockText, inlineRuns, mapInline } from "@/kernel/document";

/**
 * A block's `content` is not one shape: most blocks hold a flat array of inline
 * nodes, a code block holds a bare string, and a table holds a `tableContent`
 * object whose text is two levels further down. Assuming the first is what made
 * `word-count.tsx` throw and `mention.tsx` silently miss half a document.
 *
 * The identity contract matters as much as the traversal. `mapInline` returns
 * the original object when nothing changed, and callers use `!==` to decide
 * whether a block is worth updating — an update replaces a block wholesale, so
 * rewriting one that did not need it is an edit collaborators see.
 */

const text = (value: string) => ({ type: "text", text: value, styles: {} });

/** A `tableContent` with `{content}` cells — the shape BlockNote actually stores. */
const table = (...rows: string[][]) => ({
  type: "tableContent",
  columnWidths: rows[0]?.map(() => undefined),
  rows: rows.map((cells) => ({
    cells: cells.map((value) => ({ type: "tableCell", props: {}, content: [text(value)] })),
  })),
});

describe("mapInline over a flat run", () => {
  it("hands the run to the callback and returns what it gives back", () => {
    const content = [text("hello")];
    const replaced = [text("goodbye")];

    expect(mapInline(content, () => replaced)).toBe(replaced);
  });

  it("returns the original array when the callback returns it unchanged", () => {
    const content = [text("hello")];
    expect(mapInline(content, (run) => run)).toBe(content);
  });
});

describe("mapInline over a code block", () => {
  it("leaves a bare string alone", () => {
    // Not a run, and not a container this build understands. A plugin failing
    // to see text is a bug; a plugin rewriting a structure it does not
    // understand is a lost document.
    const content = "const x = 1;";
    let called = false;

    expect(mapInline(content, (run) => (called = true) && run)).toBe(content);
    expect(called).toBe(false);
  });
});

describe("mapInline over a table", () => {
  it("visits every cell in every row", () => {
    const seen: string[] = [];
    mapInline(table(["a", "b"], ["c", "d"]), (run) => {
      seen.push((run[0] as { text: string }).text);
      return run;
    });

    expect(seen).toEqual(["a", "b", "c", "d"]);
  });

  it("returns the original table when no cell changed", () => {
    const content = table(["a", "b"]);
    expect(mapInline(content, (run) => run)).toBe(content);
  });

  it("rebuilds only the rows that changed", () => {
    const content = table(["change me"], ["leave me"]);
    const result = mapInline(content, (run) =>
      (run[0] as { text: string }).text === "change me" ? [text("changed")] : run,
    ) as typeof content;

    expect(result).not.toBe(content);
    // The untouched row keeps its identity, so a diff downstream sees one edit.
    expect(result.rows[1]).toBe(content.rows[1]);
    expect(result.rows[0]).not.toBe(content.rows[0]);
    expect(blockText(result)).toBe("changed leave me");
  });

  it("preserves a cell's own props when rewriting its content", () => {
    const content = {
      type: "tableContent",
      rows: [
        {
          cells: [{ type: "tableCell", props: { colspan: 2 }, content: [text("a")] }],
        },
      ],
    };

    const result = mapInline(content, () => [text("b")]) as typeof content;
    const cell = result.rows[0].cells[0] as { props: unknown; content: unknown[] };

    expect(cell.props).toEqual({ colspan: 2 });
    expect((cell.content[0] as { text: string }).text).toBe("b");
  });

  it("accepts a cell that is a bare run rather than a wrapper", () => {
    const content = { type: "tableContent", rows: [{ cells: [[text("a")]] }] };

    expect(blockText(content)).toBe("a");
    const result = mapInline(content, () => [text("b")]) as typeof content;
    expect(blockText(result)).toBe("b");
  });

  it("leaves a row whose cells are missing alone", () => {
    const content = { type: "tableContent", rows: [{ notCells: true }] };
    expect(mapInline(content, () => [text("x")])).toBe(content);
  });

  it("leaves a tableContent without rows alone", () => {
    const content = { type: "tableContent" };
    expect(mapInline(content, () => [text("x")])).toBe(content);
  });
});

describe("mapInline over an unknown container", () => {
  it("returns it untouched rather than guessing at its shape", () => {
    const content = { type: "somethingBlockNoteAddedLater", parts: [[text("a")]] };
    let called = false;

    expect(mapInline(content, (run) => (called = true) && run)).toBe(content);
    expect(called).toBe(false);
  });

  it("handles null and undefined without throwing", () => {
    expect(mapInline(null, (run) => run)).toBeNull();
    expect(mapInline(undefined, (run) => run)).toBeUndefined();
  });
});

describe("inlineRuns", () => {
  it("returns every run in document order", () => {
    const runs = inlineRuns(table(["a", "b"], ["c", "d"]));

    expect(runs).toHaveLength(4);
    expect(runs.map((run) => (run[0] as { text: string }).text)).toEqual(["a", "b", "c", "d"]);
  });

  it("returns one run for a flat block and none for a string", () => {
    expect(inlineRuns([text("a")])).toHaveLength(1);
    expect(inlineRuns("const x = 1;")).toHaveLength(0);
  });
});

describe("blockText", () => {
  it("returns a code block's string as it is", () => {
    expect(blockText("const x = 1;")).toBe("const x = 1;");
  });

  it("concatenates the nodes within a run", () => {
    expect(blockText([text("hello "), text("world")])).toBe("hello world");
  });

  it("joins separate runs with a space, so two cells stay two words", () => {
    // Concatenating would turn "a" and "b" into "ab" — one word that is in
    // neither cell, and that a search would then match on.
    expect(blockText(table(["a", "b"]))).toBe("a b");
  });

  it("ignores inline nodes that carry no text", () => {
    const mention = { type: "mention", props: { noteId: "n1" } };
    expect(blockText([text("see "), mention])).toBe("see ");
  });

  it("is empty for an empty block", () => {
    expect(blockText([])).toBe("");
    expect(blockText(null)).toBe("");
  });
});
