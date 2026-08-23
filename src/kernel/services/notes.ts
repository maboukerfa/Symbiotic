import { Context, Service } from "cordis";

import { Cell, Registry, type Disposer } from "../registry";
import { TitleIndex } from "../search/titles";
import type { Note, NoteSummary, ProposeNotes, RenameDraft } from "../types";

export type RenameState = "idle" | "saving" | "error";

/**
 * Note storage, and the note lifecycle plugins hook into.
 *
 * Bodies are not here. A note's document is a Yjs doc synced over a WebSocket
 * by `ctx.sync`, which merges concurrent edits instead of overwriting them and
 * keeps a local copy in IndexedDB — so there is no save to debounce, no write to
 * park, and no last-writer-wins. What is left is the list, the note lifecycle,
 * and the title, which is authored metadata rather than document content and so
 * stays an ordinary request.
 *
 * Searching is local, and entirely so. Every title the server listed is held in
 * a BM25 index cached in IndexedDB — see `search/titles.ts` — so a query is
 * ranked and drawn where it is typed, and the network is not involved at all.
 * Titles are the whole of what is searched: a note is found by what it is
 * called.
 */
export class NotesService extends Service {
  /** The notes on screen: every note, or the ranked matches for a query. */
  readonly summaries = new Cell<readonly NoteSummary[]>([]);
  readonly current = new Cell<Note | null>(null);
  readonly query = new Cell<string>("");
  /** Only ever reflects a title write; the body reports through `ctx.sync`. */
  readonly renameState = new Cell<RenameState>("idle");

  /**
   * Sources of notes that do not exist yet.
   *
   * The search palette asks these as you type and offers what they propose
   * beside what it found. A registry rather than a fixed list because what is
   * worth proposing is not storage's business to know: `mention.tsx` proposes
   * the `@name`s in the open document that matched no note.
   */
  readonly proposals = new Registry<ProposeNotes>();

  /** Every note the server listed, indexed by title. The list is built from it. */
  private readonly index = new TitleIndex();

  constructor(ctx: Context) {
    super(ctx, "notes");

    ctx.effect(() => {
      // Unloading the service — a hot reload, in practice — flushes whatever
      // the index still has waiting to be written.
      return () => this.index.close();
    }, "title index");
  }

  /**
   * Loads the cached title index, if there is one.
   *
   * Called before the first read of the note list, so the sidebar has something
   * to draw and something to search before the network answers — and instead of
   * it when the network never does.
   *
   * @returns whether a cache was there, which is what tells booting offline
   *   with a list from booting offline with nothing.
   */
  async hydrate(): Promise<boolean> {
    const loaded = await this.index.hydrate();
    if (loaded) {
      this.publish();
    }
    return loaded;
  }

  /**
   * Re-reads the note list.
   *
   * Unfiltered, and there is nothing to filter it by: `GET /api/notes` takes no
   * query any more. Every title has to be here regardless — the index needs all
   * of them, since idf is a statement about the whole collection — so a
   * server-side subset would have cost a round trip and left the scores wrong.
   */
  async refresh(): Promise<void> {
    const response = await fetch("/api/notes");
    if (!response.ok) {
      throw new Error(`GET /api/notes failed: ${response.status}`);
    }

    const summaries = (await response.json()) as NoteSummary[];
    this.index.replaceAll(summaries);
    this.publish();
  }

  /**
   * Every note, newest first — not only the ones a search left on screen.
   *
   * `summaries` is what the sidebar is showing, which is a filtered list while
   * someone is searching. A plugin looking a note up by title wants this
   * instead, or it will fail to find notes that plainly exist.
   */
  all(): readonly NoteSummary[] {
    return this.index.all();
  }

  /**
   * The notes matching a query, best match first, by the same BM25 pass over
   * titles the search box uses.
   *
   * A pure read: it does not touch `query`, does not move the visible list, and
   * asks the server nothing. An empty query ranks nothing and returns
   * everything, which is what a menu wants the moment it opens.
   */
  rank(query: string): readonly NoteSummary[] {
    return query.trim() ? this.index.search(query) : this.index.all();
  }

  /**
   * The notes to show, for the query in the box.
   *
   * Two states: with no query, every note, newest first; with one, the titles
   * BM25 ranked best-match-first.
   *
   * Arrow field: `this` must be the real instance, since Cordis calls service
   * methods with a shadow one.
   */
  private visible = (): readonly NoteSummary[] => {
    // Ranked against the raw query, not a trimmed one: a trailing space is how
    // the index is told the last word is finished rather than half typed, and
    // trimming here would quietly take that back.
    const query = this.query.get();
    return query.trim() ? this.index.search(query) : this.index.all();
  };

  /** Recomputes the visible list and announces it, if it actually moved. */
  private publish = (): void => {
    const next = this.visible();
    // `all()` hands back the same array until the notes change, so a re-read
    // that changed nothing is silent rather than an event every listener has
    // to diff.
    if (next === this.summaries.get()) {
      return;
    }

    this.summaries.set(next);
    this.ctx.emit("notes/changed", next);
  };

