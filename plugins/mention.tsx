/**
 * Mentioning other notes from inside a note.
 *
 * Type `@` in the document and a menu of your other notes opens, ranked as you
 * keep typing; pick one and it lands as a chip. Click the chip to go there.
 * The note being written in is left out of it — a mention points elsewhere.
 *
 * Built the way `insert-date.tsx` is built, and worth reading next to it: both
 * store a *reference* in the document and derive what you see from it. A date
 * chip stores an ISO date and formats it; a mention stores a note id and looks
 * the title up. Which is the more useful half of the idea — rename a note and
 * every mention of it anywhere says the new name, because none of them stored
 * the old one as anything but a fallback.
 *
 * Three seams:
 *
 * - `ctx.blocks.registerInline()` — the chip is a custom inline content type.
 * - `ctx.suggestions.register()` — a menu on a trigger character of its own.
 *   `ctx.slashMenu` is the same mechanism fixed to `/`; this is `@`.
 * - `ctx.notes.rank()` — the BM25 ranking behind the search box, borrowed
 *   without disturbing it: the sidebar's own search is untouched while you
 *   pick.
 */

import { createReactInlineContentSpec } from "@blocknote/react";

import { inlineRuns, mapInline, useCell } from "@/kernel";
import type { Context, Editor, NoteSummary } from "@/kernel";

export const name = "mention";
export const inject = ["blocks", "suggestions", "notes", "ui", "editor"];

type Config = {
  /** The character that opens the menu. Defaults to "@". */
  trigger?: string;
  /** How many notes the menu offers at once. Defaults to 8. */
  limit?: number;
  /** Set false to make a mention inert rather than a link. */
  openOnClick?: boolean;
};

export const settings = {
  trigger: {
    type: "string",
    label: "Trigger character",
    description: "Typing this in the document opens the note menu.",
    default: "@",
  },
  limit: {
    type: "number",
    label: "Notes offered",
    description: "How many ranked matches the menu shows.",
    default: 8,
    min: 3,
    max: 30,
    step: 1,
  },
  openOnClick: {
    type: "boolean",
    label: "Clicking a mention opens the note",
    default: true,
  },
} as const;

/** A character that can be part of a name, for deciding where one ends. */
const WORDISH = /[\p{L}\p{N}_-]/u;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The `@name`s written as plain text in a document.
 *
 * These are the mentions that did not become chips: you typed `@doc`, the menu
 * offered nothing because no note is called that, and the text stayed text.
 * One word only — a name that ran to the end of the sentence would have no way
 * of saying where it stopped.
 *
 * The trigger has to be standing on its own. `me@example.com` is an address,
 * not a mention of "example".
 */
function unresolved(blocks: unknown[], trigger: string): string[] {
  const pattern = new RegExp(
    `${escapeRegExp(trigger)}([\\p{L}\\p{N}][\\p{L}\\p{N}_-]*)`,
    "gu",
  );
  const names: string[] = [];

  const visit = (block: any) => {
    // Every run, not just `block.content` — a table keeps its text in cells, and
    // reading only the top level would miss an `@name` written in one.
    for (const run of inlineRuns(block?.content)) {
      for (const item of run as any[]) {
        if (item?.type !== "text" || typeof item.text !== "string") {
          continue;
        }
        for (const match of item.text.matchAll(pattern)) {
          const before = match.index === 0 ? "" : item.text[match.index - 1];
          if (!before || !WORDISH.test(before)) {
            names.push(match[1]);
          }
        }
      }
    }
    for (const child of block?.children ?? []) {
      visit(child);
    }
  };

  for (const block of blocks) {
    visit(block);
  }

  return names;
}

/**
 * Rewrites one run of text, swapping every standalone `needle` for a chip.
 *
 * @returns the replacement content, or null when the text does not contain it —
 *   which is what tells the caller the block is worth updating at all.
 */
function relink(
  text: string,
  styles: unknown,
  needle: string,
  note: NoteSummary,
): unknown[] | null {
  const lower = text.toLowerCase();
  const target = needle.toLowerCase();
  const parts: unknown[] = [];
  // Two cursors, not one: `copied` is how much of the text has been carried
  // over, `from` is where to look next. Skipping a false match advances only
  // the second — advancing both would drop the text between them.
  let copied = 0;
  let from = 0;
  let found = false;

  for (let at = lower.indexOf(target, from); at !== -1; at = lower.indexOf(target, from)) {
    const before = at === 0 ? "" : text[at - 1];
    const after = text[at + needle.length] ?? "";
    if ((before && WORDISH.test(before)) || WORDISH.test(after)) {
      // Part of a longer word — `@docs` is not a mention of `doc`.
      from = at + needle.length;
      continue;
    }

    if (at > copied) {
      parts.push({ type: "text", text: text.slice(copied, at), styles });
    }
    parts.push({ type: "mention", props: { noteId: note.id, label: label(note) } });
    copied = at + needle.length;
    from = copied;
    found = true;
  }

  if (!found) {
    return null;
  }
  if (copied < text.length) {
    parts.push({ type: "text", text: text.slice(copied), styles });
  }
  return parts;
}

