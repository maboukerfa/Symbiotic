/**
 * The app server.
 *
 * Next.js route handlers cannot answer an HTTP upgrade, so a WebSocket endpoint
 * cannot be a route. Booting Next behind a plain `node:http` server puts both on
 * one port: `/api/sync/:id` goes to the Yjs rooms, and everything else — the app,
 * the JSON API, the plugin watcher's SSE stream, and the dev server's own
 * hot-reload socket — goes to Next untouched.
 */

import { createServer } from "node:http";
import next from "next";
import { WebSocketServer } from "ws";

import { backfillLinks } from "./persistence.ts";
import { flushAll, join, noteIdFrom } from "./sync.ts";

const dev = process.env.NODE_ENV !== "production";
const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.HOSTNAME ?? "localhost";

const app = next({ dev, hostname, port });
await app.prepare();

const handle = app.getRequestHandler();
// Next runs its own WebSocket for hot reload in dev. Handing it the upgrades
// that are not ours is what keeps that working behind a custom server. Both
// handlers have to be taken after `prepare`, which is what builds them.
const upgradeNext = app.getUpgradeHandler();

// Once, for notes whose bodies predate the link graph. Synchronous and before
// the first request on purpose: it is a handful of SQLite reads over documents
// that are already on disk, and serving `/api/links` from a half-built graph
// would be worse than the pause.
const scanned = backfillLinks();
if (scanned) {
  console.log(`> scanned ${scanned} note(s) for links`);
}

const server = createServer((request, response) => {
  void handle(request, response);
});

const sockets = new WebSocketServer({ noServer: true });

server.on("upgrade", (request, socket, head) => {
  const noteId = noteIdFrom(request);
  if (noteId === null) {
    void upgradeNext(request, socket, head);
    return;
  }

  sockets.handleUpgrade(request, socket, head, (connection) => {
    if (!join(connection, noteId)) {
      // 1008 is "policy violation" — the note does not exist, and a room for it
      // would persist to a row that is not there.
      connection.close(1008, "unknown note");
    }
  });
});

server.listen(port, () => {
  console.log(`> ready on http://${hostname}:${port}`);
  console.log(`> syncing notes over ws://${hostname}:${port}/api/sync/:id`);
});

/**
 * Rooms hold unwritten edits for up to the persist debounce. Flushing on the
 * way down is what makes Ctrl-C during a burst of typing safe.
 */
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (closing) {
      return;
    }
    closing = true;
    flushAll();
    server.close(() => process.exit(0));
    // A held-open WebSocket would keep `close` from ever calling back.
    for (const connection of sockets.clients) {
      connection.terminate();
    }
  });
}
