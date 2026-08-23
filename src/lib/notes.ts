import { randomUUID } from "node:crypto";

import { getDb } from "./db";

/**
 * A note as a list sees it.
 *
 * Deliberately free of anything derived from the body. The document is a Yjs
 * doc synced over a WebSocket, so it changes continuously — and a summary that
 * borrowed a label or an excerpt from it would be stale a keystroke later,
 * which is what used to make the sidebar re-fetch this list while you typed.
 * Everything here changes only on a rename, a create, or a delete.
 */
export type NoteSummary = {
  id: string;
  /** What the user typed in the title field. Empty until they type something. */
  title: string;
  updatedAt: number;
};

export type Note = NoteSummary & {
  /**
   * Node types the document contains, derived from the Yjs state by the sync
   * server. The editor compares these against the schema its plugins assembled
   * and refuses to mount when something is missing, so an incomplete plugin set
   * cannot quietly mangle a shared document.
   */
  blockTypes: string[];
};

type Row = {
  id: string;
  title: string;
  updated_at: number;
};

type FullRow = Row & {
  block_types: string;
};

function toSummary(row: Row): NoteSummary {
  return { id: row.id, title: row.title, updatedAt: row.updated_at };
}

/**
 * Parses a JSON column, falling back rather than throwing.
 *
 * A malformed row must not take down the note list: the body is recoverable
 * from the Yjs state, and an empty type list only costs the editor its
 * missing-block-types check for that note.
 */
function parseArray(json: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Every note, newest first.
 *
 * Unfiltered, and there is no longer a parameter to filter it by. Searching is
 * the browser's: it holds a BM25 index over these titles, so a query is ranked
 * where it is typed rather than sent here to be matched a second time — and a
 * `LIKE` here could only have disagreed with the ranking there.
 */
export function listNotes(): NoteSummary[] {
  const rows = getDb()
    .prepare(
      `SELECT id, title, updated_at FROM notes
       ORDER BY updated_at DESC`,
    )
    .all() as Row[];

  return rows.map(toSummary);
}

export function getNote(id: string): Note | null {
  // The body is not here and cannot be: it is Yjs state, and the client reads
  // it by connecting to the note's room. This is the metadata the editor needs
  // before it can decide whether to mount at all.
  const row = getDb()
    .prepare(`SELECT id, title, updated_at, block_types FROM notes WHERE id = ?`)
    .get(id) as FullRow | undefined;

  if (!row) {
    return null;
  }

  return {
    ...toSummary(row),
    blockTypes: parseArray(row.block_types) as string[],
  };
}

export function createNote(): Note {
  const id = randomUUID();
  const now = Date.now();

  // No body is written. The note has none until a client connects to its room
  // and the sync server persists the first Yjs update.
  getDb()
    .prepare(
      `INSERT INTO notes (id, title, created_at, updated_at)
       VALUES (?, '', ?, ?)`,
    )
    .run(id, now, now);

  return { id, title: "", updatedAt: now, blockTypes: [] };
}

/**
 * Writes the title.
 *
 * The body no longer passes through here — it lives in the Yjs document and
 * reaches SQLite over the WebSocket, written by the sync server. A title is
 * authored metadata rather than document content, so it stays an ordinary
 * request: it is a single low-frequency write with no concurrent editing to
 * merge, which is exactly the case a CRDT buys nothing for.
 */
export function renameNote(id: string, title: string): NoteSummary | null {
  const result = getDb()
    .prepare(`UPDATE notes SET title = ?, updated_at = ? WHERE id = ?`)
    .run(title, Date.now(), id);

  if (result.changes === 0) {
    return null;
  }

  const row = getDb()
    .prepare(`SELECT id, title, updated_at FROM notes WHERE id = ?`)
    .get(id) as Row;

  return toSummary(row);
}

/** One note pointing at another. */
export type NoteLink = {
  from: string;
  to: string;
};

/**
 * Every edge there is.
 *
 * The whole graph in one response, because every consumer wants it whole: a
 * backlinks strip needs the reverse of it and a graph view needs all of it, over
 * a note count that already fits in the list the browser holds in full.
 * Paginating a few hundred pairs of ids would be machinery for a problem this
 * app does not have.
 *
 * Written by the sync server, which is the only side that decodes a body — see
 * `persist` in `server/persistence.ts`. Edges to deleted notes are included:
 * resolving an id to a title is the caller's job and it holds the note list to
 * do it with, so a dangling edge is something it can draw as broken rather than
 * something filtered out here on its behalf.
 */
export function listLinks(): NoteLink[] {
  const rows = getDb().prepare(`SELECT src, dst FROM note_links`).all() as {
    src: string;
    dst: string;
  }[];

  return rows.map((row) => ({ from: row.src, to: row.dst }));
}

export function deleteNote(id: string): boolean {
  return getDb().prepare(`DELETE FROM notes WHERE id = ?`).run(id).changes > 0;
}
