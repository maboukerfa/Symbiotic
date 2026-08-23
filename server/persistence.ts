/**
 * Where a synced document lands.
 *
 * The Yjs state is the note now, so this is the only writer of a note's body.
 * It stores the encoded CRDT state verbatim and, on the same beat, refreshes
 * the projections the rest of the app reads without Yjs: `block_types`, for the
 * editor's check that the loaded plugins can render everything the document
 * contains, and `note_links`, for the question of what points at what.
 *
 * Both are free. Decoding the state to ProseMirror JSON is the expensive part
 * and it was already happening here — `documentFacts` collects the two in a
 * single walk of the tree that comes out of it.
 *
 * The body itself is never rendered from here. Nothing in the UI draws from it
 * except the editor — not even search, which is an index over titles in the
 * browser — and that is what lets the note list sit still while you type.
 */

import type { Database } from "better-sqlite3";
import { yXmlFragmentToProsemirrorJSON } from "y-prosemirror";
import * as Y from "yjs";

import { documentFacts } from "../src/lib/blocks.ts";
import { getDb } from "../src/lib/db.ts";

/**
 * The XML fragment BlockNote binds its ProseMirror document to. The client
 * passes the same name to `withCollaboration`; the two must agree or each side
 * edits a document the other cannot see.
 */
export const FRAGMENT = "blocknote";

/**
 * Reads the stored state for a note.
 *
 * @returns the encoded Yjs update, or null both when the note has never been
 *   synced and when it does not exist. Telling those apart is `noteExists`'s
 *   job — a room for a deleted note should not be created at all.
 */
export function loadUpdate(noteId: string): Uint8Array | null {
  const row = getDb().prepare(`SELECT ydoc FROM notes WHERE id = ?`).get(noteId) as
    | { ydoc: Buffer | null }
    | undefined;

  return row?.ydoc ? new Uint8Array(row.ydoc) : null;
}

export function noteExists(noteId: string): boolean {
  return getDb().prepare(`SELECT 1 FROM notes WHERE id = ?`).get(noteId) !== undefined;
}

/**
 * Writes the document and its projection.
 *
 * The whole state is re-encoded rather than appended to: `encodeStateAsUpdate`
 * returns a merged update with garbage-collected tombstones, which keeps the
 * stored blob from growing without bound over a long editing session.
 *
 * @returns false when the note was deleted while the room was still open, so
 *   the caller can tear it down instead of resurrecting a removed row.
 */
export function persist(noteId: string, doc: Y.Doc): boolean {
  const state = Buffer.from(Y.encodeStateAsUpdate(doc));
  const facts = documentFacts(
    yXmlFragmentToProsemirrorJSON(doc.getXmlFragment(FRAGMENT)),
  );

  return write(noteId, state, facts.types, facts.links);
}

/**
 * Replaces one note's outbound edges.
 *
 * Delete-then-insert rather than a diff: a document's links are derived from it
 * wholesale on every write, so the set that arrives *is* the answer, and working
 * out which of three rows changed would cost more than replacing them.
 *
 * Self-links are dropped. A note that mentions itself is a loop in the graph and
 * a note listed among its own backlinks — neither of which anything would draw —
 * and the `@` menu no longer offers the note being written in, so the only ones
 * left are historical.
 *
 * Lives here rather than beside the note queries because this side owns the
 * write: the edges come out of a document, and a document is only ever decoded
 * here. `src/lib/notes.ts` reads them back.
 */
function writeLinks(db: Database, noteId: string, targets: readonly string[]): void {
  db.prepare(`DELETE FROM note_links WHERE src = ?`).run(noteId);

  if (!targets.length) {
    return;
  }

  const insert = db.prepare(`INSERT OR IGNORE INTO note_links (src, dst) VALUES (?, ?)`);
  for (const target of targets) {
    if (target !== noteId) {
      insert.run(noteId, target);
    }
  }
}

/**
 * The row and its projections, in one transaction.
 *
 * Together or not at all: the edges are only true of the body stored beside
 * them, and a crash between the two writes would leave a note linking to what
 * it used to link to. The `UPDATE` goes first so a note deleted mid-session
 * fails on its own row rather than on a foreign key.
 */
function write(
  noteId: string,
  state: Buffer,
  types: string[],
  links: string[],
): boolean {
  const db = getDb();
  const now = Date.now();

  return db.transaction(() => {
    const result = db
      .prepare(
        `UPDATE notes SET ydoc = ?, block_types = ?, updated_at = ?, links_at = ?
         WHERE id = ?`,
      )
      .run(state, JSON.stringify(types), now, now, noteId);

    if (result.changes === 0) {
      return false;
    }

    writeLinks(db, noteId, links);
    return true;
  })();
}

/**
 * Extracts links from every note whose body has never been scanned for them.
 *
 * `persist` records edges as documents are written, which covers every note
 * from here on and none of the ones already sitting in the database — a note
 * nobody edits again would stay out of the graph forever. So the bodies are
 * walked once, at startup, for the rows `links_at` says were never looked at.
 *
 * Cheap to be wrong about: this is a projection, recoverable by walking the
 * documents, which is how it got written in the first place. Deleting every
 * row of `note_links` and clearing `links_at` re-runs it from scratch.
 *
 * @returns how many notes were scanned, which is zero on every boot after the
 *   first.
 */
export function backfillLinks(): number {
  const db = getDb();
  const rows = db
    .prepare(`SELECT id, ydoc FROM notes WHERE ydoc IS NOT NULL AND links_at IS NULL`)
    .all() as { id: string; ydoc: Buffer }[];

  let scanned = 0;
  for (const row of rows) {
    try {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, new Uint8Array(row.ydoc));
      const facts = documentFacts(
        yXmlFragmentToProsemirrorJSON(doc.getXmlFragment(FRAGMENT)),
      );
      doc.destroy();

      db.transaction(() => {
        writeLinks(db, row.id, facts.links);
        db.prepare(`UPDATE notes SET links_at = ? WHERE id = ?`).run(Date.now(), row.id);
      })();
      scanned += 1;
    } catch (error) {
      // One unreadable document must not stop the rest. It keeps a null
      // `links_at` and is retried on the next boot; until then it is a note
      // with no outbound edges, which is what it looked like before this ran.
      console.error(`[links] could not scan ${row.id}:`, error);
    }
  }

  return scanned;
}
