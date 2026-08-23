import type { NoteSummary } from "../types";

import type { Bm25Snapshot } from "./bm25";
import { Bm25Index, INDEX_VERSION } from "./bm25";
import * as store from "./store";

/**
 * Every note's title, ranked by BM25 and cached in IndexedDB.
 *
 * Two jobs, and they are the same job. It holds the summary of every note the
 * server last listed — which is what the sidebar renders — and a BM25 index
 * over their titles — which is what orders them once a query is typed. Keeping
 * the two together is what lets a search resolve without a request: the client
 * already has every title, so asking the server to filter them was always a
 * round trip to learn something it knew.
 *
 * The copy in IndexedDB is a cache and is treated as one. It is what the app
 * paints and searches with before `GET /api/notes` answers — and instead of it,
 * offline — but the server's list overwrites it without ceremony the moment it
 * arrives. Nothing is ever *only* here.
 */

/** What goes into IndexedDB. Plain data: it has to survive structured cloning. */
type StoredIndex = {
  version: number;
  savedAt: number;
  summaries: NoteSummary[];
  index: Bm25Snapshot;
};

/**
 * How long a change waits before it is written.
 *
 * Long enough that a burst — a refresh that replaces every summary, a rename
 * landing behind it — is one write rather than several, and short enough that
 * closing the tab straight after a rename still saves it.
 */
const WRITE_DELAY = 500;

function isSummary(value: unknown): value is NoteSummary {
  const summary = value as NoteSummary | null;
  return (
    !!summary &&
    typeof summary.id === "string" &&
    typeof summary.title === "string" &&
    typeof summary.updatedAt === "number"
  );
}

function same(a: NoteSummary, b: NoteSummary): boolean {
  return a.id === b.id && a.title === b.title && a.updatedAt === b.updatedAt;
}

/** Newest first — the order `GET /api/notes` returns, reproduced locally. */
function byRecency(a: NoteSummary, b: NoteSummary): number {
  // Ids break ties so a rebuild cannot shuffle notes written in the same
  // millisecond, which is what a create-then-rename does.
  return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

export class TitleIndex {
  #summaries = new Map<string, NoteSummary>();
  #index = new Bm25Index();
  /** `all()`'s result, held so its identity only changes when the list does. */
  #ordered: readonly NoteSummary[] | null = null;
  #dirty = false;
  #timer: ReturnType<typeof setTimeout> | null = null;

  get size(): number {
    return this.#summaries.size;
  }

  has(id: string): boolean {
    return this.#summaries.has(id);
  }

  /** Every note, newest first. */
  all(): readonly NoteSummary[] {
    this.#ordered ??= [...this.#summaries.values()].sort(byRecency);
    return this.#ordered;
  }

  /**
   * Ranks notes against a query, best match first.
   *
   * Titles only. Matching a note by a word only its body has is still the
   * server's job — the body is a CRDT this side of the app never holds in full,
   * and indexing it here would mean re-indexing on every keystroke of every
   * note. Those hits arrive separately and rank below these.
   *
   * A query still being typed matches on its last word as a prefix, so results
   * narrow with every keystroke rather than appearing only once a word is
   * finished; a trailing space asks for that word exactly.
   */
  search(query: string): NoteSummary[] {
    const matches = this.#index.search(query);
    const ranked: { summary: NoteSummary; score: number }[] = [];

    for (const { id, score } of matches) {
      const summary = this.#summaries.get(id);
      if (summary) {
        ranked.push({ summary, score });
      }
    }

    // Equal scores are common over titles — two notes of the same length
    // matching the same term score identically — so recency settles them.
    ranked.sort((a, b) => b.score - a.score || byRecency(a.summary, b.summary));
    return ranked.map((entry) => entry.summary);
  }

  /** Replaces the whole set, as a fresh read of `GET /api/notes` does. */
  replaceAll(summaries: readonly NoteSummary[]): void {
    if (this.#matches(summaries)) {
      // A re-read that changed nothing — the common case on boot, where the
      // cache was already right. Rebuilding would only cost a write and a new
      // array identity for React to diff.
      return;
    }

    this.#summaries.clear();
    this.#index.clear();
    for (const summary of summaries) {
      this.#summaries.set(summary.id, summary);
      this.#index.add(summary.id, summary.title);
    }
    this.#touch();
  }

  /** Adds or updates one note. */
  upsert(summary: NoteSummary): void {
    const existing = this.#summaries.get(summary.id);
    if (existing && same(existing, summary)) {
      return;
    }

    this.#summaries.set(summary.id, summary);
    // Only a rename moves terms, but re-adding on a bare timestamp change is
    // cheap and keeps the two structures impossible to desynchronise.
    this.#index.add(summary.id, summary.title);
    this.#touch();
  }

  remove(id: string): void {
    if (!this.#summaries.delete(id)) {
      return;
    }
    this.#index.remove(id);
    this.#touch();
  }

  /**
   * Loads the cached index, if there is a usable one.
   *
   * Refuses to overwrite live data: by the time anything has been indexed from
   * the server, the cache is the older of the two and hydrating from it would
   * be a step backwards.
   *
   * @returns whether anything was loaded — which is what tells a caller
   *   offline with a cache from offline with nothing.
   */
  async hydrate(): Promise<boolean> {
    if (this.#summaries.size) {
      return false;
    }

    const record = (await store.read()) as StoredIndex | null;
    if (!record || record.version !== INDEX_VERSION || !Array.isArray(record.summaries)) {
      // No cache, or one written by a build whose terms meant something else.
      // The next write replaces it.
      return false;
    }

    try {
      const index = Bm25Index.from(record.index);
      const summaries = new Map<string, NoteSummary>();
      for (const summary of record.summaries) {
        if (!isSummary(summary)) {
          throw new Error("malformed snapshot: summary");
        }
        summaries.set(summary.id, summary);
      }

      this.#summaries = summaries;
      this.#index = index;
      this.#ordered = null;
      return summaries.size > 0;
    } catch (error) {
      // Corrupt or hand-edited. Nothing is lost — the server has all of it.
      // eslint-disable-next-line no-console
      console.warn("[search] ignoring the cached index:", error);
      return false;
    }
  }

  /**
   * Writes any pending change and stops the timer.
   *
   * Called when the service unloads, which in development is every hot reload —
   * so a change made in the last half-second is saved rather than dropped.
   */
  close(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    void this.#save();
  }

  #matches(summaries: readonly NoteSummary[]): boolean {
    if (summaries.length !== this.#summaries.size) {
      return false;
    }
    return summaries.every((summary) => {
      const existing = this.#summaries.get(summary.id);
      return !!existing && same(existing, summary);
    });
  }

  /** Invalidates the cached order and schedules a write. */
  #touch(): void {
    this.#ordered = null;
    this.#dirty = true;
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      void this.#save();
    }, WRITE_DELAY);
  }

  async #save(): Promise<void> {
    if (!this.#dirty) {
      return;
    }

    // Cleared before the write, not after: a change made while it is in flight
    // has to leave the index dirty again rather than be swallowed by it.
    this.#dirty = false;
    const record: StoredIndex = {
      version: INDEX_VERSION,
      savedAt: Date.now(),
      summaries: [...this.#summaries.values()],
      index: this.#index.toSnapshot(),
    };

    if (!(await store.write(record))) {
      // Quota, or storage that went away. Stay dirty so the next change tries
      // again; the app is unaffected either way.
      this.#dirty = true;
    }
  }
}
