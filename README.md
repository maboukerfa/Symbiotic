# Symbiotic

A [BlockNote](https://www.blocknotejs.org/) note editor built the way
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) builds an
agent: features arrive as **plugins mounted into a [Cordis](https://github.com/cordiverse/cordis)
context**, registrations are **reversible effects**, and plugins **load, reload,
and unload while the app is running**.

Plugins are ordinary `.tsx` files in `plugins/`. Save one in your editor and the
change is live in the browser without a page reload.

```
plugins/
  word-count.tsx      ← edit here (or in the app's plugin panel)
  callout.tsx
  outline.tsx
       │
       │ save
       ▼
  chokidar watch → SSE → browser
       │
       ▼
  fiber.dispose() + ctx.plugin(next)
       │
       ▼
  UI updates in place
```

## Run it

```sh
pnpm install
pnpm dev          # http://localhost:3000
```

Notes are stored in SQLite (`data/symbiotic.db`); plugin source lives in
`plugins/`. Both paths are configurable — see `.env.example`.

`pnpm dev` runs `server/index.ts`, not `next dev`. Next.js route handlers cannot
answer an HTTP upgrade, so the WebSocket that carries note documents cannot be a
route — booting Next behind a plain `node:http` server puts both on one port.
Nothing else changes: hot reload, the API, and the plugin watcher's SSE stream
all still go to Next. The server file runs straight off TypeScript through
Node's type stripping, which is why its imports carry `.ts` extensions.

Open the plugin panel from the **“N plugins”** button in the status bar to
enable, disable, rename, edit, create, or delete plugins. Editing there writes
the same file on disk, so there is no privileged in-app edit path.

**Renaming** moves everything the id keys: the file, the plugin's entry in
`harness.json` (so it is not silently re-enabled and does not lose its config),
and the `export const name` inside the source — though only when that still
matches the old id, since a plugin that deliberately declares a different name
is left alone. Double-click a plugin's name to rename it; Escape cancels.

### In Docker

```sh
docker compose up --build     # http://localhost:3000
```
