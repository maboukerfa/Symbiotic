"use client";

import { Slot, useCell, useCtx } from "@/kernel";

import { deleteNote } from "./delete-note";

export default function Sidebar() {
  const ctx = useCtx();
  const summaries = useCell(ctx.notes.summaries);
  const current = useCell(ctx.notes.current);
  const query = useCell(ctx.notes.query);

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <button
          className="primary"
          onClick={() => void ctx.notes.createAndOpen()}
        >
          New note
        </button>
      </div>

      <input
        className="search"
        placeholder="Search notes…"
        value={query}
        onChange={(event) => ctx.notes.setQuery(event.target.value)}
      />

      <Slot name="sidebar.top" />

      <nav className="note-list">
        {summaries.length === 0 ? (
          <p className="muted empty">{query ? "No matches." : "No notes yet."}</p>
        ) : (
          summaries.map((note) => {
            const title = note.title.trim();
            return (
              // The row is the highlight and the layout; the title and the ✕
              // sit inside it as siblings, because a button cannot be nested
              // inside a button — which the whole row used to be.
              <div
                key={note.id}
                className="note-row"
                data-active={note.id === current?.id}
              >
                <button
                  // Titles only, and that is now the whole of what search reads
                  // too. The body is a CRDT being written continuously, so
                  // anything drawn from it here would be stale between
                  // keystrokes unless this list re-fetched itself as you type.
                  className="note-item"
                  data-untitled={!title}
                  title={title || undefined}
                  onClick={() => void ctx.notes.open(note.id)}
                >
                  {title || "Untitled"}
                </button>
                <button
                  className="note-delete"
                  // Named rather than just "Delete": read down the list one
                  // row at a time, an unqualified label is the same word over
                  // and over with nothing to tell the rows apart.
                  aria-label={`Delete ${title || "Untitled"}`}
                  title="Delete note"
                  onClick={() => void deleteNote(ctx, note)}
                >
                  ✕
                </button>
              </div>
            );
          })
        )}
      </nav>

      <Slot name="sidebar.bottom" />
    </aside>
  );
}
