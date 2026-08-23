/**
 * Server-sent events carrying plugin file changes.
 *
 * This is the hot-reload seam. The browser holds this stream open; when a file
 * in the plugin directory changes the client re-fetches that plugin and swaps
 * its fiber. Nothing here interprets the plugin — it only reports which ids
 * moved, so the reload policy stays entirely on the client.
 */

import { basename, extname } from "node:path";

import chokidar from "chokidar";

import { pluginDir } from "@/lib/plugin-files";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SOURCE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"];
const DEBOUNCE_MS = 80;
const KEEPALIVE_MS = 30_000;

export async function GET(request: Request) {
  const dir = pluginDir();
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // A watcher event can race the client disconnecting; enqueueing on a
      // closed controller throws, so every write goes through this guard.
      let open = true;
      const write = (chunk: string) => {
        if (!open) {
          return;
        }
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          open = false;
        }
      };

      const send = (event: string, data: unknown) =>
        write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      // Editors save by writing a temp file and renaming, which surfaces as
      // several events for one logical save. Coalesce them per id.
      const pending = new Map<string, string>();
      let timer: ReturnType<typeof setTimeout> | null = null;

      const flush = () => {
        timer = null;
        const changes = [...pending].map(([id, event]) => ({ id, event }));
        pending.clear();
        if (changes.length) {
          send("plugins/changed", { changes });
        }
      };

      const watcher = chokidar.watch(dir, {
        ignoreInitial: true,
        depth: 0,
        awaitWriteFinish: { stabilityThreshold: 60, pollInterval: 20 },
      });

      watcher.on("all", (event, path) => {
        const file = basename(path);
        // The entry list lives beside the sources; a toggle written by the API
        // must reload the tree too, but it has no single owning id.
        if (file === "harness.json") {
          pending.set("*", "config");
        } else if (SOURCE_EXTENSIONS.includes(extname(file)) && !file.startsWith(".")) {
          pending.set(basename(file, extname(file)), event);
        } else {
          return;
        }

        timer ??= setTimeout(flush, DEBOUNCE_MS);
      });

      watcher.on("error", (error) =>
        send("plugins/error", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );

      // Proxies drop idle streams; a comment frame is a no-op to EventSource.
      const keepalive = setInterval(() => write(": ping\n\n"), KEEPALIVE_MS);

      send("plugins/ready", { dir });

      const close = () => {
        if (!open) {
          return;
        }
        open = false;
        clearInterval(keepalive);
        if (timer) {
          clearTimeout(timer);
        }
        void watcher.close();
        try {
          controller.close();
        } catch {
          // Already closed by the runtime tearing the response down.
        }
      };

      request.signal.addEventListener("abort", close);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // Disables proxy buffering, which otherwise holds events until the
      // buffer fills and makes reloads look like they never arrived.
      "X-Accel-Buffering": "no",
    },
  });
}
