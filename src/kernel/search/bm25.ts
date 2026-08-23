/**
 * Okapi BM25 over one short field.
 *
 * Ranking is the whole point of it. Substring matching — what `LIKE '%q%'` did
 * on the server — answers *whether* a note matches, so every hit came back in
 * write order and a note called "Plan" sorted below one that happens to mention
 * planning. BM25 answers *how well*: a rare word counts for more than a common
 * one (idf), a repeat counts for less than the first occurrence (saturation,
 * `K1`), and a hit in a short title counts for more than the same hit in a long
 * one (length normalisation, `B`) — which over titles is the term doing most of
 * the work, because a three-word title is mostly signal and a fifteen-word one
 * is mostly not.
 *
 * The structure is a plain inverted index — term → document → term frequency,
 * plus a token count per document. Nothing else is stored, because every other
 * quantity in the formula is derived at query time: adding or dropping a
 * document never has to rewrite a score.
 */

/**
 * Stamped into persisted snapshots. Bump it when the tokenizer or the snapshot
 * shape changes — a cache built by the old one would otherwise be read back as
 * if the terms in it still meant the same thing.
 */
export const INDEX_VERSION = 1;

/** Term-frequency saturation. 1.2 is the usual default and titles rarely repeat a word anyway. */
const K1 = 1.2;
/** How much document length is normalised away. 1 is full normalisation, 0 none. */
const B = 0.75;

/** Anything that is not a letter or a digit separates words, in any script. */
const SEPARATORS = /[^\p{L}\p{N}]+/u;
const WORD_CHARACTER = /[\p{L}\p{N}]/u;
/** Combining marks, left over after NFD splits "é" into "e" + U+0301. */
const MARKS = /\p{M}/gu;

/**
 * Splits text into the terms the index is keyed by.
 *
 * Accents are folded rather than preserved: someone searching "cafe" means the
 * note called "Café", and a title is too short for the distinction to ever be
 * the one that separates two results.
 */
export function tokenize(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(MARKS, "")
    .toLowerCase()
    .split(SEPARATORS)
    .filter(Boolean);
}

/**
 * True when text stops in the middle of a word.
 *
 * This is how a search box tells "still typing" from "done": `quarter` is a
 * prefix of something, `quarter ` is a word the user finished. See `search`.
 */
export function endsMidWord(text: string): boolean {
  return WORD_CHARACTER.test(text.slice(-1));
}

export type Match = { id: string; score: number };

/** The serialisable form of an index. Structured-cloneable, hence the arrays. */
export type Bm25Snapshot = {
  /** Document ids. Postings below refer to documents by position in this array. */
  ids: string[];
  /** Token count per document, positionally matched to `ids`. */
  lengths: number[];
  /** term → [document position, term frequency][] */
  postings: [string, [number, number][]][];
};

const NO_POSTINGS: ReadonlyMap<string, number> = new Map();

export class Bm25Index {
  /** term → document id → how often the term occurs in it. */
  #postings = new Map<string, Map<string, number>>();
  /** document id → token count. Its keys are the document set. */
  #lengths = new Map<string, number>();
  #totalLength = 0;

  /** Documents in the index — which is *not* every note; see `add`. */
  get size(): number {
    return this.#lengths.size;
  }

  has(id: string): boolean {
    return this.#lengths.has(id);
  }

  /**
   * Indexes a document, replacing any earlier version of it.
   *
   * Text with no terms in it indexes as nothing at all rather than as an empty
   * document. Untitled notes are a normal state here and there can be a lot of
   * them; counting each one as a zero-length document would drag `avgdl` — the
   * average every score is normalised against — toward zero, and let a corpus
   * of untitled notes divide by it.
   */
  add(id: string, text: string): void {
    this.remove(id);

    const tokens = tokenize(text);
    if (!tokens.length) {
      return;
    }

    const frequencies = new Map<string, number>();
    for (const token of tokens) {
      frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }

    for (const [term, frequency] of frequencies) {
      let posting = this.#postings.get(term);
      if (!posting) {
        posting = new Map();
        this.#postings.set(term, posting);
      }
      posting.set(id, frequency);
    }

    this.#lengths.set(id, tokens.length);
    this.#totalLength += tokens.length;
  }

  /**
   * Drops a document.
   *
   * Sweeps every term rather than keeping a per-document term list to delete
   * from. The index holds titles, so the term count is a small multiple of the
   * note count, and a rename — the only thing that removes a single document —
   * is a keystroke-free event.
   */
  remove(id: string): boolean {
    const length = this.#lengths.get(id);
    if (length === undefined) {
      return false;
    }

    this.#lengths.delete(id);
    this.#totalLength -= length;

    for (const [term, posting] of this.#postings) {
      if (posting.delete(id) && posting.size === 0) {
        this.#postings.delete(term);
      }
    }

    return true;
  }

  clear(): void {
    this.#postings.clear();
    this.#lengths.clear();
    this.#totalLength = 0;
  }

