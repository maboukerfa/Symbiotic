/**
 * The Yjs sync endpoint.
 *
 * One room per note, addressed by note id. This speaks the same wire protocol
 * as `y-websocket`'s own server — sync messages framed by `y-protocols/sync`,
 * presence framed by `y-protocols/awareness` — because the client is the stock
 * `WebsocketProvider`. What is not stock is persistence: a room writes its state
 * into the app's SQLite file rather than into LevelDB, so notes stay in one
 * place and the search index stays current.
 */

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";

import { FRAGMENT, loadUpdate, noteExists, persist } from "./persistence.ts";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

/** Long enough to coalesce a burst of typing, short enough to survive a kill. */
const PERSIST_DEBOUNCE_MS = 500;
/** A room with nobody in it is kept briefly, so a reload does not reload SQLite. */
const EMPTY_ROOM_GRACE_MS = 30_000;
const PING_INTERVAL_MS = 25_000;

/** `readyState` values; `ws` does not export them as named constants. */
const OPEN = 1;

class Room {
  readonly doc = new Y.Doc();
  readonly awareness = new awarenessProtocol.Awareness(this.doc);
  /** Every connection, mapped to the awareness client ids it introduced. */
  readonly connections = new Map<WebSocket, Set<number>>();

  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  readonly noteId: string;
  private readonly onEmpty: (room: Room) => void;

  // Written out rather than declared as constructor parameter properties: this
  // file runs through Node's type stripping, which erases annotations but does
  // not synthesise the assignments that shorthand implies.
  constructor(noteId: string, onEmpty: (room: Room) => void) {
    this.noteId = noteId;
    this.onEmpty = onEmpty;

    const stored = loadUpdate(noteId);
    if (stored) {
      Y.applyUpdate(this.doc, stored);
    }

    // The local awareness client is not a participant — the server has no
    // cursor — so it never contributes a state and never needs broadcasting.
    this.awareness.setLocalState(null);

    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      syncProtocol.writeUpdate(encoder, update);
      // Back to everyone including the author: `y-prosemirror` needs the echo
      // to confirm the update was accepted, and a client filters out its own.
      this.broadcast(encoding.toUint8Array(encoder), origin);
      this.schedulePersist();
    });

    this.awareness.on(
      "update",
      (
        change: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown,
      ) => {
        const changed = [...change.added, ...change.updated, ...change.removed];

        // Track which connection owns which client id, so dropping a socket
        // can clear exactly the cursors it was responsible for.
        if (origin instanceof Object && this.connections.has(origin as WebSocket)) {
          const owned = this.connections.get(origin as WebSocket)!;
          for (const clientId of change.added) {
            owned.add(clientId);
          }
          for (const clientId of change.removed) {
            owned.delete(clientId);
          }
        }

        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(
          encoder,
          awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed),
        );
        this.broadcast(encoding.toUint8Array(encoder));
      },
    );
  }

  private broadcast(message: Uint8Array, _origin?: unknown): void {
    for (const connection of this.connections.keys()) {
      send(connection, message);
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer) {
      return;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flush();
    }, PERSIST_DEBOUNCE_MS);
  }

  /** Writes now, whatever the debounce was waiting for. */
  flush(): void {
    if (this.destroyed) {
      return;
    }
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    try {
      if (!persist(this.noteId, this.doc)) {
        // The note was deleted underneath us. Nothing here can be saved, and
        // holding the room open would only re-create the row on the next edit.
        this.close();
      }
    } catch (error) {
      // A failed write must not take the room down: clients keep their state,
      // and the next edit schedules another attempt.
      console.error(`[sync] ${this.noteId}: could not persist`, error);
    }
  }

  add(connection: WebSocket): void {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    this.connections.set(connection, new Set());
  }

  remove(connection: WebSocket): void {
    const owned = this.connections.get(connection);
    if (!owned) {
      return;
    }
    this.connections.delete(connection);
    // Their cursors leave with them; this broadcasts the removal.
    awarenessProtocol.removeAwarenessStates(this.awareness, [...owned], null);

    if (this.connections.size === 0) {
      this.flush();
      // Held briefly rather than torn down: a reload reconnects within a
      // second, and rebuilding the doc from SQLite each time would drop the
      // undo history along with it.
      this.closeTimer = setTimeout(() => this.close(), EMPTY_ROOM_GRACE_MS);
    }
  }

  close(): void {
    if (this.destroyed) {
      return;
    }
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    this.destroyed = true;
    this.awareness.destroy();
    this.doc.destroy();
    this.onEmpty(this);
  }
}

