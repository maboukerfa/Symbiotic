import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db";
import { createNote, deleteNote, getNote, listNotes, renameNote } from "@/lib/notes";

/**
 * The notes table against a real SQLite file in a temp directory.
 *
 * `open()` reads `DATABASE_PATH` on every call, but `getDb()` caches the handle
 * on `globalThis` — Next.js re-evaluates modules on hot reload, and the cache is
 * what stops that from opening a second connection. So each test clears the
 * cache as well as pointing the env var somewhere new, or it would keep talking
 * to the previous test's database.
 */

const globalForDb = globalThis as { db?: Database.Database };

let dir: string;
let path: string;

function forgetConnection(): void {
  globalForDb.db?.close();
  delete globalForDb.db;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "symbiotic-db-"));
  path = join(dir, "notes.db");
  process.env.DATABASE_PATH = path;
  forgetConnection();
});

afterEach(() => {
  forgetConnection();
  delete process.env.DATABASE_PATH;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Opens the file directly, to set up or inspect state behind the app's back. */
function raw(): Database.Database {
  return new Database(path);
}

function columns(database: Database.Database): string[] {
  return (database.prepare("PRAGMA table_info(notes)").all() as { name: string }[]).map(
    (column) => column.name,
  );
}

describe("schema", () => {
  it("creates the notes table and its index", () => {
    expect(columns(getDb())).toEqual(
      expect.arrayContaining(["id", "title", "created_at", "updated_at"]),
    );
  });

  it("adds the columns the sync server writes", () => {
    expect(columns(getDb())).toEqual(
      expect.arrayContaining(["ydoc", "block_types", "links_at"]),
    );
  });

  it("creates note_links", () => {
    const tables = getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];

    expect(tables.map((table) => table.name)).toContain("note_links");
  });

  it("turns foreign keys on, which is per-connection rather than per-database", () => {
    // Without it `note_links.src` would not cascade, and deleting a note would
    // leave its outbound edges behind.
    expect(getDb().pragma("foreign_keys", { simple: true })).toBe(1);
  });

  it("is idempotent, because two module instances open the same file", () => {
    getDb();
    forgetConnection();

    expect(() => getDb()).not.toThrow();
    expect(columns(getDb())).toEqual(expect.arrayContaining(["ydoc", "links_at"]));
  });

  it("creates the parent directory when it is not there", () => {
    process.env.DATABASE_PATH = join(dir, "nested", "deeper", "notes.db");
    forgetConnection();

    expect(() => getDb()).not.toThrow();
  });
});

describe("migrations", () => {
  /** A database as it was before `ydoc` existed: bodies in a `content` column. */
  function legacy(rows: { id: string; content: string; ydoc: Buffer | null }[]): void {
    const database = raw();
    database.exec(`
      CREATE TABLE notes (
        id         TEXT PRIMARY KEY,
        title      TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        content    TEXT NOT NULL DEFAULT '',
        plaintext  TEXT NOT NULL DEFAULT '',
        ydoc       BLOB
      );
    `);
    const insert = database.prepare(
      "INSERT INTO notes (id, title, created_at, updated_at, content, ydoc) VALUES (?, '', 0, 0, ?, ?)",
    );
    for (const row of rows) {
      insert.run(row.id, row.content, row.ydoc);
    }
    database.close();
  }

  it("drops the pre-Yjs content column once nothing depends on it", () => {
    legacy([{ id: "migrated", content: "[]", ydoc: Buffer.from([1, 2, 3]) }]);

    expect(columns(getDb())).not.toContain("content");
  });

  it("keeps the content column when a note would lose its body", () => {
    // Such a note's only copy is that column, and nothing on this side can
    // convert it — building the Yjs state needs the editor's schema, which is
    // assembled from plugins in the browser.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    legacy([{ id: "stranded", content: '[{"type":"paragraph"}]', ydoc: null }]);

    expect(columns(getDb())).toContain("content");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("stranded"));
  });

  it("does not count an empty body as stranded", () => {
    legacy([
      { id: "empty", content: "", ydoc: null },
      { id: "empty-array", content: "[]", ydoc: null },
    ]);

    expect(columns(getDb())).not.toContain("content");
  });

  it("drops plaintext unconditionally, since it was only ever a projection", () => {
    legacy([{ id: "stranded", content: '[{"type":"paragraph"}]', ydoc: null }]);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const present = columns(getDb());
    expect(present).not.toContain("plaintext");
    // Even in the database that had to keep `content`.
    expect(present).toContain("content");
  });
});

