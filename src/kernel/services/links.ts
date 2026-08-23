"use client";

import { Context, Service } from "cordis";

import { Cell } from "../registry";
import type { NoteLink } from "../types";

/**
 * How long after a keystroke the graph is re-read.
 *
 * Longer than the sync server's own persist debounce, because that write is
 * what produces the edges — re-reading sooner would fetch the graph as it was
 * before the edit that prompted it.
 */
const REFRESH_DELAY = 1200;

/**
 * The edge list, indexed both ways.
 *
 * A plain class rather than fields on the service: Cordis calls service methods
 * with a shadow `this`, so a service that reassigns its own fields writes to the
 * shadow and loses them. Everything mutable lives in here, reached through one
 * field that is only ever read.
 */
class LinkGraph {
  /** note id → the notes it points at. */
  #outbound = new Map<string, string[]>();
  /** note id → the notes pointing at it. */
  #inbound = new Map<string, string[]>();

  replaceAll(edges: readonly NoteLink[]): void {
    this.#outbound = new Map();
    this.#inbound = new Map();

    for (const edge of edges) {
      push(this.#outbound, edge.from, edge.to);
      push(this.#inbound, edge.to, edge.from);
    }
  }

  outbound(noteId: string): readonly string[] {
    return this.#outbound.get(noteId) ?? EMPTY;
  }

  inbound(noteId: string): readonly string[] {
    return this.#inbound.get(noteId) ?? EMPTY;
  }

  /** Forgets a note entirely — its own edges, and everyone's edges to it. */
  remove(noteId: string): void {
    for (const target of this.#outbound.get(noteId) ?? []) {
      drop(this.#inbound, target, noteId);
    }
    for (const source of this.#inbound.get(noteId) ?? []) {
      drop(this.#outbound, source, noteId);
    }
    this.#outbound.delete(noteId);
    this.#inbound.delete(noteId);
  }
}

/** Shared, so an unlinked note's two lookups do not allocate two arrays. */
const EMPTY: readonly string[] = [];

function push(index: Map<string, string[]>, key: string, value: string): void {
  const existing = index.get(key);
  if (existing) {
    existing.push(value);
  } else {
    index.set(key, [value]);
  }
}

function drop(index: Map<string, string[]>, key: string, value: string): void {
  const existing = index.get(key);
  if (!existing) {
    return;
  }
  const next = existing.filter((entry) => entry !== value);
  if (next.length) {
    index.set(key, next);
  } else {
    index.delete(key);
  }
}

/**
 * Which note points at which.
 *
 * The graph is *in* the documents — a mention stores a note id, so the edges
 * have always been there — but a browser only ever holds the open note's body,
 * so it cannot see them. The sync server extracts them as it persists each
 * document and this reads the result back whole.
 *
 * That split is the whole design. "What does this note link to" is answerable
 * from the open editor and always has been; "what links to this note" is a
 * question about documents this side of the app has never seen, and no amount
 * of cleverness here would have answered it.
 *
 * Ids only, in both directions. Titles come from `ctx.notes`, which already has
 * every one of them — so a rename moves every label in the graph without this
 * service hearing about it, the same way it moves every mention chip.
 */
export class LinksService extends Service {
  // Reads the note list to decide when the graph could have moved, and to let
  // callers resolve an id without a second service.
  static inject = ["notes"];

  /** Every edge, as last read. Subscribed to by anything drawing the graph. */
  readonly edges = new Cell<readonly NoteLink[]>([]);
  /** False until the first read lands, so a panel can tell empty from unread. */
  readonly loaded = new Cell<boolean>(false);

  private readonly graph = new LinkGraph();

  constructor(ctx: Context) {
    super(ctx, "links");

    ctx.effect(() => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const soon = () => {
        if (timer) {
          clearTimeout(timer);
        }
        timer = setTimeout(() => void this.refresh(), REFRESH_DELAY);
      };

      // Opening a note is when its backlinks are about to be looked at, so the
      // graph is re-read then rather than polled.
      const opened = ctx.on("note/loaded", () => void this.refresh());
      // An edit can only have changed the open note's *outbound* edges, and the
      // server has to write them before they can be read — hence the delay
      // rather than a derivation from the editor. It costs one small request
      // per typing pause, which is the same shape as the note list's own reads.
      const edited = ctx.on("editor/changed", soon);
      // A deleted note takes its edges with it, and the backlinks of everything
      // it pointed at just got shorter. Dropped locally first so the UI is
      // right before the request answers, and cannot be left wrong if it fails.
      const deleted = ctx.on("note/deleted", (noteId) => {
        this.graph.remove(noteId);
        this.edges.set(
          this.edges.get().filter((edge) => edge.from !== noteId && edge.to !== noteId),
        );
        void this.refresh();
      });

      return () => {
        if (timer) {
          clearTimeout(timer);
        }
        opened();
        edited();
        deleted();
      };
    }, "link graph");
  }

  /**
   * Re-reads the graph.
   *
   * A failure is swallowed deliberately. The edge list is a convenience over a
   * document set that is still perfectly readable without it, so a backlinks
   * panel going stale offline is the right failure — and clearing it would
   * claim, wrongly, that nothing links here.
   */
  async refresh(): Promise<void> {
    try {
      const response = await fetch("/api/links");
      if (!response.ok) {
        throw new Error(`GET /api/links failed: ${response.status}`);
      }

      const edges = (await response.json()) as NoteLink[];
      this.graph.replaceAll(edges);
      this.edges.set(edges);
      this.loaded.set(true);
      this.ctx.emit("links/changed", edges);
    } catch (error) {
      this.ctx.logger("links").warn(error);
    }
  }

  /** The notes pointing at this one. Ids, newest-first order not guaranteed. */
  backlinks(noteId: string): readonly string[] {
    return this.graph.inbound(noteId);
  }

  /** The notes this one points at. */
  outbound(noteId: string): readonly string[] {
    return this.graph.outbound(noteId);
  }
}
