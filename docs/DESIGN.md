# Symbiotic — design notes

The long-form companion to the [README](../README.md): why the app is built
the way it is, and what a plugin can reach.

## In Docker

The image builds `.next` and then runs the same `server/index.ts`, as
TypeScript, under the same Node — the type stripping the README describes is a
property of the runtime, so containerising it does not turn it into a compile
step. Node 22.18 is the floor; the base image is pinned well past it.

The dependency tree ships whole rather than pruned to production. Next reads
`next.config.ts` when the server starts, and reading a TypeScript config takes
the TypeScript compiler with it — `typescript` is a runtime dependency here in
everything but how it is declared.

Two paths are mounted rather than left inside the container. `plugins/` is
bind-mounted from the checkout, so plugin source stays what it is everywhere
else here — files in your own editor, watched, hot-reloaded into the browser.
Notes go to a named volume instead, because SQLite in WAL mode depends on file
locking that virtualised bind mounts do not reliably provide. `docker compose
down` keeps them; `docker compose down -v` is what deletes them.

The image does run on its own — `docker run -p 3000:3000 symbiotic` —
with the example plugins baked in and the database inside the container.

Creator mode picks up `LLM_API_KEY` from your `.env` at run time. The file
is in `.dockerignore`, so the key is never baked into a layer.

One thing to adjust for your host: on Linux, drop `CHOKIDAR_USEPOLLING` from
the compose file — inotify crosses a bind mount natively there, and polling is
only needed where Docker runs inside a VM.

Writing to `plugins/` used to be a second one, and is now handled in the image.
A bind mount carries the host's numeric ownership through untouched, so the
`chown` in the Dockerfile is shadowed by your checkout, and a server running as
uid 1000 cannot write a directory owned by anybody else — which is every Linux
host where your account is not uid 1000. The container cannot chown its way out
of that either: those are files in your checkout, and rewriting their ownership
to start a container would be a hostile thing to do. So the user moves to the
directory instead. The entrypoint reads who owns the plugin directory and
becomes them, after first moving the container's own state — the notes volume,
Next's cache — to that uid as well, since a named volume takes its ownership
from the image and would otherwise be left behind. Plugin files the app writes
land owned by you rather than by root, and nothing needs setting on the host.

Passing an explicit `user:` to the service turns all of that off and runs the
server as exactly who you named. A plugin directory owned by root is the one
case the entrypoint cannot improve on — root is the only user that can write
there — so it warns and stays root rather than starting a server that cannot
save a plugin.

## What is a plugin

The same shape a dsh plugin has:

```tsx
import type { Context } from "@/kernel";

export const name = "word-count";

// Services this plugin needs. It stays unmounted until they all exist, and
// unloads again if one goes away. Load order is a consequence of dependencies,
// never of list position.
export const inject = ["ui", "editor"];

export function apply(ctx: Context) {
  ctx.ui.slot("statusbar.left", WordCount);
}
```

A default export works too, including a `Service` subclass, if your plugin wants
to publish a service of its own for other plugins to `inject`.

**Every registration returns a disposer and is owned by the plugin's fiber.**
You never write teardown code: unloading the plugin removes its slots, commands,
menu items, block types, event listeners, and anything you registered through
`ctx.effect()`.

```tsx
// Injected stylesheet, removed automatically when the plugin unloads.
ctx.effect(() => {
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.append(style);
  return () => style.remove();
}, "my styles");
```

## Title and body are separate

The `title` column is authored, not derived. The editor has a dedicated title
field above the document, and typing in the body never rewrites it.