describe("createNote", () => {
  it("returns a note with an id, an empty title and no block types", () => {
    const note = createNote();

    expect(note.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(note.title).toBe("");
    expect(note.blockTypes).toEqual([]);
  });

  it("writes no body, because there is none until a client connects", () => {
    const note = createNote();
    const row = getDb().prepare("SELECT ydoc FROM notes WHERE id = ?").get(note.id) as {
      ydoc: Buffer | null;
    };

    expect(row.ydoc).toBeNull();
  });

  it("gives every note a distinct id", () => {
    expect(new Set([createNote().id, createNote().id, createNote().id]).size).toBe(3);
  });
});

describe("listNotes", () => {
  it("is empty to begin with", () => {
    expect(listNotes()).toEqual([]);
  });

  it("returns every note, newest first", () => {
    const first = createNote();
    const second = createNote();
    getDb().prepare("UPDATE notes SET updated_at = ? WHERE id = ?").run(1_000, first.id);
    getDb().prepare("UPDATE notes SET updated_at = ? WHERE id = ?").run(2_000, second.id);

    expect(listNotes().map((note) => note.id)).toEqual([second.id, first.id]);
  });

  it("returns summaries with no body-derived fields", () => {
    createNote();
    expect(Object.keys(listNotes()[0]).sort()).toEqual(["id", "title", "updatedAt"]);
  });
});

describe("getNote", () => {
  it("returns the note with its block types", () => {
    const created = createNote();
    getDb()
      .prepare("UPDATE notes SET block_types = ? WHERE id = ?")
      .run('["paragraph","callout"]', created.id);

    expect(getNote(created.id)?.blockTypes).toEqual(["paragraph", "callout"]);
  });

  it("returns null for an id that is not there", () => {
    expect(getNote("nope")).toBeNull();
  });

  it("falls back to no block types when the column is malformed", () => {
    // A malformed row must not take down the note list; it only costs the
    // editor its missing-block-types check for that one note.
    const created = createNote();
    getDb().prepare("UPDATE notes SET block_types = ? WHERE id = ?").run("{ not json", created.id);

    expect(getNote(created.id)?.blockTypes).toEqual([]);
  });

  it("falls back when the column holds valid JSON that is not an array", () => {
    const created = createNote();
    getDb().prepare("UPDATE notes SET block_types = ? WHERE id = ?").run('{"a":1}', created.id);

    expect(getNote(created.id)?.blockTypes).toEqual([]);
  });
});

describe("renameNote", () => {
  it("writes the title and returns the summary", () => {
    const created = createNote();
    const renamed = renameNote(created.id, "Quarterly plan");

    expect(renamed?.title).toBe("Quarterly plan");
    expect(getNote(created.id)?.title).toBe("Quarterly plan");
  });

  it("moves the note to the top of the list", () => {
    const first = createNote();
    const second = createNote();
    getDb().prepare("UPDATE notes SET updated_at = ? WHERE id = ?").run(1_000, first.id);
    getDb().prepare("UPDATE notes SET updated_at = ? WHERE id = ?").run(2_000, second.id);

    renameNote(first.id, "Renamed");

    expect(listNotes()[0].id).toBe(first.id);
  });

  it("returns null for an id that is not there", () => {
    expect(renameNote("nope", "Title")).toBeNull();
  });

  it("accepts an empty title", () => {
    const created = createNote();
    renameNote(created.id, "Something");

    expect(renameNote(created.id, "")?.title).toBe("");
  });
});

describe("deleteNote", () => {
  it("removes the note and reports that it did", () => {
    const created = createNote();

    expect(deleteNote(created.id)).toBe(true);
    expect(getNote(created.id)).toBeNull();
    expect(listNotes()).toEqual([]);
  });

  it("returns false for an id that is not there", () => {
    expect(deleteNote("nope")).toBe(false);
  });
});