const rooms = new Map<string, Room>();

function send(connection: WebSocket, message: Uint8Array): void {
  if (connection.readyState !== OPEN) {
    return;
  }
  try {
    connection.send(message);
  } catch {
    // A socket that died between the check and the write. The close handler
    // will clean it out of the room.
    connection.close();
  }
}

/**
 * Attaches a socket to a note's room.
 *
 * @returns false when the note does not exist, so the caller can reject the
 *   socket rather than open a room that nothing will ever persist to.
 */
export function join(connection: WebSocket, noteId: string): boolean {
  let room = rooms.get(noteId);
  if (!room) {
    if (!noteExists(noteId)) {
      return false;
    }
    room = new Room(noteId, (closed) => {
      if (rooms.get(closed.noteId) === closed) {
        rooms.delete(closed.noteId);
      }
    });
    rooms.set(noteId, room);
  }

  room.add(connection);
  connection.binaryType = "arraybuffer";

  connection.on("message", (data: ArrayBuffer | Buffer) => {
    try {
      handleMessage(room, connection, new Uint8Array(data as ArrayBuffer));
    } catch (error) {
      console.error(`[sync] ${noteId}: bad message`, error);
    }
  });

  // A dropped connection that never sends a close frame — a laptop lid, a
  // vanished network — would otherwise sit in the room forever, holding a
  // cursor nobody is behind.
  let alive = true;
  connection.on("pong", () => {
    alive = true;
  });
  const ping = setInterval(() => {
    if (!alive) {
      clearInterval(ping);
      connection.terminate();
      return;
    }
    alive = false;
    try {
      connection.ping();
    } catch {
      clearInterval(ping);
      connection.terminate();
    }
  }, PING_INTERVAL_MS);

  const leave = () => {
    clearInterval(ping);
    room.remove(connection);
  };
  connection.on("close", leave);
  connection.on("error", leave);

  // Step 1 of the sync handshake: tell the client what we have so it can send
  // back what we are missing.
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  syncProtocol.writeSyncStep1(encoder, room.doc);
  send(connection, encoding.toUint8Array(encoder));

  const states = room.awareness.getStates();
  if (states.size > 0) {
    const awarenessEncoder = encoding.createEncoder();
    encoding.writeVarUint(awarenessEncoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      awarenessEncoder,
      awarenessProtocol.encodeAwarenessUpdate(room.awareness, [...states.keys()]),
    );
    send(connection, encoding.toUint8Array(awarenessEncoder));
  }

  return true;
}

function handleMessage(room: Room, connection: WebSocket, data: Uint8Array): void {
  const decoder = decoding.createDecoder(data);
  const messageType = decoding.readVarUint(decoder);

  if (messageType === MESSAGE_SYNC) {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    // Passing the connection as the transaction origin is what keeps the
    // update from being echoed back to its author as if it were remote.
    syncProtocol.readSyncMessage(decoder, encoder, room.doc, connection);
    // Length 1 means the reply is just the message-type byte — nothing to say.
    if (encoding.length(encoder) > 1) {
      send(connection, encoding.toUint8Array(encoder));
    }
    return;
  }

  if (messageType === MESSAGE_AWARENESS) {
    awarenessProtocol.applyAwarenessUpdate(
      room.awareness,
      decoding.readVarUint8Array(decoder),
      connection,
    );
  }
}

/** The note id in `/api/sync/<id>`, or null if this is not a sync request. */
export function noteIdFrom(request: IncomingMessage): string | null {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  const match = /^\/api\/sync\/([^/]+)$/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

/** Writes every open room. Called on the way down so a restart loses nothing. */
export function flushAll(): void {
  for (const room of rooms.values()) {
    room.flush();
  }
}

export { FRAGMENT };