An empty title is a real state. `NoteSummary` is `{ id, title, updatedAt }` and
nothing more: the sidebar shows `title`, or a greyed `"Untitled"` when there is
none. It does not borrow a line of the body, and it shows no excerpt — see
[The note list holds titles only](#the-note-list-holds-titles-only).

`PUT /api/notes/:id` writes the title and nothing else — a request carrying
`content` is refused rather than ignored, because the body lives in a Yjs
document now and reaches SQLite over the WebSocket. Titles are the whole of
what search reads, and it reads them in the browser — see [Search is ranked, and
local](#search-is-ranked-and-local). Renames go through the
`note/before-rename` waterfall, which is the one remaining place a plugin can
rewrite or veto a write.

That split is deliberate rather than incidental. A title is a single
low-frequency write with no concurrent editing to reconcile, which is exactly
the case a CRDT buys nothing for; a document being typed into by two people at
once is exactly the case it is for.

Enter or Down in the title field continues into the body, so it still behaves
like the document's first line even though it no longer is one.

**A title is written when it is finished, not while it is being typed.** Enter
commits it, and so does leaving the field — by clicking away, tabbing, or
continuing into the body. Nothing is debounced: a title is what the sidebar and
the search index read, and half a title is neither, so writing every prefix on
the way to "Quarterly planning" would be fifteen renames nobody meant. The two
exits that fire no blur — closing the tab, and opening another note while the
caret is still in the field — commit from the component's cleanup instead, so a
title typed and abandoned is not lost.

An in-document H1 is sized to match the page title. Both read from
`--title-size`, and the rest of BlockNote's heading ramp is derived from it, so
the two cannot drift and H2 stays below H1.

Under the title sits the last-written time — `Last update: 2 minutes ago` —
with the exact date as a hover tooltip on the whole line. A rule separates the two
from the body. It is drawn on the wrapper rather than as a border on the input
so it can be inset to BlockNote's 54px content padding and line up with the
text; its 75% is mixed into the colour, since `opacity` would fade the title
along with the rule.

## The body is a CRDT

There is no save. A note's document is a [Yjs](https://github.com/yjs/yjs) doc
bound to ProseMirror by [`y-prosemirror`](https://github.com/yjs/y-prosemirror),
which BlockNote wires up for you through `withCollaboration` — BlockNote sits on
TipTap, TipTap sits on ProseMirror, and this is the seam where Yjs slots
underneath all three.

```
keystroke
    │
    ├─► Y.Doc ──► IndexedDB          (local, immediate, survives a reload)
    │      │
    │      └───► WebsocketProvider ──► ws://…/api/sync/:noteId
    │                                        │
    │                                    one room per note
    │                                        │
    │                          ┌─────────────┴─────────────┐
    │                          ▼                           ▼
    │                    other clients            SQLite: ydoc BLOB
    │                                             + block_types
    └─► editor/changed (plugins)
```

Three things follow from that, and they are the whole reason for the change:

- **Concurrent edits merge.** Two windows on one note converge instead of
  racing. The old whole-document `PUT` was last-writer-wins, so whichever tab
  typed last silently erased the other.
- **The document is local-first.** `y-indexeddb` holds it in the browser, so
  edits made while the server is away are durable, not just buffered in memory,
  and merge when it returns. Reconnection and backoff are the provider's job —
  the `localStorage` queue that used to do this is gone.
- **Nothing is waiting on a round trip.** A keystroke is committed locally
  before anything touches the network.

The status bar reports the transport: `Synced`, `Connecting…`,
`Offline — editing locally`, or `Sync paused`, plus a dot per other person in
the document. Their cursors are drawn inline, in the same colour.

One honest limit: the app itself is still served by that server. The *document*
survives an outage, but you cannot reload the page while the server is down —
there is no offline shell to load it from. Keep the tab open and it reconnects
on its own.

### What the server stores

The Yjs state is the note. `notes.ydoc` holds the encoded document, re-encoded
whole on each write so garbage-collected tombstones do not grow it without
bound. One projection is derived on the same beat, so the part of the app that
is not an editor can still read a plain column:

- `block_types` — every ProseMirror node and mark the document uses.

It comes from walking the Y fragment through `yXmlFragmentToProsemirrorJSON`,
which is a pure function — no DOM, no editor, no BlockNote on the server.

It is never *rendered*: nothing in the UI draws from the body except the editor
itself. It exists for the check in [Refusing a note it cannot
render](#refusing-a-note-it-cannot-render), which has to happen before an
editor is built.

There used to be a second projection. `plaintext` flattened the document to
text so `GET /api/notes?q=` could match a word only the body has; search is an
index over titles in the browser now, that query is gone, and a column written
on every update and read by nobody is a cost with no benefit — so it is
dropped, along with the flattening walk that fed it.

The `notes` table is `id, title, created_at, updated_at, ydoc, block_types`.
The pre-Yjs `content` JSON column is gone too — it survived one release as the
seed that carried an old note into its first Y.Doc, and that migration is over.
`getNote` no longer returns a body at all: a client reads the document by
connecting to the note's room.

`db.ts` drops both on open, on different terms. `plaintext` goes
unconditionally: it was derived from the Yjs state on every write, and that
state is still in `ydoc`, so nothing is lost that a walk could not recompute.
`content` is guarded, because it cannot be.
A note with `ydoc IS NULL` and real `content` was never opened under sync, and
nothing on the server can convert it — building the Yjs state needs the
editor's schema, which is assembled from plugins in the browser. Such a
database keeps the column and logs which notes are why, rather than dropping
them quietly.

### The note list holds titles only

The sidebar shows a title per note — or a greyed `"Untitled"` — and nothing
else. No excerpt, and no borrowed first line of the body — searching included.

That is a consequence of the body being a CRDT rather than a style choice. A
summary field derived from the document is stale one keystroke after it is
fetched, so a sidebar showing one has to keep re-fetching `/api/notes` while you
type. It did: a request every 700ms of typing, for a preview nobody reads while
writing, in an app whose whole point is that edits no longer need a round trip.

So `NoteSummary` is `{ id, title, updatedAt }`, and every one of those moves
only on a rename, a create, or a delete. `GET /api/notes` now fires on a
create, a delete, and a search — and nothing else:

| doing this | costs |
|---|---|
| typing in the body | nothing |
| typing in the search box | nothing — titles are ranked in the browser |
| opening a note | `GET /api/notes/:id` |
| renaming | `PUT /api/notes/:id` |
| creating, deleting | `GET /api/notes` |

A rename is the interesting one. `PUT` already answers with that note's new
summary, which is the entire difference a rename makes — so the row is patched
in place from the response rather than re-reading every other note to learn
about one. Its position in the list is left alone: renaming commits on Enter or
on leaving the field, and re-sorting would make the row jump as the title lands.

Two consequences worth knowing:

- **The list does not reorder as you work.** It is sorted by write time, and
  nothing short of a create, delete, or search re-reads that order — so a note
  edited and navigated away from keeps its old position until one of those
  happens. Not reshuffling under the cursor is the better behaviour anyway; the
  cost is that "most recent" is only accurate as of the last of those events.
- **Search reads titles and nothing else.** A note is found by what it is
  called, not by a word buried in it. That is the cost of the list being titles
  only — the browser holds every title and can rank them without asking, and it
  holds no body text at all to match against.

`Last update: …` under the title comes from the Y.Doc rather than the list: any
update on it means the sync server is about to persist. It is held in a ref and
repainted on the existing 30s tick, so a keystroke does not re-render it.

### Search is ranked, and local

**⌘K** opens the search palette; the sidebar's box runs the same search.
Neither touches the network — searching costs no requests at all. Every title
the server listed is held in a **BM25 index in the browser**, cached in
IndexedDB, and a query is scored against it and drawn on the keystroke.

That falls out of the list being titles only. The sidebar already holds every
title — it has to, to draw itself — so asking the server to filter them was a
round trip to learn something the client knew, once per keystroke.

**What BM25 buys over `LIKE '%q%'` is an order.** Substring matching answers
whether a note matches, so every hit came back in write order, and a note that
merely mentions "quarterly" somewhere in its body could sit above the note
actually called *Quarterly planning*. BM25 answers how *well* each note
matches:

- a rare word counts for more than a common one (idf),
- a repeat counts for less than the first occurrence (saturation, `k1 = 1.2`),
- a hit in a short title counts for more than the same hit in a long one
  (length normalisation, `b = 0.75`) — over titles this is the term doing most
  of the work, because a three-word title is mostly signal and a fifteen-word
  one is mostly not.

So `plan` ranks *Plan*, then *Quarterly planning*, then *Plan for the quarterly
offsite, including the planning of the planning*.

Two departures from the textbook, both because this is a filter read on every
keystroke rather than a query someone submits and waits on:

- **Every term must match.** Classic BM25 is disjunctive and merely ranks a
  one-of-three-terms note below a three-of-three one. In a filter, typing
  another word has to *narrow* — a list that grows as you refine it reads as
  broken whatever order it is in.
- **The last word matches as a prefix**, so `quar` finds *Quarterly* before the
  word is finished. Its idf comes from the documents holding *any* completion
  of it, which is what keeps a prefix everything starts with from scoring as a
  rare term. A trailing space says the word is finished: `quar ` matches
  nothing.

Accents fold, so `cafe` finds *Café menu ideas*. An untitled note is not a
document in the index at all — there is nothing in it to match, and counting it
would drag down the average length every score is normalised against.

**Titles are the whole of it.** A note is found by what it is called; a word
that appears only in its body will not find it. The server used to match a
`plaintext` column with a `LIKE` and hand back the notes it hit, ranked by
nothing in particular — that clause, the request behind it, `GET /api/notes?q=`,
and the column itself are all gone. The note list is fetched whole and searched
where it is displayed.

What that costs is real and worth stating: bodies are not searchable. What it
buys is that a search is a function of state the browser already has, so it
cannot be slow, cannot be stale against a request in flight, cannot disagree
with itself between two surfaces, and works with the server switched off.

**The index is a cache, and is treated as one.** `search/store.ts` keeps a
single record in an IndexedDB database (`harness-search`): every summary, plus
the postings and document lengths — the index itself, not the titles to rebuild
it from. Writes are debounced 500ms and skipped when nothing actually changed.

It is loaded before the first `GET /api/notes`, and the server's list then
overwrites it without ceremony. A record written by a build with a different
tokenizer is ignored (`INDEX_VERSION`), a corrupt one is logged and dropped, and
every storage failure — a private window, a full quota — degrades to "no cache"
rather than to an error. Nothing is ever *only* there.

What it buys is the first paint, and the offline case. Boot with the server down
and the app still lists, searches, and opens every note from the last read; boot
with no cache *and* no server and it still fails, rather than presenting an empty
note list as the truth.

`Bm25Index` and `tokenize` are exported from `@/kernel`, so a plugin can rank
something of its own — a command palette, a tag list — the same way.

### Refusing a note it cannot render

`block_types` is what the editor checks before it mounts. If the document uses a
type the loaded plugins do not provide, the editor is not created and the note
is shown as blocked — the same guard as before, but it matters more now: an
editor whose schema is missing a node type would not merely truncate its own
save, it would rewrite the shared document for everyone.

The check compares against the assembled ProseMirror schema rather than the
block registry, because the server reports raw node names — table internals and
marks included. Getting that set means building a throwaway editor from the
schema, since collaboration binds an editor to the fragment the moment it is
created, and the check has to come first.

This guard is also what decides which block types can be plugins at all. A type
only a plugin provides is a type that disappears when the plugin is disabled,
and every note using it stops opening — acceptable for a callout you chose to
add, much less so for notation you reach for mid-sentence. That is why math is
core: `src/kernel/services/blocks.ts` folds `@blocknote/math-block`'s specs into
the base schema next to BlockNote's own defaults, so `mathBlock` and `math` are
renderable whatever is loaded, and an equation is as safe to store as a
paragraph. Type `$$` at the start of a block, or `$…$` mid-sentence, or pick
either from the slash menu under **Advanced**. A plugin can still register
`mathBlock` to override the rendering; what it cannot do is take the type away.

The same seam configures the code block, which BlockNote ships deliberately
unconfigured: `defaultBlockSpecs.codeBlock` is its factory called with no
options, and a code block without `supportedLanguages` draws no language picker
and leaves every block on `"text"` — so the syntax highlighter has nothing to
colour. Replacing it with `createCodeBlockSpec(codeBlockOptions)` hands it the
48 languages `@blocknote/code-block` bundles grammars for, which is what makes
the highlighter and the picker agree on what a language is. Grammars are fetched
per language on first use rather than shipped up front. The picker sits at the
top-left of a code block and fades in when you hover it.

## Keyboard

| Chord | Action |
|---|---|
| ⌘/ | Command palette |
| ⌘K | Search palette (core) |
| ⌘⌥N | New note (core) |
| ⌘; | Insert today's date (`insert-date`) |
| ⌘⇧L | Toggle dark mode (`dark-mode`) |
| ⌘⇧D | Open today's daily note (`daily-note`) |

Opening or creating a note puts the caret straight in the document, so you can
type without clicking. Focus is not taken while you are typing in the search
box or the plugin panel's source editor — otherwise every plugin reload that
rebuilds the schema would yank the caret out from under you mid-edit.

⌘K opens a search palette — the same overlay shape as ⌘/, because it is the
same gesture: say what you want, take the first thing that looks right, and be
gone. It opens on the notes themselves, newest first, so ⌘K with nothing typed
is a recent-notes list. The arrows walk the results, Enter opens the selected
one, Escape closes. Only one overlay is up at a time; each chord closes the
other.

The note you are already in is left out of it — it is the one row there that is
not somewhere to go. That is done in the palette rather than in the search, so
the sidebar still lists it: that is the row it draws as active.

**It also offers notes that do not exist.** Type a name nothing answers to and
the last row is `Create "…"`; open it with `@doc` written somewhere in the note
you are reading and the first row offers to make *that*, saying where it got
the name. Taking either creates the note and opens it.

The sidebar's search box is still there and is the same search — the palette is
for jumping, the box for staying in a search while you work through it.

`mod` is Cmd on macOS and Ctrl elsewhere. Bindings are matched on the physical
key for letters and digits, because `event.key` reports the *composed*
character: on macOS Option+N is the dead key `˜`, not `n`, so an alt chord
matched by label could never fire. Note also that browsers reserve ⌘N and ⌘⇧N
for new windows, which is why "New note" is ⌘⌥N.

**A registered chord beats the editor's own.** The shell listens in the capture
phase and stops a matched chord from propagating, so BlockNote never sees it —
which is what makes ⌘K a search shortcut rather than search *and* BlockNote's
link popover, since the formatting toolbar binds ⌘K too. The cost is that a
plugin binding a chord the editor uses takes it away: bind `mod+b` and you have
replaced bold.

## Services

Reach these from `ctx` inside `apply()`, and from `useCtx()` inside a component.

| Service | What it does |
|---|---|
| `ctx.notes` | List, open, create, `rename(id, title)`, delete, `all()`, `rank(query)`, `propose(source)`. `summaries`, `current`, `query`, `renameState` are reactive cells — `summaries` is the ranked result once `setQuery()` has something in it. There is no `save()` — the body syncs continuously. |
| `ctx.links` | Which note points at which. `backlinks(id)` / `outbound(id)` return note ids; `edges` and `loaded` are cells. Derived from the bodies by the sync server, because a browser only ever holds the open one. |
| `ctx.sync` | The open note's Yjs document and its transport. `room`, `status`, `paused`, `peers`, `ready` are cells; `pause()` / `resume()` / `toggle()` suspend syncing without stopping editing. |
| `ctx.editor` | The live BlockNote instance: `ctx.editor.current` (a cell), `.get()`, `.with(fn)`. Null between notes and during a schema rebuild. |
| `ctx.blocks` | `registerBlock(type, spec)` / `registerInline(type, spec)` — custom block and inline-content types. |
| `ctx.slashMenu` | `register(item)` — entries merged into BlockNote's `/` menu. |
| `ctx.suggestions` | `register({ trigger, getItems })` — a menu on a trigger character of your own. `/` is the slash menu; `@` is `mention.tsx`. |
| `ctx.commands` | `register({ id, title, keybinding?, run })` — command palette (⌘/) and keybindings. |
| `ctx.ui` | `slot(name, Component)` to draw at a point, `wrap(Component)` to wrap the whole shell, and `notify(message, kind?)`. |
| `ctx.plugins` | The loader itself — plugins can manage plugins. |

UI slots: `sidebar.top`, `sidebar.bottom`, `editor.above`, `editor.below`,
`statusbar.left`, `statusbar.right`, `panel`, `overlay`.

`overlay` is the odd one: nothing positions it for you, so a component there
owns its own `position: fixed` placement — which is what makes free-floating
widgets possible without a wrapper remounting the tree. Overlays sit at
z-index 40, below the plugin panel (45), the command palette (50), and
notifications (60), so a floating widget can never swallow a click on the app's
own chrome.

A **slot** renders *at* a point. A **wrapper** renders *around* the whole shell,
which is what you need to supply React context to everything — `dark-mode.tsx`
uses one to hand BlockNote a colour-scheme preference:

```tsx
ctx.ui.wrap(ThemeProvider, { title: name });
```

A wrapper must render its `children`. If it throws, the shell falls back to
rendering the tree unwrapped rather than blanking the screen. Wrappers appear
and disappear with their plugin, and that remounts the tree beneath them, so use
them for context providers rather than for anything holding state.

## Events

Dispatch mode is part of each event's contract.

| Event | Mode | Meaning |
|---|---|---|
| `notes/changed` | emit | The note list changed. |
| `note/loaded` | emit | A note was opened. |
| `note/before-rename` | **waterfall** | About to write a title. Mutate `draft.title` and call `next()`, or return without `next()` to veto. |
| `note/renamed` | emit | A title was written. |
| `note/deleted` | emit | A note was deleted. |
| `links/changed` | emit | The link graph was re-read. |
| `sync/opened` | emit | A note's document was bound to a Yjs room. |
| `sync/status` | emit | The transport connected, dropped, or was paused. |
| `sync/received` | emit | Someone else's edit merged into the open document. |
| `editor/mounted` / `editor/unmounted` | emit | An editor instance appeared or went away. |
| `editor/changed` | emit | The document changed. Fires per keystroke — debounce work. |
| `plugins/changed` | emit | Mounted plugins or their status changed. |

`ctx.on(...)` returns a disposer, so it also hands straight to a React cleanup:

```tsx
useEffect(() => {
  const dispose = ctx.on("editor/changed", measure);
  return () => {
    dispose();
  };
}, [ctx]);
```

(Wrapped rather than returned directly: the disposer returns a boolean, and
React's cleanup type wants void.)

The waterfall veto covers titles:

```tsx
ctx.on("note/before-rename", (draft, next) => {
  if (locked.get()) return;   // no next() → the title is not written
  return next();
});
```

The body has no equivalent, and cannot: a CRDT has no save point to stand in
front of. What `pause-sync.tsx` demonstrates instead is suspending the
transport, which is the honest version of the same idea —

```tsx
ctx.sync.pause();   // provider disconnects; editing carries on locally
ctx.sync.resume();  // everything typed meanwhile merges in one go
```

— and it is strictly safer than the veto it replaces. Pausing a save queue risks
losing the work it was holding; pausing a CRDT cannot, because the authority for
the document is already on this machine.

## What a plugin can import

The browser has no bundler, so plugins resolve against a fixed module map
(`src/kernel/runtime.ts`) shared with the host:

`react`, `react/jsx-runtime`, `@blocknote/core`, `@blocknote/react`,
`@blocknote/mantine`, `@blocknote/math-block`, `cordis`, `yjs`, and `@/kernel`.

`yjs` is the same instance the kernel uses, which is the point of it being on
that list: two copies of Yjs cannot share a type, so a plugin that wants to
observe `ctx.sync`'s document directly has to reach the host's copy.

`@blocknote/math-block` is on the list for its renderer rather than its specs.
`mathBlock` and `math` are already in the core schema, so there is nothing to
register; what a plugin comes for is `latexToHTMLString(source, inline)`, which
returns `{ htmlString, error }` — enough to draw a formula in a panel or an
outline against the same KaTeX the editor uses.

From `@/kernel`: `useCtx`, `useCell`, `useRegistry`, `useSlot`, `Slot`,
`Registry`, `Cell`, `Bm25Index`, `tokenize`, `endsMidWord`, `blockText`,
`inlineRuns`, `mapInline`, plus all types. Adding a module to that map is how
you widen the plugin API — and note that the map is assembled by hand in
`runtime.ts` rather than taken from `src/kernel/index.ts`, which would be
circular. Exporting from `index.ts` alone does not reach a plugin: the import
resolves to `undefined` and the first use fails with `reading 'call'`, which
says nothing about the cause. Anything a plugin is meant to import belongs in
both.

### Reading a document

`blockText`, `inlineRuns` and `mapInline` exist because a block's `content` is
not one shape. Most blocks hold a flat array of inline nodes, a code block holds
a bare string, and a **table** holds a `tableContent` object whose text is two
levels further down, in the cells of its rows. A plugin that walks the document
assuming the first of those works perfectly until someone inserts a table:

```tsx
(block.content ?? []).map((node) => node.text ?? "")  // TypeError on a table
blockText(block.content)                              // the text, whatever the shape
```

`mapInline(content, fn)` is the same traversal for rewriting. `fn` is handed
each run of inline nodes and returns either the array it was given — meaning it
changed nothing — or a replacement, and the result is the original object when
nothing changed, so `!==` tells you whether the block is worth updating at all.
That is what lets `mention.tsx` turn an `@name` written inside a table cell into
a chip without rewriting blocks it did not touch.

This is the client-side counterpart to `src/lib/blocks.ts`, which walks the same
document in its ProseMirror form on the server. They stay separate because the
trees genuinely differ — over there a table's cells are ordinary nodes with
ordinary `content`, which is why link extraction never had this bug.

## Included examples

| Plugin | Shows |
|---|---|
| `word-count.tsx` | A status-bar slot reading the live editor via an event. |
| `callout.tsx` | A custom block type, a slash-menu item, and a reversible stylesheet. |
| `outline.tsx` | A sidebar panel tracking the open document. |
| `daily-note.tsx` | A command with a keybinding, driving note storage. |
| `pause-sync.tsx` | Suspending the Yjs transport while editing carries on locally. |
| `dark-mode.tsx` | A whole theme as a plugin: `ctx.ui.wrap()`, a reversible palette, a command, a keybinding, and a status-bar switch. |
| `insert-date.tsx` | A custom **inline content type**: ⌘; inserts a date chip storing an ISO date, click to re-format. Also reads plugin config. |
| `mention.tsx` | `@` to mention another note. A second inline content type, a suggestion menu on its own trigger, and a chip whose label is looked up rather than stored. |
| `backlinks.tsx` | What links here, under the editor. Reads `ctx.links` — the half of the mention graph no plugin could compute for itself. |
| `graph.tsx` | ⌘⇧G: every note and every mention, laid out by force simulation in inline SVG. No charting dependency. |
| `clock.tsx` | A draggable HH:MM clock via the `overlay` slot, remembering where you drop it. |

## Custom inline content

`insert-date.tsx` contributes a `date` inline type, which is worth reading as
the reference for the pattern. The document stores structured data:

```json
{ "type": "date", "props": { "date": "2026-08-22", "format": "long", "label": "Saturday, August 22, 2026" } }
```

The ISO date is the source of truth and `format` is display only, so clicking a
chip to re-format never touches the value. Two things this exposed, both fixed
in the core:

- **The missing-type guard now covers inline content, not just blocks.** Unload
  the plugin and a note containing a date chip refuses to open rather than
  letting an editor that cannot render it rewrite the shared document.

An inline spec may bring extensions with it — `createReactInlineContentSpec`
takes them as a third argument, which is how an input rule turns typed text into
your chip. BlockNote registers what a *block* spec carries and, as of 0.54.0,
silently does not do the same for inline content, so the kernel forwards them:
`BlocksService.inlineExtensions` reads them off the built schema and `Editor.tsx`
passes them to the editor. It is worth knowing about because the failure has no
symptom — nothing throws, your rule simply never fires. Core math is the case
that found it: `$$` opened a block while `$…$` did nothing.

## Mentioning other notes

`mention.tsx` is the same pattern with the more useful half of the idea in it.
Type `@` in a document and a menu of your *other* notes opens, ranked as you
keep typing; pick one and it lands as a chip you can click to go there.

```json
{ "type": "mention", "props": { "noteId": "0e2…", "label": "Quarterly planning" } }
```

The id is the reference and `label` is only a fallback: the chip renders the
note's *current* title, read out of `ctx.notes` on every render. Rename a note
and every mention of it anywhere says the new name, because none of them stored
the old one as anything but a last resort — which is what `label` becomes when
the note is deleted, where the chip keeps the sentence readable and marks
itself broken rather than vanishing and editing your document for you.

It needed one new seam. A menu on a trigger character cannot be a plugin's own
doing, because BlockNote's `SuggestionMenuController` reads the live editor out
of React context and so has to render *inside* `BlockNoteView` — which no UI
slot is, and none should be. So `ctx.suggestions.register({ trigger, getItems })`
is the general form of what `ctx.slashMenu` does for `/`:

```tsx
ctx.suggestions.register({
  trigger: "@",
  getItems: (query) =>
    ctx.notes
      .rank(query)
      .filter((note) => note.id !== ctx.notes.current.get()?.id)
      .slice(0, 8)
      .map((note) => ({
        title: note.title || "Untitled",
        onItemClick: (editor) => insert(editor, note),
      })),
});
```

Items are asked for per query rather than registered up front, because the
menus worth having are the ones whose contents depend on what has been typed —
there is no static list of ranked notes to register. `ctx.notes.rank()` is the
BM25 pass from [Search is ranked, and local](#search-is-ranked-and-local),
borrowed without disturbing it: the sidebar's own search is untouched while you
pick, and the menu costs no request.

The note being written in is filtered out, the way the palette drops it: a
mention points at *another* note. Filtered before the slice rather than after,
so the menu still offers eight when the open note ranks among them rather than
seven. The open note's title is also a name ⌘K will not propose creating, since
a note already answers to it — so `@` followed by your own title stays plain
text, the one case the loop below does not close.

### Mentioning a note that is not there yet

Type `@doc` when nothing is called "doc" and the menu offers nothing, so the
text stays text. That is the useful state to be in — you were writing, not
filing — and it is where the second half of this comes in: `mention.tsx` reads
those unresolved names back out of the document and proposes them to ⌘K.

```
document:   see @doc for the numbers
⌘K:         ✚ Create "doc"
              mentioned in this note as @doc
```

Taking it creates the note *and* rewrites the `@doc` you wrote into a real
mention of it, so the sentence links itself up. The loop is: write the name
while the thought is fresh, make the note when you get to it, and never go back
to join the two.

The seam is `ctx.notes.propose(query => NoteProposal[])` — a source of notes
that do not exist. Storage owns it because creating notes is storage's job, and
what is worth proposing is not: the palette shows them, this plugin finds them,
and neither knows about the other. A proposal's `onCreated` runs after the note
exists and **before** it is opened, which is what lets it edit the document the
mention was written in — opening first would unmount the editor holding it.

Two rules the scan follows, both about not touching what you did not write.
`me@example.com` is an address, not a mention of "example": the trigger has to
stand on its own. And rewriting replaces `@doc` while leaving `@docs` alone,
because a name that merely starts the same is a different name. Only blocks
that actually contain the name are updated — a block update replaces its
content wholesale, and collaborators would see the difference.

Two details worth knowing. The chip takes `ctx` as a **prop** rather than
calling `useCtx()`: BlockNote mounts a node view in a React root of its own,
and whether app context reaches inside it is BlockNote's business rather than
something a plugin should bet on. And an untitled note is offered by the bare
`@` — which lists every other note, newest first — but disappears the moment a query
narrows it, because a note with no title is not a document in the search index.

## What links here

A mention stores a note id, so the moment `mention.tsx` existed the notes formed
a graph. `backlinks.tsx` draws the half of it that was not reachable: under the
editor, the notes that mention the one you are reading.

Outbound was always answerable — the links are in the open document, and any
plugin can walk `ctx.editor`. Inbound is a question about documents this browser
has **never held**. Bodies are Yjs state fetched one room at a time, so a client
asking "what points at me" would have to open every note to find out. That is
the whole reason this needed a seam in the core rather than a plugin's own
bookkeeping.

### The projection was already free

The sync server decodes each document to ProseMirror JSON as it persists it, to
record `block_types`. That decode is the expensive part, and it was already
happening — so the edges come out of the same walk:

```ts
const facts = documentFacts(yXmlFragmentToProsemirrorJSON(fragment));
// facts.types → block_types, as before
// facts.links → note_links, in the same transaction
```

`documentFacts` does not know what a mention is. It collects **any node or mark
carrying a `noteId`**, which is the same structural rule that already let it
record a block type no core file has heard of. Matching on `"mention"` would
have put a plugin's node name in `src/lib/`; instead the convention is the
contract, and the next inline type that points at a note — a transclusion, a
task reference — is in the graph without touching this.

Edges live in a `note_links` table rather than a column on `notes`, because the
question worth asking runs backwards: `WHERE dst = ?` is an index hit on a table
and a scan of every row's JSON on a column. `src` cascades on delete, since a
deleted note has no body and so has no outbound links. `dst` deliberately does
not — an edge to a note that no longer exists is a broken link rather than a
bookkeeping error, and it is the same fact the mention chip already draws struck
through.

Bodies written before any of this existed are scanned once at startup, for rows
whose `links_at` is null. Nothing here is unrecoverable: clearing that column
and emptying the table rebuilds the graph from the documents, which is where it
came from.

### The whole thing at once

⌘⇧G opens `graph.tsx`: every note a circle, every mention an arrow, laid out by
force simulation in inline SVG. Click a node to go there, drag one to pull the
layout around, hover to dim everything more than one hop away. Notes with no
links are drawn too, so the graph is the note list and not just the linked part
of it.

This is where holding the *whole* edge list earns itself. A backlinks strip
wants one note's inbound edges; this wants all of them, and a service shaped
around "ask me about a note" would have to be asked once per note to draw one
picture.

The layout is Fruchterman–Reingold and it is about thirty lines: every pair of
nodes pushes apart with `k²/d`, every edge pulls together with `d²/k`, and a
temperature caps how far anything may move on a tick and cools each tick — which
is what turns a system that would oscillate forever into one that settles. The
repulsion is O(n²) on purpose. A quadtree is the right answer at ten thousand
nodes and pure ceremony at the few hundred a notes app has.

One departure from the textbook. FR keeps nodes in frame by clamping each one to
it, which is the same thing as flattening every node that reaches an edge
against it — with six notes and an ideal edge length of a third of the canvas,
that is most of them, and the picture becomes a ring around the border. Instead
nothing is clamped and the settled result is *rescaled* to fill the frame, so
the forces decide the shape and the frame decides the scale. `k` stops mattering
and six notes look like six hundred do.

There is no charting dependency, and there could not easily be one: the plugin
loader resolves a fixed set of module specifiers, so a plugin's imports are the
harness's business. Thirty lines of arithmetic and an `<svg>` needs nothing from
it.

### What none of it does

It does not quote the sentence around each mention, which is what a really good
backlinks panel does. That text is in a document this side of the app does not
have — so it is another projection on the server, not another map in the
browser, and it is the obvious next thing rather than an oversight.

## Creator mode

Describe a feature in the plugin panel's **Creator** tab and a model writes it
as a plugin. The file lands in `plugins/`, the watcher pushes it, and the
feature is live — no reload, no build step.

This works because the substrate was already right. A plugin is one file,
mounting is reversible, and a version that fails to compile rolls back, so
"write the app from a prompt" reduces to "write one file correctly" and
everything after that is machinery that already existed.

```sh
LLM_API_KEY=sk-...             # in .env — without it the tab says so and does nothing
# LLM_BASE_URL=https://api.deepseek.com   # any OpenAI-compatible endpoint
# LLM_MODEL=deepseek-v4-pro
```

The model seam is `src/lib/llm.ts`: a `Provider` interface and one
implementation, which speaks OpenAI's `/chat/completions` as a plain `fetch`
rather than through a vendor SDK. That protocol is what DeepSeek, OpenAI,
Ollama, vLLM and the aggregators all expose, so pointing this at another one is
two variables rather than any code:

```sh
LLM_BASE_URL=https://api.openai.com/v1   LLM_MODEL=gpt-4o
LLM_BASE_URL=http://localhost:11434/v1   LLM_MODEL=qwen2.5-coder   # Ollama
```

Move both together — the default model is DeepSeek's, and no other provider
answers to that name. The panel labels the provider with the endpoint's host
rather than a vendor name, so it says where the requests actually went.
`DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL` and `DEEPSEEK_MODEL` are still read as
deprecated spellings of the three above.

The `Provider` interface remains for a model that is genuinely a different
protocol; another OpenAI-shaped endpoint does not need one.

### Build & verify

**Build & verify** runs an agentic loop; **Quick** is the one-shot path below.

The loop is driven by the *browser*, not the server, because the thing being
tested lives in the browser: the registries a plugin contributes to, and the DOM
it renders. The server serves one model turn at a time and holds the API key;
the client executes the tools against its own kernel.

| Tool | What it does |
|---|---|
| `inspect_runtime` | Mounted plugins, commands, slot counts, block and inline types, note count |
| `read_plugin` | An existing plugin's source |
| `write_plugin` | Writes the file, mounts it, reports whether it compiled and mounted |
| `check_ui` | Queries the live DOM by selector, optionally asserting text |
| `run_command` | Runs a command the plugin registered |
| `finish` | Ends the run with a summary and a `verified` flag |

So a failed check is feedback, not a dead end: the agent rewrites the plugin and
checks again. The transcript of every tool call is shown as it runs, and the
final verdict says whether a check actually confirmed the feature — a plugin
that merely reports `active` mounted, which is not the same as working.

Generated source is **compile-checked before it is written**. If it fails, the
error goes back to the model for one repair round; if it still fails, nothing is
written and you see why. Every generation offers an undo — delete for a new
plugin, revert for an edited one — because code that compiles can still be the
wrong feature. Pick an existing plugin as the target to edit it instead of
creating one.

> **Trust.** Creator mode writes model-authored code into your plugin
> directory, and that code then runs in your browser with the same reach as any
> plugin you write yourself. DeepSeek Harness says the same thing about its own
> Creator preset, whose `cordis_mount` evaluates model-written JavaScript
> against the live runtime: treat such a session as shell access. Read what it
> produced on the Source tab.

## Plugin config

A plugin's second `apply()` argument is its config, taken from its entry in
`plugins/harness.json`:

```json
{
  "entries": {
    "insert-date": { "config": { "format": "iso", "locale": "fr-FR" } }
  }
}
```

```tsx
export function apply(ctx: Context, config: Config = {}) {
  const format = config.format ?? "long";
}
```

Editing that file remounts the affected plugin with the new config — the
shortcut changes format without touching a line of source. Source lives in the
file; "is it mounted, and with what config" lives in the entry list, so
configuring a plugin never edits the code you wrote.

### Editing config in the app

Export a `settings` object and the plugin panel renders a form for it, so the
values are editable in the UI instead of only by hand:

```tsx
export const settings = {
  hour12: { type: "boolean", label: "12-hour clock", default: false },
  format: {
    type: "select",
    label: "Date format",
    default: "long",
    options: [{ value: "long", label: "Long — Saturday, August 22, 2026" }],
  },
  locale: { type: "string", label: "Locale", placeholder: "browser default" },
};
```

Field types are `boolean`, `string`, `number`, and `select`; each takes an
optional `description`. Keys match what `apply()` receives. Changing a control
writes that plugin's entry and remounts it — the same path hand-editing the
file takes, so there is no privileged UI route into a plugin's configuration.
Clearing a field removes the key rather than storing an empty value, so it falls
back to the plugin's own default.

The panel gives a selected plugin two tabs, Settings and Source. A plugin with
no `settings` export has only Source.

## Dark mode is a plugin

The core ships **one palette: light**. `plugins/dark-mode.tsx` contributes the
dark one by redefining the same CSS variables under `html[data-theme="dark"]`,
and drives BlockNote's own colour scheme through a `BlockNoteContext` wrapper —
so the editor follows the chrome instead of quietly obeying the OS.

It offers `system` / `light` / `dark`, follows the OS live while on `system`,
persists to `localStorage`, and binds ⌘⇧L. Unload it and the stylesheet, the
`data-theme` attribute, the switch, and the keybinding all go with it, leaving
the light app the core actually ships.

`HarnessApp.tsx` pins a light `colorSchemePreference` as the baseline, *outside*
the wrapper composition, so the plugin's provider nests deeper and wins. Without
that, unloading the theme plugin would leave a light shell wrapped around an
editor still following a dark OS. Note that the core must not pass BlockNote a
`theme` prop — a string `theme` takes precedence over the context, and no plugin
could then override it.

## How reloading behaves

- **Edit a file** → the server recompiles it, the browser disposes the old fiber
  and mounts the new one. No page reload.
- **A version that fails** to compile or throws in `apply()` → the **previous
  working version stays mounted** and the failure is reported in the panel. A
  typo mid-edit never leaves you with a half-dead app.
- **Unmet `inject`** → the plugin sits in `pending` and Cordis activates it by
  itself the moment the service appears. That is not an error.
- **Disable a plugin** → its state is recorded in `plugins/harness.json`, which
  is the entry list, so toggling never edits the code you wrote.
- **A rescan skips plugins that have not changed.** Toggling one plugin must not
  remount the others — a plugin contributing a wrapper would otherwise have it
  torn out and rebuilt, remounting the live editor underneath.

## Things that will bite you

**1. In a `Service` subclass, use TypeScript `private`, not `#private`.**
Cordis calls service methods with a shadow `this` whose prototype chain reaches
the instance. An ECMAScript private field brand-checks against the instance
itself, so `this.#x` throws inside any service method. TypeScript `private`
compiles to an ordinary property and works.

**2. `this.ctx` in a service method is the *caller's* context.** That is the
mechanism behind automatic cleanup: `ctx.commands.register()` attaches its effect
to *your* plugin's fiber, not to the service's. Where you need the mount context
instead — as the plugin loader does, since plugins must always mount on the root
— use arrow-function class fields, which bypass the rebinding.

**3. A bad schema contribution cannot take the app down — but read the error.**
`registerBlock` and `registerInline` reject a malformed spec at registration, so
the plugin fails to mount with a message naming the mistake instead of throwing
a minified error from inside BlockNote. If a spec still breaks the schema build,
that type is identified, dropped, and reported in a banner above the document;
the editor keeps working without it. The commonest cause by far:
`createReactBlockSpec` returns a **factory** (pass `createX()`), while
`createReactInlineContentSpec` returns the **spec** (pass it uncalled).

**4. There must be exactly one Yjs per process.** The sync server imports `yjs`
directly, and Next.js would otherwise bundle a second copy into the server build
of the editor's client component — at which point Yjs prints *"Yjs was already
imported"* and its constructor checks stop working. `yjs` is listed in
`serverExternalPackages` so both sides resolve the same instance, and it is on
the plugin module map for the same reason.

**5. The sync server cannot use TypeScript's shorthands.** It runs through
Node's type stripping, which erases annotations without synthesising anything:
parameter properties (`constructor(private readonly x: T)`), enums, and
namespaces all fail at load. Write the field out and assign it.

**6. Never call `BlockNoteSchema.create().extend(…)`.** `extend()` does
`Object.assign(this.opts.blockSpecs, …)`, and a no-argument `create()` sets
`opts.blockSpecs` to the module-level `defaultBlockSpecs` object itself.
Extending mutates that shared singleton for the lifetime of the page, so a block
registered once could never be unregistered. `ctx.blocks.schema()` builds from
fresh object literals instead; contribute specs through `ctx.blocks` and let it
assemble.

## Architecture

```
src/
  kernel/
    context.ts        root context, service mounts, typed event map
    loader.ts         fetch → compile → mount → watch → rollback
    runtime.ts        the module map plugins resolve imports against
    registry.ts       Registry / Cell — reversible + React-observable
    react.tsx         useCtx, useCell, useRegistry, Slot (+ error boundary)
    search/           BM25 over titles, and its IndexedDB cache
    services/         blocks, slash-menu, suggestions, commands, ui, editor, notes, sync
  components/         shell, editor, sidebar, palettes, status bar, plugin panel
  lib/                SQLite notes + plugin file I/O and transpilation
  app/api/            /api/notes, /api/plugins, /api/plugins/watch (SSE)
server/
  index.ts            Next.js + the WebSocket upgrade, on one port
  sync.ts             one Yjs room per note, y-protocols on the wire
  persistence.ts      Yjs state → SQLite, plus the derived projections
plugins/              your plugins, plus harness.json (the entry list)
```

This is a **thin core with rich seams**, not dsh's fully radical
“nothing is privileged”: the shell, the editor mount, storage, and the sync
transport are fixed, and everything past them is a plugin. Making the core itself mountable rows in a
config list is the natural next step if you want it.

### Where new behavior goes

| Goal | Mechanism |
|---|---|
| Add a block type | `ctx.blocks.registerBlock` (pass `createReactBlockSpec(…)()` — it returns a factory) |
| Add an inline content type | `ctx.blocks.registerInline` (pass `createReactInlineContentSpec(…)` directly — not a factory) |
| Add a `/` menu entry | `ctx.slashMenu.register` |
| Add a menu on your own trigger character | `ctx.suggestions.register` |
| Add a command or keybinding | `ctx.commands.register` |
| Make behavior configurable | read `apply()`'s second argument |
| Add UI at a point | `ctx.ui.slot(name, Component)` |
| Wrap the app in a provider | `ctx.ui.wrap(Component)` |
| Transform or block a rename | `note/before-rename` waterfall |
| Hold edits back from the server | `ctx.sync.pause()` / `resume()` |
| Observe the document as a CRDT | `ctx.sync.room.get()?.doc`, plus `import * as Y from "yjs"` |
| Rank a list of your own | `Bm25Index` / `tokenize` from `@/kernel` |
| Search or list notes from a plugin | `ctx.notes.rank(query)` / `ctx.notes.all()` |
| Offer a note that does not exist yet | `ctx.notes.propose` |
| React to the document | `editor/changed`, `editor/mounted` |
| Share capability between plugins | publish a `Service`, others `inject` it |
| Anything needing cleanup | `ctx.effect(() => setup, () => teardown)` |

In development the root context is on `window.__kernel`, so you can inspect
services and registries from the console.
