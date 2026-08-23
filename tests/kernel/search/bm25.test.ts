import { describe, expect, it } from "vitest";

import { Bm25Index, endsMidWord, INDEX_VERSION, tokenize } from "@/kernel/search/bm25";

/**
 * The ranking is the search. Substring matching answers whether a note matches;
 * these tests pin down the *ordering* rules and the three deliberate departures
 * from textbook BM25 — conjunctive matching, prefix on the last term, and an idf
 * that never goes negative. Each one is the kind of thing a later "correction"
 * back to the textbook would quietly undo.
 */

/** Ids in rank order, which is what every caller actually consumes. */
function ranked(index: Bm25Index, query: string, options?: { prefix?: boolean }): string[] {
  return index.search(query, options).map((match) => match.id);
}

function indexOf(documents: Record<string, string>): Bm25Index {
  const index = new Bm25Index();
  for (const [id, text] of Object.entries(documents)) {
    index.add(id, text);
  }
  return index;
}

describe("tokenize", () => {
  it("folds accents, so searching 'cafe' finds the note called 'Café'", () => {
    expect(tokenize("Café")).toEqual(["cafe"]);
    expect(tokenize("naïve résumé")).toEqual(["naive", "resume"]);
  });

  it("lowercases", () => {
    expect(tokenize("Quarterly PLAN")).toEqual(["quarterly", "plan"]);
  });

  it("splits on anything that is not a letter or a digit", () => {
    expect(tokenize("re-read: the plan (v2)!")).toEqual(["re", "read", "the", "plan", "v2"]);
  });

  it("keeps digits as terms", () => {
    expect(tokenize("2026 budget")).toEqual(["2026", "budget"]);
  });

  it("treats letters of any script as word characters", () => {
    expect(tokenize("Привет мир")).toEqual(["привет", "мир"]);
    expect(tokenize("日本語")).toEqual(["日本語"]);
  });

  it("yields nothing for text with no word characters", () => {
    expect(tokenize("")).toEqual([]);
    expect(tokenize("   ")).toEqual([]);
    expect(tokenize("—/—")).toEqual([]);
  });
});

describe("endsMidWord", () => {
  it("is how a search box tells 'still typing' from 'done'", () => {
    expect(endsMidWord("quarter")).toBe(true);
    expect(endsMidWord("quarter ")).toBe(false);
  });

  it("treats punctuation as a finished word", () => {
    expect(endsMidWord("plan.")).toBe(false);
  });

  it("is false for empty text", () => {
    expect(endsMidWord("")).toBe(false);
  });
});

describe("Bm25Index membership", () => {
  it("reports size and membership", () => {
    const index = indexOf({ a: "alpha", b: "beta" });
    expect(index.size).toBe(2);
    expect(index.has("a")).toBe(true);
    expect(index.has("nope")).toBe(false);
  });

  it("replaces an earlier version of a document rather than adding a second", () => {
    const index = indexOf({ a: "alpha" });
    index.add("a", "beta");

    expect(index.size).toBe(1);
    expect(ranked(index, "alpha ")).toEqual([]);
    expect(ranked(index, "beta ")).toEqual(["a"]);
  });

  it("does not index text with no terms in it", () => {
    // Untitled notes are a normal state and there can be many. Counting each as
    // a zero-length document would drag `avgdl` — which every score is
    // normalised against — toward zero.
    const index = indexOf({ titled: "alpha", untitled: "", punctuation: "—" });

    expect(index.size).toBe(1);
    expect(index.has("untitled")).toBe(false);
  });

  it("still ranks normally in a corpus that is mostly untitled", () => {
    const index = new Bm25Index();
    for (let n = 0; n < 50; n++) {
      index.add(`untitled-${n}`, "");
    }
    index.add("real", "quarterly plan");

    const [match] = index.search("quarterly ");
    expect(match.id).toBe("real");
    expect(Number.isFinite(match.score)).toBe(true);
    expect(match.score).toBeGreaterThan(0);
  });

  it("removes a document and reports whether there was one", () => {
    const index = indexOf({ a: "alpha", b: "beta" });

    expect(index.remove("a")).toBe(true);
    expect(index.remove("a")).toBe(false);
    expect(index.size).toBe(1);
    expect(ranked(index, "alpha ")).toEqual([]);
  });

  it("clears everything", () => {
    const index = indexOf({ a: "alpha", b: "beta" });
    index.clear();

    expect(index.size).toBe(0);
    expect(ranked(index, "alpha ")).toEqual([]);
  });
});

