import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { INDEX_VERSION } from "@/kernel/search/bm25";
import { TitleIndex } from "@/kernel/search/titles";
import type { NoteSummary } from "@/kernel/types";

/**
 * The note list and the index over it, which are the same thing here: the
 * client already holds every title, so filtering them was never worth a request.
 *
 * IndexedDB is stubbed rather than emulated. `store` is deliberately ignorant of
 * what it holds — it moves an opaque record in and out and never throws — so a
 * pair of fakes reproduces its whole contract, including the two failures that
 * matter: no cache to read, and a write that did not land.
 */

vi.mock("@/kernel/search/store", () => ({
  read: vi.fn(async () => null),
  write: vi.fn(async () => true),
}));

const store = await import("@/kernel/search/store");
const read = vi.mocked(store.read);
const write = vi.mocked(store.write);

/** The delay `TitleIndex` coalesces a burst of changes over. */
const WRITE_DELAY = 500;

const summary = (id: string, title: string, updatedAt = 1_000): NoteSummary => ({
  id,
  title,
  updatedAt,
});

/** The record shape `TitleIndex` stamps and validates. */
function stored(summaries: NoteSummary[], overrides: Record<string, unknown> = {}) {
  const index = new TitleIndex();
  index.replaceAll(summaries);
  // Drive one write to capture a genuine snapshot rather than hand-building one.
  index.close();
  const record = write.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  write.mockClear();
  return { ...record, ...overrides };
}

beforeEach(() => {
  vi.useFakeTimers();
  read.mockReset().mockResolvedValue(null);
  write.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("all", () => {
  it("is empty to begin with", () => {
    expect(new TitleIndex().all()).toEqual([]);
    expect(new TitleIndex().size).toBe(0);
  });

  it("returns every note, newest first", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha", 1), summary("b", "Beta", 3), summary("c", "Gamma", 2)]);

    expect(index.all().map((note) => note.id)).toEqual(["b", "c", "a"]);
  });

  it("breaks a timestamp tie by id, so a rebuild cannot shuffle", () => {
    // Two notes written in the same millisecond is what a create-then-rename
    // does; without the tiebreak their order would depend on Map insertion.
    const index = new TitleIndex();
    index.replaceAll([summary("b", "B", 5), summary("a", "A", 5)]);

    expect(index.all().map((note) => note.id)).toEqual(["a", "b"]);
  });

  it("keeps the same array identity until the list changes", () => {
    // React diffs on identity; a fresh array per read would re-render forever.
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);

    const first = index.all();
    expect(index.all()).toBe(first);

    index.upsert(summary("b", "Beta"));
    expect(index.all()).not.toBe(first);
  });

  it("reports membership", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);

    expect(index.has("a")).toBe(true);
    expect(index.has("b")).toBe(false);
  });
});

describe("search", () => {
  it("ranks notes by title", () => {
    const index = new TitleIndex();
    index.replaceAll([
      summary("short", "Plan"),
      summary("long", "Plan for the next several quarters of work"),
    ]);

    expect(index.search("plan ").map((note) => note.id)).toEqual(["short", "long"]);
  });

  it("narrows as a word is typed, matching the last term as a prefix", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Quarterly review"), summary("b", "Annual review")]);

    expect(index.search("quar").map((note) => note.id)).toEqual(["a"]);
  });

  it("settles equal scores by recency", () => {
    // Two notes of the same length matching the same term score identically,
    // which over titles is common rather than a corner case.
    const index = new TitleIndex();
    index.replaceAll([summary("older", "Plan", 1), summary("newer", "Plan", 2)]);

    expect(index.search("plan ").map((note) => note.id)).toEqual(["newer", "older"]);
  });

  it("returns full summaries, not just ids", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha", 7)]);

    expect(index.search("alpha ")).toEqual([summary("a", "Alpha", 7)]);
  });

  it("returns nothing for a query that matches nothing", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);

    expect(index.search("zzz ")).toEqual([]);
  });
});

describe("upsert and remove", () => {
  it("adds a note", () => {
    const index = new TitleIndex();
    index.upsert(summary("a", "Alpha"));

    expect(index.search("alpha ").map((note) => note.id)).toEqual(["a"]);
  });

  it("moves a renamed note's terms", () => {
    const index = new TitleIndex();
    index.upsert(summary("a", "Alpha"));
    index.upsert(summary("a", "Beta"));

    expect(index.search("alpha ")).toEqual([]);
    expect(index.search("beta ").map((note) => note.id)).toEqual(["a"]);
    expect(index.size).toBe(1);
  });

  it("ignores an upsert that changes nothing", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);
    vi.advanceTimersByTime(WRITE_DELAY);
    write.mockClear();

    const before = index.all();
    index.upsert(summary("a", "Alpha"));
    vi.advanceTimersByTime(WRITE_DELAY);

    expect(index.all()).toBe(before);
    expect(write).not.toHaveBeenCalled();
  });

  it("removes a note and its terms", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha"), summary("b", "Beta")]);
    index.remove("a");

    expect(index.size).toBe(1);
    expect(index.search("alpha ")).toEqual([]);
  });

  it("ignores a removal of a note that is not there", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);
    vi.advanceTimersByTime(WRITE_DELAY);
    write.mockClear();

    index.remove("nope");
    vi.advanceTimersByTime(WRITE_DELAY);

    expect(write).not.toHaveBeenCalled();
  });
});