/** "3 days ago", for telling two notes of the same name apart. */
function ago(timestamp: number): string {
  const seconds = Math.round((timestamp - Date.now()) / 1000);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["second", 60],
    ["minute", 60],
    ["hour", 24],
    ["day", 7],
    ["week", 4.35],
    ["month", 12],
    ["year", Infinity],
  ];

  let value = seconds;
  for (const [unit, size] of units) {
    if (Math.abs(value) < size) {
      return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(
        Math.round(value),
        unit,
      );
    }
    value /= size;
  }
  return "";
}

function label(note: NoteSummary): string {
  return note.title.trim() || "Untitled";
}

/**
 * The chip.
 *
 * A component rather than markup returned straight from `render`, so it can
 * hold a subscription: the title it shows is read live out of note storage on
 * every render, not taken from the document.
 *
 * `ctx` arrives as a prop rather than through `useCtx()`. BlockNote mounts a
 * node view in a React root of its own, and whether the app's context reaches
 * inside it is BlockNote's business rather than something a plugin should bet
 * on — closing over the `ctx` that `apply()` was handed cannot be wrong.
 * `useCell` needs no context of its own, so the subscription is unaffected.
 */
function Mention({
  ctx,
  noteId,
  fallback,
  openOnClick,
}: {
  ctx: Context;
  noteId: string;
  fallback: string;
  openOnClick: boolean;
}) {
  // Subscribed for the notification, not the value: `summaries` is the list the
  // sidebar is showing — filtered while someone is searching — but it changes
  // on every create, delete and rename, which is exactly when a mention's title
  // could have moved. The lookup itself goes to the full list.
  //
  // It lags in one case: renaming a note that the active search has filtered
  // out of the sidebar does not touch this cell, so open chips keep the old
  // title until the next list change. The sidebar has the same blind spot.
  useCell(ctx.notes.summaries);
  const note = ctx.notes.all().find((summary) => summary.id === noteId);

  const open = () => {
    if (!openOnClick) {
      return;
    }
    if (!note) {
      ctx.ui.notify("That note has been deleted.", "error");
      return;
    }
    void ctx.notes.open(noteId);
  };

  return (
    <span
      className="bn-mention"
      // A deleted note keeps its chip: the sentence it is in still reads, and
      // silently swapping in plain text would be a document edit nobody made.
      data-missing={!note}
      data-link={openOnClick && !!note}
      // Without this the caret can land inside the atom and the click is
      // swallowed by the surrounding contenteditable.
      contentEditable={false}
      title={
        note
          ? `${label(note)} — updated ${ago(note.updatedAt)}`
          : "This note no longer exists"
      }
      onClick={open}
    >
      @{note ? label(note) : fallback || "Untitled"}
    </span>
  );
}

function createMentionSpec(ctx: Context, openOnClick: boolean) {
  return createReactInlineContentSpec(
    {
      type: "mention",
      propSchema: {
        /** The note this points at — the stored source of truth. */
        noteId: { default: "" },
        /**
         * The title as it read when the mention was made.
         *
         * Only ever a fallback. The chip shows the note's current title, so a
         * rename is reflected everywhere at once; this is what is left to show
         * when the note it pointed at is gone.
         */
        label: { default: "" },
      },
      content: "none",
    },
    {
      render: ({ inlineContent }) => {
        const props = inlineContent.props as { noteId: string; label: string };

        return (
          <Mention
            ctx={ctx}
            noteId={props.noteId}
            fallback={props.label}
            openOnClick={openOnClick}
          />
        );
      },
    },
  );
}

const CSS = `
.bn-mention {
  padding: 1px 6px 1px 4px;
  border-radius: 5px;
  background: var(--accent-soft, #eaf0ff);
  color: var(--accent, #3b6cf6);
  white-space: nowrap;
  user-select: none;
}
.bn-mention[data-link="true"] { cursor: pointer; }
.bn-mention[data-link="true"]:hover { filter: brightness(0.96); }
.bn-mention[data-missing="true"] {
  background: var(--danger-soft, #fdeced);
  color: var(--danger, #d33a3a);
  cursor: default;
  text-decoration: line-through;
}
`;

