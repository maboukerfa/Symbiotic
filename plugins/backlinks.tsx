/**
 * What links here.
 *
 * A strip under the editor listing the notes that mention the one you are
 * reading. The other half of `mention.tsx`: that plugin writes an edge into a
 * document, this one reads every edge pointing the other way.
 *
 * The seam it demonstrates is `ctx.links`, and why that had to be a service
 * rather than a plugin's own bookkeeping. "What does this note link to" is a
 * question about the open document, and any plugin can answer it from
 * `ctx.editor` — `outbound` below could be derived here and is only taken from
 * the service so both directions agree. "What links *to* this note" is a
 * question about documents this browser has never held: the bodies are Yjs
 * state, fetched one at a time when opened, so the answer has to come from the
 * side that sees all of them. The sync server extracts the edges as it persists
 * each document, on the walk it was already doing for `block_types`.
 *
 * One thing it deliberately does not show: the sentence around each mention.
 * Real backlink panels quote it, and that is a genuinely better panel — but the
 * text lives in a document this side of the app does not have, so it would mean
 * another projection on the server rather than another map here.
 */

import { useState } from "react";
import { useCell, useCtx } from "@/kernel";
import type { Context, NoteSummary } from "@/kernel";

export const name = "backlinks";
export const inject = ["ui", "notes", "links"];

type Config = {
  /** Also list the notes this one points at. Defaults to false. */
  showOutbound?: boolean;
};

export const settings = {
  showOutbound: {
    type: "boolean",
    label: "Also show outgoing links",
    description: "Lists the notes this one mentions, beside the ones mentioning it.",
    default: false,
  },
} as const;

function label(note: NoteSummary): string {
  return note.title.trim() || "Untitled";
}

/** Newest first, the order everything else in the app lists notes in. */
function byRecency(a: NoteSummary, b: NoteSummary): number {
  return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

const VISIBLE = 10;

function Links({ config }: { config: Config }) {
  const ctx = useCtx();
  const current = useCell(ctx.notes.current);
  // Subscribed for the notification rather than the value, twice over. `edges`
  // changes when the graph is re-read; `summaries` changes on every create,
  // rename and delete, which is when a row's *title* could have moved. Both
  // lookups go to the full note list, not to the filtered one on screen.
  useCell(ctx.links.edges);
  useCell(ctx.notes.summaries);

  const [inboundExpanded, setInboundExpanded] = useState(false);

  if (!current) {
    return null;
  }

  const notes = ctx.notes.all();
  const find = (id: string) => notes.find((note) => note.id === id);

  // A source that no longer exists cannot be listed — there is nothing to open
  // and nothing to call it. Deleting a note cascades its edges away, so this
  // only catches the window before the graph is re-read.
  const inbound = ctx.links
    .backlinks(current.id)
    .map(find)
    .filter((note): note is NoteSummary => !!note)
    .sort(byRecency);

  // Outbound is the opposite case: a *missing* target is the interesting one,
  // because the sentence in this document still refers to it. Kept, and drawn
  // broken, the way the mention chip keeps it.
  const outbound = config.showOutbound
    ? ctx.links.outbound(current.id).map((id) => ({ id, note: find(id) }))
    : [];

  // An unlinked note draws nothing. Most notes have no mentions most of the
  // time, so a line saying so would be permanent furniture under the document —
  // and it is the wrong kind of permanent: it reports the absence of something
  // you did not ask about, directly beneath the thing you are writing.
  //
  // Nothing is lost by staying quiet. The strip is not a control you could fail
  // to find — it appears when there is something in it, which is the only time
  // it has anything to say.
  if (!inbound.length && !outbound.length) {
    return null;
  }

  const open = (id: string) => void ctx.notes.open(id);

  return (
    <div className="bn-backlinks">
      {inbound.length > 0 && (
        <section>
          <h3>
            Linked mentions <span className="bn-backlinks-count">{inbound.length}</span>
          </h3>
          <ul>
            {inbound.slice(0, inboundExpanded ? inbound.length : VISIBLE).map((note) => (
              <li key={note.id}>
                <button type="button" onClick={() => open(note.id)}>
                  {label(note)}
                </button>
              </li>
            ))}
            {inbound.length > VISIBLE && (
              <li>
                <button
                  type="button"
                  className="bn-backlinks-more"
                  onClick={() => setInboundExpanded((v) => !v)}
                >
                  {inboundExpanded
                    ? "Show less"
                    : `+${inbound.length - VISIBLE}`}
                </button>
              </li>
            )}
          </ul>
        </section>
      )}

      {outbound.length > 0 && (
        <section>
          <h3>
            Links from here <span className="bn-backlinks-count">{outbound.length}</span>
          </h3>
          <ul>
            {outbound.map(({ id, note }) => (
              <li key={id}>
                <button
                  type="button"
                  data-missing={!note}
                  disabled={!note}
                  onClick={() => note && open(id)}
                >
                  {note ? label(note) : "Deleted note"}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

const CSS = `
.bn-backlinks {
  /* No width of its own: the slot renders inside .editor-pane, which is
     already the column the document sits in. */
  margin-top: 24px;
  padding: 14px 0 8px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.bn-backlinks h3 {
  margin: 0 0 7px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-muted, #6b7280);
}
.bn-backlinks-count {
  display: inline-block;
  min-width: 16px;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--accent-soft, #eaf0ff);
  color: var(--accent, #3b6cf6);
  font-size: 10px;
  letter-spacing: 0;
}
.bn-backlinks ul {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.bn-backlinks button {
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius, 6px);
  background: var(--bg-raised, transparent);
  color: inherit;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.bn-backlinks button:hover:not([disabled]) {
  border-color: var(--accent, #3b6cf6);
  color: var(--accent, #3b6cf6);
}
.bn-backlinks button[data-missing="true"] {
  color: var(--danger, #d33a3a);
  text-decoration: line-through;
  cursor: default;
}
.bn-backlinks .bn-backlinks-more {
  color: var(--accent, #3b6cf6);
  border-style: dashed;
}
`;

export function apply(ctx: Context, config: Config = {}) {
  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = name;
    style.textContent = CSS;
    document.head.append(style);
    return () => style.remove();
  }, "backlinks styles");

  ctx.ui.slot("editor.below", () => <Links config={config} />);
}