  /**
   * Ranks documents against a query, best first.
   *
   * Two deliberate departures from textbook BM25, both because this runs behind
   * a search box that is read on every keystroke rather than over a corpus
   * someone submits a considered query to:
   *
   * - **Every term must match.** Classic BM25 is disjunctive and ranks a
   *   one-of-three-terms document below a three-of-three one. In a filter,
   *   typing another word has to *narrow* — a list that grows as you refine it
   *   reads as broken, whatever order it is in.
   * - **The last term matches as a prefix**, so "quar" finds "Quarterly"
   *   before the word is finished. Its idf is computed from the documents
   *   holding *any* completion of it, which is what keeps a prefix everything
   *   starts with from counting as a rare term.
   *
   * Whether the last term is still being typed is read off the query itself:
   * `quarter` is a prefix, `quarter ` is a word someone finished, and typing
   * the space is how you ask for it exactly. Pass `prefix` to decide instead.
   */
  search(query: string, { prefix = endsMidWord(query) }: { prefix?: boolean } = {}): Match[] {
    const terms = tokenize(query);
    const count = this.#lengths.size;
    if (!terms.length || !count) {
      return [];
    }

    const averageLength = this.#totalLength / count;
    let scores: Map<string, number> | null = null;

    for (const [position, term] of terms.entries()) {
      const last = position === terms.length - 1;
      const postings =
        last && prefix ? this.#completions(term) : (this.#postings.get(term) ?? NO_POSTINGS);
      if (!postings.size) {
        return [];
      }

      // The "plus" idf: always positive, unlike the classic form, which goes
      // negative for a term in more than half the documents and would rank a
      // note that matches below one that does not.
      const idf = Math.log(1 + (count - postings.size + 0.5) / (postings.size + 0.5));

      const next = new Map<string, number>();
      for (const [id, frequency] of postings) {
        // Conjunctive: a document that missed an earlier term is out, and one
        // that matched cannot re-enter here.
        if (scores && !scores.has(id)) {
          continue;
        }
        const length = this.#lengths.get(id) ?? 0;
        const saturation = frequency + K1 * (1 - B + (B * length) / averageLength);
        const contribution = (idf * frequency * (K1 + 1)) / saturation;
        next.set(id, (scores?.get(id) ?? 0) + contribution);
      }

      if (!next.size) {
        return [];
      }
      scores = next;
    }

    if (!scores) {
      return [];
    }

    return [...scores]
      .map(([id, score]): Match => ({ id, score }))
      .sort((a, b) => b.score - a.score);
  }

  /**
   * Every document holding a term that starts with `prefix`, with the
   * frequencies of all its completions added together — so "plan" scores a
   * title carrying both "plan" and "planning" as the two hits it is.
   *
   * A linear sweep of the term list. A trie would beat it on a corpus; on the
   * titles of a note collection the sweep is a few thousand `startsWith` calls
   * once per query, which is not the thing worth a data structure.
   */
  #completions(prefix: string): Map<string, number> {
    const merged = new Map<string, number>();
    for (const [term, posting] of this.#postings) {
      if (!term.startsWith(prefix)) {
        continue;
      }
      for (const [id, frequency] of posting) {
        merged.set(id, (merged.get(id) ?? 0) + frequency);
      }
    }
    return merged;
  }

  toSnapshot(): Bm25Snapshot {
    const ids = [...this.#lengths.keys()];
    const positions = new Map(ids.map((id, position) => [id, position]));

    return {
      ids,
      lengths: ids.map((id) => this.#lengths.get(id) ?? 0),
      postings: [...this.#postings].map(([term, posting]) => [
        term,
        [...posting].map(([id, frequency]): [number, number] => [positions.get(id) ?? -1, frequency]),
      ]),
    };
  }

  /**
   * Rebuilds an index from a snapshot.
   *
   * Throws on anything malformed rather than limping along with half an index:
   * this data comes back from IndexedDB, where it may have been written by an
   * older build or edited by hand, and the caller's fallback — treat it as a
   * cache miss and re-read the notes — is always available and always correct.
   */
  static from(snapshot: Bm25Snapshot): Bm25Index {
    const { ids, lengths, postings } = snapshot;
    if (!Array.isArray(ids) || !Array.isArray(lengths) || !Array.isArray(postings)) {
      throw new Error("malformed snapshot: expected ids, lengths and postings arrays");
    }
    if (ids.length !== lengths.length) {
      throw new Error(`malformed snapshot: ${ids.length} ids against ${lengths.length} lengths`);
    }

    const index = new Bm25Index();

    for (const [position, id] of ids.entries()) {
      const length = lengths[position];
      if (typeof id !== "string" || typeof length !== "number" || length <= 0) {
        throw new Error(`malformed snapshot: document ${position}`);
      }
      index.#lengths.set(id, length);
      index.#totalLength += length;
    }

    for (const [term, entries] of postings) {
      if (typeof term !== "string" || !Array.isArray(entries)) {
        throw new Error(`malformed snapshot: posting for ${JSON.stringify(term)}`);
      }
      const posting = new Map<string, number>();
      for (const [position, frequency] of entries) {
        const id = ids[position];
        if (id === undefined || typeof frequency !== "number") {
          throw new Error(`malformed snapshot: posting for ${JSON.stringify(term)}`);
        }
        posting.set(id, frequency);
      }
      index.#postings.set(term, posting);
    }

    return index;
  }
}