export function apply(ctx: Context, config: Config = {}) {
  const trigger = (config.trigger ?? "@").slice(0, 1) || "@";
  const limit = Math.max(1, config.limit ?? 8);
  const openOnClick = config.openOnClick !== false;

  ctx.blocks.registerInline("mention", createMentionSpec(ctx, openOnClick));

  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = name;
    style.textContent = CSS;
    document.head.append(style);
    return () => style.remove();
  }, "mention styles");

  const insert = (editor: Editor, note: NoteSummary) => {
    editor.insertInlineContent([
      { type: "mention", props: { noteId: note.id, label: label(note) } },
      // A trailing space gives the caret somewhere to land after the atom.
      " ",
    ] as never);
  };

  /**
   * Turns every `@name` in the open document into a chip pointing at `note`.
   *
   * Runs before the new note is opened, so the document being edited is still
   * the one the mention was written in. Blocks are updated one at a time and
   * only when they actually contain the name, so nothing else in the document
   * is touched — an update rewrites a block's content wholesale, and rewriting
   * a block that did not need it would be an edit collaborators would see.
   */
  const link = (note: NoteSummary, name: string) => {
    const editor = ctx.editor.get();
    if (!editor) {
      return;
    }

    const needle = `${trigger}${name}`;
    const visit = (block: any) => {
      // The same rewrite reaches into table cells, because `mapInline` decides
      // what a run is. Returning the run untouched is what tells it nothing
      // changed, so a block with no mention of this name is left alone.
      const next = mapInline(block?.content, (run) => {
        let changed = false;
        const parts: unknown[] = [];

        for (const item of run as any[]) {
          const replaced =
            item?.type === "text" && typeof item.text === "string"
              ? relink(item.text, item.styles, needle, note)
              : null;
          if (replaced) {
            parts.push(...replaced);
            changed = true;
          } else {
            parts.push(item);
          }
        }

        return changed ? parts : run;
      });

      if (next !== block?.content) {
        editor.updateBlock(block.id, { content: next } as never);
      }

      for (const child of block?.children ?? []) {
        visit(child);
      }
    };

    for (const block of editor.document as unknown[]) {
      visit(block);
    }
  };

  /**
   * Offers the names this note mentions but nothing answers to.
   *
   * The palette asks for these; picking one creates the note and, through
   * `onCreated`, turns the text that asked for it into a real mention. Which
   * is the whole loop: write `@doc` while the thought is fresh, make the note
   * when you get to it, and the sentence you wrote links itself up.
   */
  ctx.notes.propose((query) => {
    const editor = ctx.editor.get();
    if (!editor) {
      return [];
    }

    const known = new Set(
      ctx.notes.all().map((note) => note.title.trim().toLowerCase()),
    );
    const needle = query.trim().toLowerCase();
    const seen = new Set<string>();
    const proposals = [];

    for (const found of unresolved(editor.document as unknown[], trigger)) {
      const key = found.toLowerCase();
      if (known.has(key) || seen.has(key) || !key.includes(needle)) {
        continue;
      }
      seen.add(key);
      proposals.push({
        title: found,
        reason: `mentioned in this note as ${trigger}${found}`,
        onCreated: (note: NoteSummary) => link(note, found),
      });
      if (proposals.length >= limit) {
        break;
      }
    }

    return proposals;
  });

  ctx.suggestions.register({
    trigger,
    title: name,
    // Ranked by the same BM25 pass the search box uses, over the same index —
    // so the order here and the order there cannot drift, and typing costs a
    // scan of an in-memory index rather than a request.
    //
    // With nothing typed yet this is every other note, newest first, which
    // makes the bare trigger a recent-notes list. Untitled notes appear there
    // and vanish as soon as a query narrows it: a note with no title is not a
    // document in the index, because there is nothing in it to match.
    getItems: (query) => {
      // The note being written in is not offered. A mention points at another
      // note, and the note you are in is not another note — and it was usually
      // near the top of the menu: the bare trigger lists newest first, and the
      // note being edited is generally the note most recently written.
      //
      // Read per query rather than closed over, because `apply` runs once and
      // the open note changes under it. Dropped before the slice, so the menu
      // still offers `limit` notes when the open one ranks among them rather
      // than one fewer.
      const open = ctx.notes.current.get()?.id;

      return ctx.notes
        .rank(query)
        .filter((note) => note.id !== open)
        .slice(0, limit)
        .map((note) => ({
          title: label(note),
          subtext: `updated ${ago(note.updatedAt)}`,
          onItemClick: (editor: Editor) => insert(editor, note),
        }));
    },
  });
}
