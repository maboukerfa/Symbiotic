"use client";

import { useEffect, useState } from "react";

import { useCell, useCtx, useRegistry } from "@/kernel";
import type { NoteProposal } from "@/kernel";

/**
 * Search, as a palette.
 *
 * The same shape as the command palette — an overlay, one input, a list you
 * walk with the arrows — because it is the same gesture: say what you want,
 * take the first thing that looks right, and be gone. The sidebar's box is the
 * surface for browsing a search; this is the one for jumping.
 *
 * It runs the app's search rather than one of its own. `ctx.notes.query` is
 * what the ranked list comes out of, so the rows here are the rows in the
 * sidebar, ranked by the same BM25 pass over the same titles — a palette
 * holding its own results would have meant a second index read and two answers
 * to the same question. The one row it drops is the note already open, which is
 * the only thing here that is not somewhere to go.
 */
/**
 * A row: a note to go to, or a note to make.
 *
 * One list rather than two, because the arrows have to walk it as one — a
 * selection that skipped from the notes to the create row by a different key
 * would be a second thing to learn for no reason.
 */
type Row =
  | { kind: "note"; id: string; title: string }
  | { kind: "create"; title: string; reason?: string; proposal?: NoteProposal };

export default function NoteSearch({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const ctx = useCtx();
  const summaries = useCell(ctx.notes.summaries);
  const current = useCell(ctx.notes.current);
  const query = useCell(ctx.notes.query);
  const [index, setIndex] = useState(0);

  // The note you are already in is not somewhere to go. It is dropped here
  // rather than in the search itself, because the sidebar's list is built from
  // the same cell and wants it — that is the row it draws as active.
  const results = summaries.filter((note) => note.id !== current?.id);

  const sources = useRegistry(ctx.notes.proposals);
  const [proposals, setProposals] = useState<readonly NoteProposal[]>([]);

  // Asked again on every keystroke: a proposal is a function of the query, and
  // the sources are the things that know what that means for them.
  useEffect(() => {
    if (!open) {
      setProposals([]);
      return;
    }

    let live = true;
    void Promise.all(sources.map((source) => source(query)))
      .then((lists) => {
        if (!live) {
          // The query moved on while a source was thinking.
          return;
        }
        const seen = new Set(
          summaries.map((note) => note.title.trim().toLowerCase()),
        );
        const kept: NoteProposal[] = [];
        for (const proposal of lists.flat()) {
          const key = proposal.title.trim().toLowerCase();
          // A proposal for a note that exists is not a proposal — and two
          // sources proposing the same name is one row, not two. Dropped here
          // so a source can be naive about both.
          if (!key || seen.has(key)) {
            continue;
          }
          seen.add(key);
          kept.push(proposal);
        }
        setProposals(kept);
      })
      .catch((error: unknown) => ctx.logger("notes").warn(error));

    return () => {
      live = false;
    };
  }, [open, query, sources, summaries, ctx]);

  // Borrowing the app's query means handing it back: opening starts a fresh
  // search, and closing puts the note list back rather than leaving it filtered
  // by a palette that is no longer on screen.
  useEffect(() => {
    if (!open) {
      return;
    }
    ctx.notes.setQuery("");
    setIndex(0);
    return () => ctx.notes.setQuery("");
  }, [open, ctx]);

  if (!open) {
    return null;
  }

  const typed = query.trim();
  // The last resort: make a note called exactly what was typed. Left out when
  // a note already goes by that name — the row above it is that note, and two
  // notes with one name is a worse answer than the one you were given.
  const nameTaken = summaries.some(
    (note) => note.title.trim().toLowerCase() === typed.toLowerCase(),
  );
  const proposed = proposals.some(
    (proposal) => proposal.title.trim().toLowerCase() === typed.toLowerCase(),
  );

  const rows: Row[] = [
    ...proposals.map(
      (proposal): Row => ({
        kind: "create",
        title: proposal.title,
        reason: proposal.reason,
        proposal,
      }),
    ),
    ...results.map((note): Row => ({ kind: "note", id: note.id, title: note.title })),
    ...(typed && !nameTaken && !proposed
      ? [{ kind: "create" as const, title: typed }]
      : []),
  ];

  const run = (row: Row) => {
    onClose();

    if (row.kind === "note") {
      void ctx.notes.open(row.id);
      return;
    }

    void (async () => {
      const note = await ctx.notes.createNamed(row.title);
      // Before opening: a proposal that came out of the open document has to
      // edit that document, and opening would unmount the editor holding it.
      await row.proposal?.onCreated?.(note);
      await ctx.notes.open(note.id);
    })().catch((error: unknown) => {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    });
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="palette" onClick={(event) => event.stopPropagation()}>
        <input
          autoFocus
          className="palette-input"
          placeholder="Search notes…"
          value={query}
          onChange={(event) => {
            ctx.notes.setQuery(event.target.value);
            // The order changes with every keystroke — it is a ranking, not a
            // filter — so the selection returns to the best match rather than
            // staying on a row that has moved.
            setIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setIndex((position) => Math.min(position + 1, rows.length - 1));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setIndex((position) => Math.max(position - 1, 0));
            } else if (event.key === "Enter" && rows[index]) {
              event.preventDefault();
              run(rows[index]);
            } else if (event.key === "Escape") {
              onClose();
            }
          }}
        />

        <ul className="palette-list">
          {rows.length === 0 ? (
            <li className="muted palette-empty">
              {query
                ? "No matches."
                : summaries.length
                  ? "No other notes."
                  : "No notes yet."}
            </li>
          ) : (
            rows.map((row, position) => (
              <li key={row.kind === "note" ? row.id : `create:${row.title}`}>
                <button
                  className="palette-item"
                  data-active={position === index}
                  data-untitled={row.kind === "note" && !row.title.trim()}
                  data-create={row.kind === "create"}
                  onMouseEnter={() => setIndex(position)}
                  onClick={() => run(row)}
                >
                  <span className="note-label">
                    {row.kind === "create" ? (
                      <>
                        {/* Marked as a different kind of row, not dressed up as
                            a note: it does not exist yet, and the list it sits
                            in is otherwise entirely things that do. */}
                        <span className="palette-create-mark" aria-hidden="true">
                          +
                        </span>
                        Create “{row.title}”
                      </>
                    ) : (
                      row.title.trim() || "Untitled"
                    )}
                  </span>
                  {row.kind === "create" && row.reason ? (
                    <span className="note-excerpt">{row.reason}</span>
                  ) : null}
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}
