"use client";

import { Context, Service } from "cordis";
import { IndexeddbPersistence } from "y-indexeddb";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";

import { Cell } from "../registry";

/**
 * The Yjs fragment BlockNote binds to. Must match the sync server's.
 */
const FRAGMENT = "blocknote";
const SYNC_PATH = "/api/sync";
/** Where this browser's collaborator identity is kept, so it survives a reload. */
const IDENTITY_KEY = "harness:identity";

/**
 * Cursor colours. Picked for legibility against both themes rather than for
 * variety — a cursor is a 2px line, so a washed-out one is an invisible one.
 */
const COLORS = [
  "#e8590c",
  "#2f9e44",
  "#1971c2",
  "#9c36b5",
  "#c2255c",
  "#0c8599",
] as const;

export type SyncStatus = "idle" | "connecting" | "connected" | "offline" | "paused";

export type Collaborator = { name: string; color: string };

/**
 * A collaborator on one connection.
 *
 * Identity is per browser, not per tab, so two windows of the same browser are
 * the same person twice over. `clientId` is what tells them apart — and it is
 * what anything rendering a list of peers has to key on, because a name is not
 * unique and never was.
 */
export type Peer = Collaborator & { clientId: number };

/** One note's live document and the two things keeping it alive. */
export type SyncRoom = {
  noteId: string;
  doc: Y.Doc;
  fragment: Y.XmlFragment;
  provider: WebsocketProvider;
  persistence: IndexeddbPersistence;
};

function readIdentity(): Collaborator {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(IDENTITY_KEY) ?? "null");
    const identity = stored as Collaborator | null;
    if (identity && typeof identity.name === "string" && typeof identity.color === "string") {
      return identity;
    }
  } catch {
    // Blocked or corrupt storage. A fresh identity every session is a cosmetic
    // loss, not a functional one.
  }

  const identity: Collaborator = {
    name: `Editor ${Math.random().toString(36).slice(2, 6)}`,
    color: COLORS[Math.floor(Math.random() * COLORS.length)],
  };
  try {
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(identity));
  } catch {
    // Same again — the identity just will not persist.
  }
  return identity;
}

function socketUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${SYNC_PATH}`;
}

/**
 * The live document and its transport.
 *
 * A note's body is a Yjs document now, not a JSON blob behind a debounced PUT.
 * Two consequences shape everything here. Edits are *merged* rather than
 * overwritten, so two windows on one note converge instead of racing; and the
 * document is local-first, because IndexedDB holds it whether or not the server
 * is reachable. What used to be a queue of unsent writes is now just a provider
 * that has not connected yet.
 *
 * The room outlives the editor on purpose. A plugin toggling a block type
 * rebuilds the BlockNote instance, and rebinding the document to a new editor
 * must not mean tearing down the connection under it.
 */
export class SyncService extends Service {
  // Declared rather than assumed: Cordis refuses a service reached without it,
  // and this one watches `ctx.notes.current` so a room follows the open note.
  // The dependency only points this way — a deleted note reaches us as an
  // event, so note storage never has to know that syncing exists.
  static inject = ["notes"];

  /** The open note's room, or null when no note is open. */
  readonly room = new Cell<SyncRoom | null>(null);
  readonly status = new Cell<SyncStatus>("idle");
  /** True while syncing is suspended; edits still land locally. */
  readonly paused = new Cell<boolean>(false);
  /** Everyone else editing the open note, one entry per connection. */
  readonly peers = new Cell<readonly Peer[]>([]);
  /** False until the open note's document has loaded from somewhere. */
  readonly ready = new Cell<boolean>(false);

  readonly identity = readIdentity();

  // Plain `private`: Cordis calls service methods with a shadow `this`, and an
  // ECMAScript private field brand-checks the instance.
  private teardown: (() => void) | null = null;

  constructor(ctx: Context) {
    super(ctx, "sync");

    ctx.effect(() => {
      // The room follows the open note from here rather than from the editor.
      // Two reasons: opening one during a render would write to these cells
      // mid-render and update the status bar out from under React, and a note
      // the editor refuses to mount still needs its room closed — otherwise
      // the connection, and the cursor other people can see, would outlive the
      // document being open.
      const follow = () => {
        const note = ctx.notes.current.get();
        if (note) {
          this.open(note.id);
        } else {
          this.close();
        }
      };
      const dispose = ctx.notes.current.subscribe(follow);
      follow();
      // Deleting a note has to reach IndexedDB too, or the browser keeps a copy
      // of a note the server no longer has.
      const forgotten = ctx.on("note/deleted", (noteId) => void this.forget(noteId));
      return () => {
        dispose();
        forgotten();
        this.close();
      };
    }, "sync rooms");
  }

  /**
   * The room for a note, opening one if needed.
   *
   * Idempotent per note, so re-opening the note already open is a no-op and
   * only a genuine switch tears the previous room down. That is what lets a
   * plugin toggling a block type rebuild the editor without disturbing the
   * connection underneath it.
   */
  open = (noteId: string): SyncRoom => {
    const existing = this.room.get();
    if (existing?.noteId === noteId) {
      return existing;
    }
    this.close();

    const doc = new Y.Doc();
    const persistence = new IndexeddbPersistence(`harness-note-${noteId}`, doc);
    const provider = new WebsocketProvider(socketUrl(), noteId, doc, {
      // Reconnects are the provider's job, with its own backoff. This is the
      // whole of what the old unsent-writes queue did, minus the bookkeeping.
      connect: true,
    });

    provider.awareness.setLocalStateField("user", this.identity);

    const room: SyncRoom = {
      noteId,
      doc,
      fragment: doc.getXmlFragment(FRAGMENT),
      provider,
      persistence,
    };

    this.status.set("connecting");
    this.paused.set(false);
    this.ready.set(false);
    this.peers.set([]);

    const onLocal = () => this.ready.set(true);
    const onStatus = ({ status }: { status: string }) => {
      if (this.paused.get()) {
        return;
      }
      const next: SyncStatus = status === "connected" ? "connected" : "connecting";
      this.status.set(next);
      this.ctx.emit("sync/status", next, noteId);
    };
    const onSync = (synced: boolean) => {
      if (synced) {
        this.ready.set(true);
      }
    };
    const onConnectionClose = () => {
      if (!this.paused.get()) {
        this.status.set("offline");
        this.ctx.emit("sync/status", "offline", noteId);
      }
    };
    const onAwareness = () => this.publishPeers(room);
    const onUpdate = (_update: Uint8Array, origin: unknown) => {
      // Nothing is fetched here. The note list holds titles only, and a title
      // cannot change through the document, so an edit — yours or someone
      // else's — leaves every summary in it still correct.
      if (origin === provider) {
        this.ctx.emit("sync/received", noteId);
      }
    };

    persistence.on("synced", onLocal);
    provider.on("status", onStatus);
    provider.on("sync", onSync);
    provider.on("connection-close", onConnectionClose);
    provider.on("connection-error", onConnectionClose);
    provider.awareness.on("change", onAwareness);
    doc.on("update", onUpdate);

    // Published last: a subscriber that renders the room must not see it before
    // its listeners are attached.
    this.room.set(room);

    this.teardown = () => {
      persistence.off("synced", onLocal);
      provider.off("status", onStatus);
      provider.off("sync", onSync);
      provider.off("connection-close", onConnectionClose);
      provider.off("connection-error", onConnectionClose);
      provider.awareness.off("change", onAwareness);
      doc.off("update", onUpdate);
    };

    this.ctx.emit("sync/opened", room);
    return room;
  };

  /** The open room, or null between notes. */
  current = (): SyncRoom | null => this.room.get();

  /**
   * Suspends syncing.
   *
   * Editing carries on — the document is local-first, so keystrokes go to the
   * Y.Doc and to IndexedDB regardless. What stops is the connection, and
   * resuming merges everything typed meanwhile rather than replaying it as a
   * series of writes that could clobber someone else's.
   */
  pause = (): void => {
    const room = this.room.get();
    if (!room || this.paused.get()) {
      return;
    }
    this.paused.set(true);
    this.status.set("paused");
    room.provider.disconnect();
    this.ctx.emit("sync/status", "paused", room.noteId);
  };

  resume = (): void => {
    const room = this.room.get();
    if (!room || !this.paused.get()) {
      return;
    }
    this.paused.set(false);
    this.status.set("connecting");
    room.provider.connect();
    this.ctx.emit("sync/status", "connecting", room.noteId);
  };

  toggle = (): void => (this.paused.get() ? this.resume() : this.pause());

  close = (): void => {
    this.teardown?.();
    this.teardown = null;

    const room = this.room.get();
    this.room.set(null);
    if (!room) {
      return;
    }

    // Order matters: the provider clears this client's cursor for everyone else
    // as it goes, which it cannot do once the doc underneath it is gone.
    room.provider.destroy();
    void room.persistence.destroy();
    room.doc.destroy();

    this.ready.set(false);
    this.peers.set([]);
    this.status.set("idle");
    this.paused.set(false);
  };

  /**
   * Drops a note's local copy.
   *
   * Deleting a note has to reach IndexedDB too: the document is local-first, so
   * a leftover store would be a copy of a note the server no longer has.
   */
  forget = async (noteId: string): Promise<void> => {
    if (this.room.get()?.noteId === noteId) {
      this.close();
    }

    // A throwaway doc, purely to address the store by name. `clearData` deletes
    // the database and disposes the persistence with it.
    const doc = new Y.Doc();
    const persistence = new IndexeddbPersistence(`harness-note-${noteId}`, doc);
    try {
      await persistence.clearData();
    } catch {
      // The note is gone from the server either way; a stranded local store is
      // never reopened, because nothing lists it any more.
    }
    doc.destroy();
  };

  private publishPeers = (room: SyncRoom): void => {
    const local = room.provider.awareness.clientID;
    const peers: Peer[] = [];

    for (const [clientId, state] of room.provider.awareness.getStates()) {
      if (clientId === local) {
        continue;
      }
      const user = (state as { user?: Collaborator } | undefined)?.user;
      if (user?.name && user.color) {
        peers.push({ ...user, clientId });
      }
    }

    this.peers.set(peers);
  };

}
