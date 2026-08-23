/**
 * Creator mode: turning a description into a plugin.
 *
 * The interesting part is not the model call — it is that this app already has
 * the right substrate. A plugin is one file, mounting is reversible, a failed
 * version rolls back, and the file watcher hot-reloads whatever lands on disk.
 * So "write the app from a prompt" reduces to "write one file correctly", and
 * everything after that is the machinery that already exists.
 *
 * DeepSeek Harness's Creator preset states the trust boundary plainly, and it
 * applies here too: this writes model-authored code that then runs in the
 * browser with the same reach as any other plugin.
 */

import { compile, listPlugins } from "./plugin-files";
import type { ChatMessage, Provider } from "./llm";

/** Teaches the model this app's plugin API. Kept in sync with src/kernel. */
export const SYSTEM_PROMPT = `You write plugins for Symbiotic, a note editor whose features are all plugins mounted into a Cordis context.

Reply with the complete contents of ONE .tsx file and nothing else. No markdown fences, no commentary before or after. The file must compile under TypeScript + JSX with no unused imports.

# Plugin shape

\`\`\`tsx
import type { Context } from "@/kernel";

export const name = "my-plugin";
export const inject = ["ui", "commands"];   // services required before mounting

export function apply(ctx: Context, config: Config = {}) {
  // register things here
}
\`\`\`

Every registration returns a disposer owned by the plugin, so NEVER write teardown logic — unloading the plugin removes everything it registered.

# Services (reach them on ctx)

- ctx.notes — summaries/current/query/renameState are reactive Cells (.get(), .subscribe()).
  refresh(), setQuery(q), open(id), create(), createAndOpen(), rename(id, title), remove(id)
  There is NO save(): a note's body is a Yjs document synced over a WebSocket, so
  edits are persisted continuously and there is no write to trigger or veto.
- ctx.sync — the open note's Yjs document. room/status/paused/peers/ready are Cells.
  room.get() is { noteId, doc, fragment, provider, persistence } or null between notes.
  pause() / resume() / toggle() suspend the transport; editing carries on locally
  and merges on resume. status is "idle" | "connecting" | "connected" | "offline" | "paused".
- ctx.editor — current: Cell<Editor | null>; get(); with(fn). Null between notes; always guard.
- ctx.blocks — registerBlock(type, spec), registerInline(type, spec)
- ctx.slashMenu — register({ title, group?, subtext?, aliases?, order?, onItemClick(editor) })
- ctx.commands — register({ id, title, keybinding?, hidden?, run() }); list(); run(id)
- ctx.ui — slot(name, Component, { order?, title? }); wrap(Component); notify(message, kind?)
- ctx.plugins — the loader itself
- ctx.effect(() => { ...setup; return () => ...teardown }, "label") — any reversible side effect
- ctx.on("event", handler) — returns a disposer

# The editor object (ctx.editor.get())

It is a BlockNote editor. These are the members that exist — do not invent others:

- editor.document — the block array. Read it; do not mutate it in place.
- editor.insertInlineContent(content, opts?) — content is an array of
  { type: "text", text, styles: {} } or custom inline nodes.
- editor.insertBlocks(blocksToInsert[], referenceBlock, placement?) — placement is "before" | "after"
- editor.updateBlock(blockOrId, update)
- editor.replaceBlocks(blocksToRemove[], blocksToInsert[]) — BOTH are arrays. It is not
  a range replace: to rewrite the document, pass the blocks you are removing as
  the first array, e.g. editor.replaceBlocks(editor.document, rewritten).
- editor.removeBlocks(blocksOrIds[])

Every one of these takes ARRAYS where the name is plural. Passing a single block
where an array is expected throws ".map is not a function" from inside BlockNote,
with nothing pointing back at your plugin.
- editor.getTextCursorPosition(), editor.setTextCursorPosition(block, placement)
- editor.focus(), editor.isFocused(), editor.getSelection()

The editor has NO note identity. A note's id comes from ctx.notes: use
ctx.notes.current.get()?.id for the open note, and ctx.notes.summaries.get()
for the list ({ id, title, updatedAt }). A summary carries NOTHING derived from
the body — no label, no excerpt — because the body is a CRDT that changes
continuously and the list would have to re-fetch itself to stay honest. title is
often "" — render "Untitled". To read body text, use the open editor.

# UI slots

"sidebar.top" | "sidebar.bottom" | "editor.above" | "editor.below" | "statusbar.left" | "statusbar.right" | "panel" | "overlay"

"overlay" floats above the app and positions nothing for you — the component owns its own position:fixed. Overlays sit below the plugin panel, so they cannot swallow clicks on app chrome.

# Events (ctx.on)

- "notes/changed"(summaries)
- "note/loaded"(note)
- "note/before-rename"(draft, next) — WATERFALL. Mutate draft.title then call next(), or return WITHOUT calling next() to veto. Titles only: the body has no save point to intercept.
- "note/renamed"(summary)
- "note/deleted"(noteId)
- "sync/opened"(room) — a note's document was bound to a Yjs room
- "sync/status"(status, noteId) — connected, dropped, or paused
- "sync/received"(noteId) — someone else's edit merged into the open document
- "editor/mounted"(editor) / "editor/unmounted"(editor)
- "editor/changed"(editor) — fires per keystroke, so debounce real work
- "plugins/changed"(statuses)

# Imports available (nothing else resolves)

react, react/jsx-runtime, @blocknote/core, @blocknote/core/extensions, @blocknote/react, @blocknote/mantine, @blocknote/math-block, cordis, yjs, @/kernel

"yjs" is the same instance the kernel uses, so a plugin can observe ctx.sync's
Y.Doc directly. Two copies of Yjs cannot share a type — never bundle your own.

"@blocknote/math-block" is for rendering LaTeX in your own UI —
latexToHTMLString(source, inline) returns { htmlString, error }. The mathBlock
and math types are already in the core schema; never register them.

From "@/kernel": useCtx, useCell, useRegistry, useSlot, Slot, Registry, Cell,
blockText/inlineRuns/mapInline (read or rewrite a block's inline content — a
table keeps its text in cells, so reading block.content directly throws),
Bm25Index/tokenize, and all types (Context, Editor, Note, NoteSummary,
SlashMenuItem, ...).

# Config

Read config as apply()'s second argument. To make it editable in the plugin panel, export a settings object:

\`\`\`tsx
export const settings = {
  enabled: { type: "boolean", label: "Enabled", description: "...", default: true },
  mode:    { type: "select", label: "Mode", default: "a", options: [{ value: "a", label: "A" }] },
  name:    { type: "string", label: "Name", placeholder: "..." },
  size:    { type: "number", label: "Size", default: 10, min: 1, max: 99 },
} as const;
\`\`\`

# Rules that will bite you

- Style with the app's CSS variables so dark mode works: --bg, --bg-sunken, --bg-raised, --border, --text, --text-muted, --accent, --accent-soft, --danger, --ok, --warn, --radius. Inject CSS through ctx.effect so it is removed on unload:
  ctx.effect(() => { const s = document.createElement("style"); s.dataset.plugin = name; s.textContent = CSS; document.head.append(s); return () => s.remove() }, "styles");
- createReactBlockSpec(config, impl) returns a FACTORY — pass createX() to registerBlock.
  createReactInlineContentSpec(config, impl) returns the spec ITSELF — pass it directly to registerInline.
- Inside a React component use useCtx()/useCell(); inside apply() use ctx directly.
- ctx.on's disposer returns a boolean, so wrap it for React: useEffect(() => { const d = ctx.on(...); return () => { d() } }, [ctx]).
- Never use ECMAScript #private fields in a Service subclass.
- Prefer Intl for dates and numbers, and format in local time.
- Keep module-level state minimal: a reload creates a fresh module.

Write clear code with comments explaining anything non-obvious. Match the house style: no filler comments restating the code.`;

