import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

function hasColumn(database: Database.Database, column: string): boolean {
  const columns = database.prepare(`PRAGMA table_info(notes)`).all() as { name: string }[];
  return columns.some((existing) => existing.name === column);
}

/**
 * Adds a column if it is not already there.
 *
 * SQLite has no `ADD COLUMN IF NOT EXISTS`, and this runs from two module
 * instances — the Next.js route handlers and the sync server share the file but
 * not a module registry — so it has to be idempotent rather than versioned.
 */
function addColumn(database: Database.Database, column: string, definition: string): void {
  if (!hasColumn(database, column)) {
    database.exec(`ALTER TABLE notes ADD COLUMN ${column} ${definition}`);
  }
}

/** Drops a column if it is still there. Idempotent, for the same reason. */
function dropColumn(database: Database.Database, column: string): void {
  if (hasColumn(database, column)) {
    database.exec(`ALTER TABLE notes DROP COLUMN ${column}`);
  }
}

/**
 * Drops the pre-Yjs `content` column.
 *
 * The CRDT in `ydoc` is the note; `content` outlived it only as the seed for the
 * first collaborative session of a note written before sync existed. That
 * migration is over, so the column goes.
 *
 * Guarded because it cannot be undone. A note that was never opened under sync
 * has its only copy here, and nothing on this side can convert it: building the
 * Yjs state needs the editor's schema, which is assembled from plugins in the
 * browser. Such a database keeps the column and is told why, rather than losing
 * the note quietly.
 */
function dropLegacyContent(database: Database.Database): void {
  if (!hasColumn(database, "content")) {
    return;
  }

  const stranded = database
    .prepare(`SELECT id FROM notes WHERE ydoc IS NULL AND content NOT IN ('', '[]')`)
    .all() as { id: string }[];

  if (stranded.length) {
    console.error(
      `[db] keeping the legacy "content" column: ${stranded.length} note(s) have ` +
        `no Yjs state and would lose their body — ${stranded.map((row) => row.id).join(", ")}`,
    );
    return;
  }

  dropColumn(database, "content");
}

function open(): Database.Database {
  const path = resolve(process.env.DATABASE_PATH ?? "./data/symbiotic.db");
  mkdirSync(dirname(path), { recursive: true });

  const database = new Database(path);
  // WAL keeps reads from blocking the sync server's debounced writes, and the
  // busy timeout absorbs the contention between the two handles on this file.
  database.pragma("journal_mode = WAL");
  database.pragma("busy_timeout = 5000");
  // Off by default in SQLite, and per-connection rather than per-database — so
  // it is set here, where both handles are opened, rather than once at create
  // time. Without it `note_links.src` would not cascade and deleting a note
  // would leave its outbound edges behind.
  database.pragma("foreign_keys = ON");
  database.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      id         TEXT PRIMARY KEY,
      title      TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notes_updated_at ON notes (updated_at DESC);
  `);

  // Which note points at which. A projection of the bodies, like `block_types`
  // below and recomputed on the same beat — the graph is *in* the documents,
  // and this is only the part of it that can be asked a question.
  //
  // A table rather than a column on `notes` because the question worth asking
  // runs backwards: "what points at me" is an index hit here and a scan of
  // every row's JSON there, and backlinks are the entire reason this exists.
  //
  // `src` cascades: a deleted note has no body, so it has no outbound links.
  // `dst` deliberately does not. An edge to a note that no longer exists is a
  // broken link rather than a bookkeeping error — it is what the mention chip
  // is already drawing struck through — and dropping it would erase the fact
  // that the sentence still refers to something.
  database.exec(`
    CREATE TABLE IF NOT EXISTS note_links (
      src TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
      dst TEXT NOT NULL,
      PRIMARY KEY (src, dst)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS note_links_dst ON note_links (dst);
  `);

  // The Yjs state for the note — the document itself. Null between the note
  // being created and the first client connecting to its room, which is the
  // only window in which a note has no body at all.
  addColumn(database, "ydoc", "BLOB");
  // Node types present in the document, derived from the Yjs state on every
  // write. The editor needs this before it mounts, to refuse a note whose block
  // types the current plugin set cannot render.
  addColumn(database, "block_types", "TEXT NOT NULL DEFAULT '[]'");
  // When this note's links were last extracted. Null means never, which is what
  // the backfill selects on: a note whose body predates `note_links` has edges
  // nobody has looked for, and one with genuinely no links must not look like
  // the same thing on every boot.
  addColumn(database, "links_at", "INTEGER");
  dropLegacyContent(database);
  // The body flattened to text, for `WHERE plaintext LIKE ?`. Searching is a
  // BM25 index over titles in the browser now, so nothing reads it.
  //
  // Dropped unconditionally, where `content` above could not be: this was a
  // projection of the Yjs state rather than a copy of anything, and that state
  // is still in `ydoc`. Nothing here is unrecoverable — it is recomputed by
  // walking the document, which is how it got written in the first place.
  dropColumn(database, "plaintext");

  return database;
}

// Cached on globalThis for two reasons: Next.js dev re-evaluates modules on hot
// reload, and `next build` imports every route in parallel workers. Opening
// lazily (rather than at import time) keeps the build from touching SQLite at
// all, which is what otherwise produced SQLITE_BUSY during page-data collection.
const globalForDb = globalThis as unknown as { db?: Database.Database };

export function getDb(): Database.Database {
  globalForDb.db ??= open();
  return globalForDb.db;
}
