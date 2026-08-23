"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useCell, useCtx } from "@/kernel";
import type { Note } from "@/kernel";

/** How often the relative timestamp re-renders so it does not go stale. */
const TICK_MS = 30_000;

const DIVISIONS: { unit: Intl.RelativeTimeFormatUnit; ms: number }[] = [
  { unit: "year", ms: 31_557_600_000 },
  { unit: "month", ms: 2_629_800_000 },
  { unit: "week", ms: 604_800_000 },
  { unit: "day", ms: 86_400_000 },
  { unit: "hour", ms: 3_600_000 },
  { unit: "minute", ms: 60_000 },
];

/** "2 minutes ago", "yesterday", "just now". */
function relative(timestamp: number): string {
  const diff = timestamp - Date.now();
  const distance = Math.abs(diff);

  if (distance < 45_000) {
    return "just now";
  }

  const division = DIVISIONS.find((entry) => distance >= entry.ms) ?? DIVISIONS[DIVISIONS.length - 1];
  // `numeric: "auto"` is what produces "yesterday" rather than "1 day ago".
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(
    Math.round(diff / division.ms),
    division.unit,
  );
}

function absolute(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "full",
    timeStyle: "short",
  }).format(new Date(timestamp));
}

/**
 * When the note was last written, relative — with the exact date on hover.
 *
 * The timestamp comes from the document, not from the `note` prop and not from
 * the note list. The prop is written once when the note opens and never moves;
 * the list no longer refreshes as you type, precisely so the sidebar stops
 * re-fetching itself between keystrokes. What is left is the Y.Doc, and it is
 * the better source anyway: an update on it — yours, or one merged from someone
 * else — is the sync server being about to persist, within its debounce.
 */
function UpdatedAt({ note }: { note: Note }) {
  const ctx = useCtx();
  const room = useCell(ctx.sync.room);

  // A ref, not state: this moves on every keystroke, and re-rendering that
  // often to redraw a phrase that changes once a minute is pure waste. The tick
  // below is what actually repaints it.
  const updatedAt = useRef(note.updatedAt);
  // Re-render on a timer so "just now" becomes "2 minutes ago" on its own.
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!room || room.noteId !== note.id) {
      return;
    }
    const onUpdate = () => {
      updatedAt.current = Date.now();
    };
    room.doc.on("update", onUpdate);
    return () => {
      room.doc.off("update", onUpdate);
    };
  }, [room, note.id]);

  // A rename publishes the note's new summary, carrying the server's own time —
  // worth taking over the local guess, and worth a repaint, because it is the
  // one write that moves this without touching the document.
  useEffect(() => {
    // Wrapped rather than returned directly: ctx.on's disposer returns a
    // boolean, and React's cleanup type wants void.
    const dispose = ctx.on("notes/changed", (summaries) => {
      const summary = summaries.find((entry) => entry.id === note.id);
      if (summary && summary.updatedAt > updatedAt.current) {
        updatedAt.current = summary.updatedAt;
        setTick((value) => value + 1);
      }
    });
    return () => {
      dispose();
    };
  }, [ctx, note.id]);

  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  return (
    // The tooltip sits on the whole line, not just the time expression, so
    // hovering anywhere on it reveals the exact date.
    <span className="note-updated" title={absolute(updatedAt.current)}>
      Last update:{" "}
      <time dateTime={new Date(updatedAt.current).toISOString()}>
        {relative(updatedAt.current)}
      </time>
    </span>
  );
}

/**
 * The note's title, edited on its own rather than as the document's first line.
 *
 * It maps directly to the `title` column: what you type here is what is stored,
 * and the body is left alone. An empty title is a real state, and the sidebar
 * shows such a note as "Untitled" rather than borrowing a line of the body —
 * a borrowed label would change as the document does, which is the whole reason
 * the list used to re-fetch itself while you typed.
 */
export default function NoteTitle({ note }: { note: Note }) {
  const ctx = useCtx();
  // The component is keyed by note id upstream, so this initialises per note.
  const [value, setValue] = useState(note.title);

  /** What has been typed but not yet written. Null when there is nothing owed. */
  const pending = useRef<string | null>(null);

  /**
   * Writes the typed title, if there is one owed.
   *
   * Deliberately not debounced. A title is read in the sidebar and in search,
   * and half a title is neither — so it is written when it is finished, which
   * the user signals by pressing Enter or leaving the field. Typing "Quarterly
   * planning" used to be sixteen renames, fifteen of them of a prefix nobody
   * meant.
   *
   * Stable across renders, so the effect below registers once: `ctx` never
   * changes and `note.id` cannot, since the component is keyed by it.
   */
  const commit = useCallback(async () => {
    const title = pending.current;
    if (title === null) {
      return;
    }
    // Cleared before the request, not after: pressing Enter commits and then
    // moves focus, and the blur that follows must not send the same title
    // twice. It is put back only if the write did not happen.
    pending.current = null;

    try {
      if (!(await ctx.notes.rename(note.id, title))) {
        // Vetoed by a `note/before-rename` listener. Keeping it means the next
        // commit — leaving the field again, or closing the tab — retries.
        pending.current = title;
      }
    } catch (error) {
      pending.current = title;
      ctx.ui.notify(
        `Could not save the title: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  }, [ctx, note.id]);

  // The two ways to leave the field that fire no blur: closing the tab, and
  // opening another note while the caret is still in the title. The body needs
  // no equivalent — it is a Yjs document, local before it is remote — but a
  // title is an ordinary write, so one typed and abandoned would be lost.
  useEffect(() => {
    const onPageHide = () => void commit();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      void commit();
    };
  }, [commit]);

  return (
    <div className="note-title-row">
      <input
        className="note-title-input"
        value={value}
        placeholder="Untitled"
        spellCheck={false}
        aria-label="Note title"
        onChange={(event) => {
          // Typing only records. Nothing is written until the title is
          // finished — see `commit`.
          setValue(event.target.value);
          pending.current = event.target.value;
        }}
        onBlur={() => void commit()}
        onKeyDown={(event) => {
          // Enter and Down both continue into the body, so the title behaves
          // like the first line of the document even though it is not one.
          // Committing here rather than leaving it to the blur that follows
          // makes the keystroke itself what saved the title.
          if (event.key === "Enter" || event.key === "ArrowDown") {
            event.preventDefault();
            void commit();
            ctx.editor.get()?.focus();
          }
        }}
      />
      <UpdatedAt note={note} />
    </div>
  );
}