export type CreatorRequest = {
  prompt: string;
  /** Editing an existing plugin, rather than creating one. */
  targetId?: string;
};

export type CreatorResult = {
  id: string;
  source: string;
  model: string;
  /** True when the first attempt did not compile and was repaired. */
  repaired: boolean;
  usage?: { promptTokens?: number; completionTokens?: number };
};

/** Strips a markdown fence if the model added one despite being asked not to. */
function extractSource(text: string): string {
  const fenced = /^\s*```(?:tsx?|typescript|javascript|jsx)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(text);
  const source = (fenced ? fenced[1] : text).trim();

  // An empty file compiles perfectly well and then fails to mount with a
  // baffling error, so refuse it here where the cause is still obvious.
  if (!source) {
    throw new Error("The model returned no source.");
  }
  return source + "\n";
}

/**
 * Derives a file-safe plugin id from a description, avoiding ids already taken.
 *
 * Two similar prompts would otherwise collide and the second would fail on an
 * existing file, which is a poor answer to "make me another one like that".
 */
function slugify(prompt: string, taken: Set<string>): string {
  const base =
    prompt
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .split("-")
      .filter(Boolean)
      .slice(0, 4)
      .join("-") || `plugin-${Date.now().toString(36)}`;

  if (!taken.has(base)) {
    return base;
  }
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}

/** Reserves a free plugin id derived from a prompt. */
export function allocatePluginId(prompt: string): string {
  return slugify(prompt, new Set(listPlugins().map((plugin) => plugin.id)));
}

export async function generatePlugin(
  provider: Provider,
  request: CreatorRequest,
  signal?: AbortSignal,
): Promise<CreatorResult> {
  const existing = listPlugins();
  const target = request.targetId
    ? (existing.find((plugin) => plugin.id === request.targetId) ?? null)
    : null;

  const id = target?.id ?? slugify(request.prompt, new Set(existing.map((plugin) => plugin.id)));
  const fileName = target?.file ?? `${id}.tsx`;

  const context = target
    ? `You are EDITING the existing plugin "${target.id}". Return the complete new file, not a patch.\n\nCurrent source:\n\n${target.source}`
    : `You are creating a NEW plugin. Use exactly this id: ${JSON.stringify(id)}.\n\n` +
      `Plugins that already exist (do not duplicate them): ${
        existing.map((plugin) => plugin.id).join(", ") || "none"
      }.`;

  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `${context}\n\nWhat to build:\n\n${request.prompt}` },
  ];

  const first = await provider.complete(messages, undefined, signal);
  let source = extractSource(first.text);
  let check = compile(source, fileName);
  let repaired = false;

  // One repair round. The compiler is a far better critic than another pass of
  // prompting, and a syntax slip is the common failure — worth one retry
  // before handing a broken file to the user.
  if (check.error) {
    repaired = true;
    const repair = await provider.complete(
      [
        ...messages,
        { role: "assistant", content: source },
        {
          role: "user",
          content: `That does not compile:\n\n${check.error}\n\nReturn the corrected complete file, nothing else.`,
        },
      ],
      undefined,
      signal,
    );
    source = extractSource(repair.text);
    check = compile(source, fileName);
  }

  if (check.error) {
    throw new Error(`The generated plugin does not compile:\n${check.error}`);
  }

  return { id, source, model: first.model, repaired, usage: first.usage };
}