  /**
   * Replaces one row in the list.
   *
   * A write that returns the affected note's own summary has already said
   * everything a re-read would: no other note changed, so fetching all of them
   * to learn about one is a round trip for nothing.
   *
   * Position is left alone deliberately. The list is ordered by write time and
   * the write just moved this note to the front of it — but re-sorting here
   * would make the row leap to the top as a rename commits, and re-ranking it
   * would make the row you just renamed vanish from your own search.
   */
  private patch = (summary: NoteSummary): void => {
    // The index tracks every note, listed or not, so it is updated either way.
    this.index.upsert(summary);

    const summaries = this.summaries.get();
    const index = summaries.findIndex((entry) => entry.id === summary.id);
    if (index === -1) {
      // Not on screen — filtered out by the active search, or listed before
      // this note existed. The next read picks it up.
      return;
    }

    const next = [...summaries];
    next[index] = summary;
    this.summaries.set(next);
    this.ctx.emit("notes/changed", next);
  };

  /**
   * Runs a query.
   *
   * The results are on screen before this returns. They come out of the local
   * index, so there is nothing to wait for and nothing to debounce — which is
   * what searching costing no requests at all means in practice.
   */
  setQuery(query: string): void {
    this.query.set(query);
    this.publish();
  }

  /**
   * Opens a note.
   *
   * One request, for the note itself. The list is deliberately left alone: its
   * write-time ordering is the only thing a note switch could have moved, and
   * re-reading every summary to reorder rows the user is not looking at is not
   * worth a round trip. It catches up on the next write that does refresh it —
   * a create, a rename, or a delete.
   */
  async open(id: string): Promise<Note | null> {
    const response = await fetch(`/api/notes/${id}`).catch(() => null);
    if (!response?.ok) {
      this.current.set(null);
      return null;
    }

    const note = (await response.json()) as Note;
    this.current.set(note);
    this.ctx.emit("note/loaded", note);
    return note;
  }

  /** Adds a source of proposed notes. Removed when the plugin unloads. */
  propose(source: ProposeNotes): Disposer {
    return this.ctx.effect(() => this.proposals.add(source), "ctx.notes.propose()");
  }

  async create(): Promise<Note> {
    const response = await fetch("/api/notes", { method: "POST" });
    if (!response.ok) {
      throw new Error(`POST /api/notes failed: ${response.status}`);
    }

    const note = (await response.json()) as Note;
    await this.refresh();
    return note;
  }

  /**
   * Creates a note with a title already on it.
   *
   * Two writes, because that is what the API is: a note is created empty and
   * named after. It does not open the result — a caller that made a note in
   * order to link to it has work to do first, and opening would take the
   * document it has to edit out from under it.
   */
  async createNamed(title: string): Promise<Note> {
    const note = await this.create();
    await this.rename(note.id, title);

    // The title as it was actually stored: `rename` collapses whitespace and
    // caps the length, and a plugin may have rewritten it on the way through.
    const stored = this.index.all().find((summary) => summary.id === note.id);
    return stored ? { ...note, ...stored } : note;
  }

  /**
   * Creates a note and opens it.
   *
   * Both the sidebar button and the "New note" command go through here, so the
   * two cannot drift — and opening is what puts the caret in the editor.
   */
  async createAndOpen(): Promise<Note> {
    const note = await this.create();
    await this.open(note.id);
    return note;
  }

  /**
   * Writes the title.
   *
   * Passes through the `note/before-rename` waterfall first, so a plugin can
   * rewrite a title on its way to disk or refuse it outright.
   *
   * @returns false when a listener vetoed the write by returning without
   *   calling `next()`. The caller keeps its unsaved value, so a veto is a
   *   deferral rather than data loss.
   */
  async rename(noteId: string, title: string): Promise<boolean> {
    const draft: RenameDraft = { noteId, title };

    // Cooperative listeners mutate `draft` and delegate; a listener that owns
    // the decision short-circuits by never reaching this innermost callback.
    let committed = false;
    await this.ctx.waterfall("note/before-rename", draft, () => {
      committed = true;
    });

    if (!committed) {
      return false;
    }

    this.renameState.set("saving");

    try {
      const response = await fetch(`/api/notes/${noteId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: draft.title }),
      });
      if (!response.ok) {
        throw new Error(`PUT /api/notes/${noteId} failed: ${response.status}`);
      }

      const summary = (await response.json()) as NoteSummary;
      this.renameState.set("idle");

      // Keep the open note in step, so nothing later carries a stale title
      // back into the UI.
      const open = this.current.get();
      if (open?.id === noteId) {
        this.current.set({ ...open, title: summary.title });
      }

      // The response is this note's new summary, which is the whole of what a
      // rename changed — so the row is patched rather than the list re-read.
      // The new title reaches the index through it, and is searchable at once.
      this.patch(summary);
      this.ctx.emit("note/renamed", summary);
      return true;
    } catch (error) {
      this.renameState.set("error");
      throw error;
    }
  }

  async remove(id: string): Promise<void> {
    const response = await fetch(`/api/notes/${id}`, { method: "DELETE" });
    if (!response.ok) {
      throw new Error(`DELETE /api/notes/${id} failed: ${response.status}`);
    }

    if (this.current.get()?.id === id) {
      this.current.set(null);
    }
    // Dropped here as well as by the refresh below, so the row goes even if
    // that read fails — and so the cached index cannot outlive the note.
    this.index.remove(id);
    this.publish();
    // The document is local-first, so deleting it on the server is only half
    // the job — the browser is holding a copy too. Announced rather than done
    // here: note storage has no business knowing how the body is transported,
    // and reaching into `ctx.sync` from here would make the two services
    // mutually dependent and neither of them mountable.
    this.ctx.emit("note/deleted", id);
    await this.refresh();
  }
}