describe("Bm25Index.search", () => {
  it("returns nothing for an empty query or an empty index", () => {
    expect(ranked(indexOf({ a: "alpha" }), "")).toEqual([]);
    expect(ranked(indexOf({ a: "alpha" }), "   ")).toEqual([]);
    expect(ranked(new Bm25Index(), "alpha")).toEqual([]);
  });

  it("is conjunctive: every term must match, so typing narrows", () => {
    const index = indexOf({
      both: "quarterly budget",
      one: "quarterly review",
      other: "annual budget",
    });

    // A disjunctive BM25 would return all three here, ranking `both` first.
    // In a filter, a list that grows as you refine it reads as broken.
    expect(ranked(index, "quarterly budget ")).toEqual(["both"]);
  });

  it("returns nothing when one term of several matches nothing", () => {
    const index = indexOf({ a: "quarterly budget" });
    expect(ranked(index, "quarterly nonexistent ")).toEqual([]);
  });

  it("matches the last term as a prefix while it is still being typed", () => {
    const index = indexOf({ a: "Quarterly plan" });

    expect(ranked(index, "quar")).toEqual(["a"]);
    expect(ranked(index, "quarterly pl")).toEqual(["a"]);
  });

  it("asks for a word exactly once a trailing space finishes it", () => {
    const index = indexOf({ a: "Quarterly plan" });

    expect(ranked(index, "quar ")).toEqual([]);
    expect(ranked(index, "quarterly ")).toEqual(["a"]);
  });

  it("applies the prefix to the last term only", () => {
    const index = indexOf({ a: "quarterly plan", b: "quarter plan" });

    // "quarter" is a prefix of "quarterly", but as a non-final term it has to
    // match exactly — so only the note that really contains it comes back.
    expect(ranked(index, "quarter pl")).toEqual(["b"]);
  });

  it("lets `prefix` be overridden explicitly", () => {
    const index = indexOf({ a: "Quarterly plan" });

    expect(ranked(index, "quar", { prefix: false })).toEqual([]);
    expect(ranked(index, "quar ", { prefix: true })).toEqual(["a"]);
  });

  it("counts every completion of a prefix, so 'plan' sees both hits", () => {
    const index = indexOf({ two: "plan planning", one: "plan elsewhere" });
    const scores = new Map(index.search("plan").map((m) => [m.id, m.score]));

    expect(scores.get("two")).toBeGreaterThan(scores.get("one")!);
  });

  it("ranks a rarer term above a common one", () => {
    const index = indexOf({
      rare: "kubernetes notes",
      common1: "meeting notes",
      common2: "meeting notes again",
      common3: "more meeting notes",
    });

    expect(ranked(index, "kubernetes notes ")).toEqual(["rare"]);
    // "notes" is in every document, so on its own it separates nothing; the
    // point is that it does not drag the rare match down or go negative.
    expect(index.search("kubernetes ")[0].score).toBeGreaterThan(0);
  });

  it("keeps idf positive for a term in more than half the documents", () => {
    // The classic idf goes negative here, which would rank a note that matches
    // *below* one that does not.
    const index = indexOf({ a: "plan", b: "plan", c: "plan", d: "something else" });

    const matches = index.search("plan ");
    expect(matches).toHaveLength(3);
    for (const match of matches) {
      expect(match.score).toBeGreaterThan(0);
    }
  });

  it("ranks a hit in a short title above the same hit in a long one", () => {
    const index = indexOf({
      short: "Plan",
      long: "Plan for the next several quarters of work and everything after it",
    });

    expect(ranked(index, "plan ")).toEqual(["short", "long"]);
  });

  it("returns matches sorted by descending score", () => {
    const index = indexOf({
      short: "plan",
      medium: "plan for the quarter",
      long: "plan for the quarter and the one after that as well",
    });

    const scores = index.search("plan ").map((match) => match.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });
});

describe("Bm25Index snapshots", () => {
  it("stamps a version so a cache built by an older tokenizer is refused", () => {
    expect(INDEX_VERSION).toBe(1);
  });

  it("round-trips through a snapshot with the same ranking", () => {
    const index = indexOf({
      a: "Quarterly plan",
      b: "Annual plan for everything",
      c: "Café notes",
    });

    const restored = Bm25Index.from(index.toSnapshot());

    expect(restored.size).toBe(index.size);
    expect(restored.search("plan ")).toEqual(index.search("plan "));
    expect(restored.search("cafe ")).toEqual(index.search("cafe "));
    expect(ranked(restored, "quar")).toEqual(["a"]);
  });

  it("produces a structured-cloneable snapshot", () => {
    const snapshot = indexOf({ a: "alpha beta" }).toSnapshot();

    expect(() => structuredClone(snapshot)).not.toThrow();
    expect(snapshot.ids).toEqual(["a"]);
    expect(snapshot.lengths).toEqual([2]);
  });

  it("survives a round trip after a removal", () => {
    const index = indexOf({ a: "alpha", b: "beta" });
    index.remove("a");

    const restored = Bm25Index.from(index.toSnapshot());
    expect(restored.size).toBe(1);
    expect(ranked(restored, "beta ")).toEqual(["b"]);
    expect(ranked(restored, "alpha ")).toEqual([]);
  });

  it("throws on a snapshot missing its arrays", () => {
    // The caller's fallback — treat it as a cache miss and re-read the notes —
    // is always available and always correct, so limping along is never right.
    expect(() => Bm25Index.from({} as never)).toThrow(/expected ids, lengths and postings/);
  });

  it("throws when ids and lengths disagree", () => {
    expect(() =>
      Bm25Index.from({ ids: ["a", "b"], lengths: [1], postings: [] }),
    ).toThrow(/2 ids against 1 lengths/);
  });

  it("throws on a malformed document entry", () => {
    expect(() =>
      Bm25Index.from({ ids: [42 as never], lengths: [1], postings: [] }),
    ).toThrow(/document 0/);

    // A zero length would divide `avgdl` by nothing later on.
    expect(() =>
      Bm25Index.from({ ids: ["a"], lengths: [0], postings: [] }),
    ).toThrow(/document 0/);
  });

  it("throws on a malformed posting", () => {
    expect(() =>
      Bm25Index.from({ ids: ["a"], lengths: [1], postings: [[42 as never, []]] }),
    ).toThrow(/posting for/);

    expect(() =>
      Bm25Index.from({ ids: ["a"], lengths: [1], postings: [["term", "nope" as never]] }),
    ).toThrow(/posting for/);

    // A posting pointing past the end of `ids`.
    expect(() =>
      Bm25Index.from({ ids: ["a"], lengths: [1], postings: [["term", [[9, 1]]]] }),
    ).toThrow(/posting for/);
  });
});