describe("replaceAll", () => {
  it("replaces the whole set", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);
    index.replaceAll([summary("b", "Beta")]);

    expect(index.all().map((note) => note.id)).toEqual(["b"]);
    expect(index.search("alpha ")).toEqual([]);
  });

  it("does nothing when the server's list matches what is held", () => {
    // The common case on boot, where the cache was already right. Rebuilding
    // would cost a write and a new array identity for React to diff.
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha"), summary("b", "Beta")]);
    vi.advanceTimersByTime(WRITE_DELAY);
    write.mockClear();

    const before = index.all();
    index.replaceAll([summary("a", "Alpha"), summary("b", "Beta")]);
    vi.advanceTimersByTime(WRITE_DELAY);

    expect(index.all()).toBe(before);
    expect(write).not.toHaveBeenCalled();
  });

  it("notices a changed title even when the ids match", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);

    index.replaceAll([summary("a", "Renamed")]);

    expect(index.search("renamed ").map((note) => note.id)).toEqual(["a"]);
  });

  it("notices a changed timestamp", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha", 1)]);

    index.replaceAll([summary("a", "Alpha", 2)]);

    expect(index.all()[0].updatedAt).toBe(2);
  });

  it("notices a shorter list", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha"), summary("b", "Beta")]);

    index.replaceAll([summary("a", "Alpha")]);

    expect(index.size).toBe(1);
  });
});

describe("writing", () => {
  it("waits before writing, so a burst is one write", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);
    index.upsert(summary("b", "Beta"));
    index.upsert(summary("c", "Gamma"));

    expect(write).not.toHaveBeenCalled();

    vi.advanceTimersByTime(WRITE_DELAY);
    expect(write).toHaveBeenCalledOnce();
  });

  it("stamps the record with the index version", () => {
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);
    vi.advanceTimersByTime(WRITE_DELAY);

    const record = write.mock.calls[0][0] as { version: number; summaries: NoteSummary[] };
    expect(record.version).toBe(INDEX_VERSION);
    expect(record.summaries).toEqual([summary("a", "Alpha")]);
  });

  it("writes a pending change immediately on close", async () => {
    // Called when the service unloads, which in development is every hot
    // reload — a change made in the last half-second is saved, not dropped.
    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);

    index.close();

    expect(write).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(WRITE_DELAY);
    expect(write).toHaveBeenCalledOnce();
  });

  it("writes nothing on close when nothing changed", () => {
    new TitleIndex().close();
    expect(write).not.toHaveBeenCalled();
  });

  it("stays dirty when a write did not land, and retries on the next change", async () => {
    // Quota, or storage that went away. The app is unaffected either way.
    write.mockResolvedValue(false);

    const index = new TitleIndex();
    index.replaceAll([summary("a", "Alpha")]);
    await vi.advanceTimersByTimeAsync(WRITE_DELAY);
    expect(write).toHaveBeenCalledOnce();

    write.mockResolvedValue(true);
    index.upsert(summary("b", "Beta"));
    await vi.advanceTimersByTimeAsync(WRITE_DELAY);

    expect(write).toHaveBeenCalledTimes(2);
  });
});

describe("hydrate", () => {
  it("loads a cached index and reports that it did", async () => {
    read.mockResolvedValue(stored([summary("a", "Alpha"), summary("b", "Beta")]));

    const index = new TitleIndex();
    expect(await index.hydrate()).toBe(true);
    expect(index.size).toBe(2);
    expect(index.search("alpha ").map((note) => note.id)).toEqual(["a"]);
  });

  it("reports false when there is no cache, which is how offline-with-nothing shows", async () => {
    read.mockResolvedValue(null);
    expect(await new TitleIndex().hydrate()).toBe(false);
  });

  it("reports false for a cache that holds no notes", async () => {
    read.mockResolvedValue(stored([]));
    expect(await new TitleIndex().hydrate()).toBe(false);
  });

  it("refuses to overwrite live data", async () => {
    // By the time anything has been indexed from the server, the cache is the
    // older of the two and hydrating from it would be a step backwards.
    read.mockResolvedValue(stored([summary("cached", "Cached")]));

    const index = new TitleIndex();
    index.replaceAll([summary("live", "Live")]);

    expect(await index.hydrate()).toBe(false);
    expect(index.all().map((note) => note.id)).toEqual(["live"]);
    expect(read).not.toHaveBeenCalled();
  });

  it("ignores a cache written by a build whose terms meant something else", async () => {
    read.mockResolvedValue(stored([summary("a", "Alpha")], { version: INDEX_VERSION + 1 }));

    const index = new TitleIndex();
    expect(await index.hydrate()).toBe(false);
    expect(index.size).toBe(0);
  });

  it("ignores a record with no summaries array", async () => {
    read.mockResolvedValue(stored([summary("a", "Alpha")], { summaries: "not an array" }));

    expect(await new TitleIndex().hydrate()).toBe(false);
  });

  it("ignores a corrupt snapshot rather than throwing", async () => {
    // Corrupt or hand-edited. Nothing is lost — the server has all of it.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    read.mockResolvedValue(stored([summary("a", "Alpha")], { index: { ids: "nonsense" } }));

    const index = new TitleIndex();
    expect(await index.hydrate()).toBe(false);
    expect(index.size).toBe(0);
    expect(warn).toHaveBeenCalled();

    warn.mockRestore();
  });

  it("ignores a record whose summaries are malformed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    read.mockResolvedValue(
      stored([summary("a", "Alpha")], { summaries: [{ id: "a", title: 42, updatedAt: 1 }] }),
    );

    expect(await new TitleIndex().hydrate()).toBe(false);
    warn.mockRestore();
  });

  it("leaves a hydrated index writable", async () => {
    read.mockResolvedValue(stored([summary("a", "Alpha")]));

    const index = new TitleIndex();
    await index.hydrate();
    index.upsert(summary("b", "Beta"));
    vi.advanceTimersByTime(WRITE_DELAY);

    expect(write).toHaveBeenCalledOnce();
    expect(index.all().map((note) => note.id)).toEqual(["a", "b"]);
  });
});
