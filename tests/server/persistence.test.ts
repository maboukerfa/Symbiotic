import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import { getDb } from "@/lib/db";
import { createNote, deleteNote, listLinks } from "@/lib/notes";
import {
  backfillLinks,
  FRAGMENT,
  loadUpdate,
  noteExists,
  persist,
} from "../../server/persistence.ts";
import { noteIdFrom } from "../../server/sync.ts";

/**
 * The only writer of a note's body, tested against a real Yjs document and a
 * real SQLite file.
 *
 * No editor is involved anywhere here, which is the point: `y-prosemirror` turns
 * the CRDT state back into ProseMirror JSON without a DOM, and that is what lets
 * the sync server record what a document is made of from a plain Node process.
 */

const globalForDb = globalThis as { db?: Database.Database };

let dir: string;

function forgetConnection(): void {
  globalForDb.db?.close();
  delete globalForDb.db;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "symbiotic-persist-"));
  process.env.DATABASE_PATH = join(dir, "notes.db");
  forgetConnection();
});

afterEach(() => {
  forgetConnection();
  delete process.env.DATABASE_PATH;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A document whose fragment holds one paragraph per piece of text. */
function docWith(...paragraphs: (string | { mention: string })[]): Y.Doc {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment(FRAGMENT);

  fragment.insert(
    0,
    paragraphs.map((entry) => {
      const paragraph = new Y.XmlElement("paragraph");
      if (typeof entry === "string") {
        paragraph.insert(0, [new Y.XmlText(entry)]);
      } else {
        const mention = new Y.XmlElement("mention");
        mention.setAttribute("noteId", entry.mention);
        paragraph.insert(0, [mention]);
      }
      return paragraph;
    }),
  );

  return doc;
}

function row(id: string) {
  return getDb()
    .prepare("SELECT ydoc, block_types, updated_at, links_at FROM notes WHERE id = ?")
    .get(id) as {
    ydoc: Buffer | null;
    block_types: string;
    updated_at: number;
    links_at: number | null;
  };
}

const edgesFrom = (id: string) =>
  listLinks()
    .filter((edge) => edge.from === id)
    .map((edge) => edge.to)
    .sort();

describe("noteExists", () => {
  it("tells a note that was never synced from one that does not exist", () => {
    const note = createNote();

    expect(noteExists(note.id)).toBe(true);
    expect(noteExists("nope")).toBe(false);
    // Never synced, so there is no state — but the note is real.
    expect(loadUpdate(note.id)).toBeNull();
  });
});

describe("persist", () => {
  it("writes the encoded state, and loadUpdate reads a usable document back", () => {
    const note = createNote();
    persist(note.id, docWith("hello"));

    const stored = loadUpdate(note.id);
    expect(stored).toBeInstanceOf(Uint8Array);

    const restored = new Y.Doc();
    Y.applyUpdate(restored, stored!);
    expect(restored.getXmlFragment(FRAGMENT).toString()).toContain("hello");
  });

  it("records the node types the document uses", () => {
    const note = createNote();
    persist(note.id, docWith("hello", { mention: "other" }));

    expect(JSON.parse(row(note.id).block_types).sort()).toEqual(["mention", "paragraph"]);
  });

  it("records the notes the document points at", () => {
    const source = createNote();
    persist(source.id, docWith({ mention: "a" }, { mention: "b" }));

    expect(edgesFrom(source.id)).toEqual(["a", "b"]);
  });

  it("stamps updated_at and links_at", () => {
    const note = createNote();
    persist(note.id, docWith("hello"));

    const { updated_at, links_at } = row(note.id);
    // links_at distinguishes "no links" from "never looked", which is what the
    // backfill selects on.
    expect(links_at).not.toBeNull();
    expect(updated_at).toBe(links_at);
  });

  it("replaces the edge set wholesale on every write", () => {
    const source = createNote();
    persist(source.id, docWith({ mention: "a" }, { mention: "b" }));
    persist(source.id, docWith({ mention: "b" }, { mention: "c" }));

    expect(edgesFrom(source.id)).toEqual(["b", "c"]);
  });

  it("drops a self-link", () => {
    // A note that mentions itself would be a loop in the graph and a note
    // listed among its own backlinks — neither of which anything draws.
    const note = createNote();
    persist(note.id, docWith({ mention: note.id }, { mention: "other" }));

    expect(edgesFrom(note.id)).toEqual(["other"]);
  });

  it("deduplicates repeated mentions of the same note", () => {
    const source = createNote();
    persist(source.id, docWith({ mention: "same" }, { mention: "same" }));

    expect(edgesFrom(source.id)).toEqual(["same"]);
  });

  it("writes no edges for a document with none", () => {
    const note = createNote();
    persist(note.id, docWith("just text"));

    expect(edgesFrom(note.id)).toEqual([]);
    expect(row(note.id).links_at).not.toBeNull();
  });

  it("returns false when the note was deleted while the room was open", () => {
    const note = createNote();
    deleteNote(note.id);

    // The caller tears the room down rather than resurrecting a removed row.
    expect(persist(note.id, docWith("hello"))).toBe(false);
    expect(listLinks()).toEqual([]);
  });

  it("writes the row and its edges together or not at all", () => {
    const note = createNote();
    persist(note.id, docWith({ mention: "a" }));
    deleteNote(note.id);

    expect(persist(note.id, docWith({ mention: "b" }))).toBe(false);
    // No edge survived from the failed write.
    expect(listLinks().filter((edge) => edge.to === "b")).toEqual([]);
  });

  it("stores the merged state, not the log of updates that produced it", () => {
    const note = createNote();
    const doc = docWith("hello");

    // What an appending writer would have accumulated instead.
    let appended = 0;
    doc.on("update", (update: Uint8Array) => {
      appended += update.byteLength;
    });

    // Churn the document: insert and delete repeatedly, which is what piles up
    // tombstones over a long editing session.
    for (let n = 0; n < 40; n++) {
      const fragment = doc.getXmlFragment(FRAGMENT);
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [new Y.XmlText(`line ${n}`)]);
      fragment.insert(1, [paragraph]);
      fragment.delete(1, 1);
    }
    persist(note.id, doc);

    expect(appended).toBeGreaterThan(0);
    expect(loadUpdate(note.id)!.byteLength).toBeLessThan(appended);
  });

  it("writes the same bytes for an unchanged document", () => {
    const note = createNote();
    const doc = docWith("hello");

    persist(note.id, doc);
    const first = loadUpdate(note.id)!;
    persist(note.id, doc);

    expect([...loadUpdate(note.id)!]).toEqual([...first]);
  });
});

describe("note_links lifetime", () => {
  it("takes a deleted note's outbound edges with it", () => {
    const source = createNote();
    const target = createNote();
    persist(source.id, docWith({ mention: target.id }));

    deleteNote(source.id);

    expect(listLinks()).toEqual([]);
  });

  it("keeps an edge pointing at a note that was deleted", () => {
    // A broken link is a fact about the sentence, not a bookkeeping error —
    // it is what the mention chip already draws struck through.
    const source = createNote();
    const target = createNote();
    persist(source.id, docWith({ mention: target.id }));

    deleteNote(target.id);

    expect(listLinks()).toEqual([{ from: source.id, to: target.id }]);
  });
});

describe("backfillLinks", () => {
  /** A note whose body predates `note_links`: state stored, never scanned. */
  function unscanned(links: string[]): string {
    const note = createNote();
    persist(note.id, docWith(...links.map((mention) => ({ mention }))));
    getDb()
      .prepare("UPDATE notes SET links_at = NULL WHERE id = ?")
      .run(note.id);
    getDb().prepare("DELETE FROM note_links WHERE src = ?").run(note.id);
    return note.id;
  }

  it("extracts links from a body that was never scanned", () => {
    const id = unscanned(["a", "b"]);

    expect(backfillLinks()).toBe(1);
    expect(edgesFrom(id)).toEqual(["a", "b"]);
  });

  it("returns zero on every boot after the first", () => {
    unscanned(["a"]);
    backfillLinks();

    expect(backfillLinks()).toBe(0);
  });

  it("leaves an already-scanned note alone", () => {
    const note = createNote();
    persist(note.id, docWith({ mention: "a" }));

    expect(backfillLinks()).toBe(0);
    expect(edgesFrom(note.id)).toEqual(["a"]);
  });

  it("skips a note that has no stored state at all", () => {
    createNote();
    expect(backfillLinks()).toBe(0);
  });

  it("records a scanned note with no links, so it is not retried forever", () => {
    const note = createNote();
    persist(note.id, docWith("just text"));
    getDb().prepare("UPDATE notes SET links_at = NULL WHERE id = ?").run(note.id);

    expect(backfillLinks()).toBe(1);
    expect(row(note.id).links_at).not.toBeNull();
    expect(backfillLinks()).toBe(0);
  });

  it("does not let one unreadable document stop the rest", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const broken = createNote();
    getDb()
      .prepare("UPDATE notes SET ydoc = ?, links_at = NULL WHERE id = ?")
      .run(Buffer.from([0xff, 0xff, 0xff, 0xff]), broken.id);
    const good = unscanned(["a"]);

    expect(backfillLinks()).toBe(1);
    expect(edgesFrom(good)).toEqual(["a"]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(broken.id), expect.anything());
  });

  it("leaves a failed note unscanned, so the next boot retries it", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = createNote();
    getDb()
      .prepare("UPDATE notes SET ydoc = ?, links_at = NULL WHERE id = ?")
      .run(Buffer.from([0xff, 0xff, 0xff, 0xff]), broken.id);

    backfillLinks();

    expect(row(broken.id).links_at).toBeNull();
  });
});

describe("noteIdFrom", () => {
  it("reads the note id out of a sync request", () => {
    expect(noteIdFrom({ url: "/api/sync/abc123" } as never)).toBe("abc123");
  });

  it("decodes a percent-encoded id", () => {
    expect(noteIdFrom({ url: "/api/sync/a%20b" } as never)).toBe("a b");
  });

  it("returns null for anything that is not a sync request", () => {
    for (const url of ["/", "/api/notes", "/api/sync", "/api/sync/", "/api/sync/a/b"]) {
      expect(noteIdFrom({ url } as never), url).toBeNull();
    }
  });

  it("ignores a query string", () => {
    expect(noteIdFrom({ url: "/api/sync/abc?v=1" } as never)).toBe("abc");
  });

  it("treats a request with no url as not a sync request", () => {
    expect(noteIdFrom({} as never)).toBeNull();
  });
});
