"use client";

import { Context } from "cordis";

import { PluginLoader } from "./loader";
import { BlocksService } from "./services/blocks";
import { CommandsService } from "./services/commands";
import { EditorService } from "./services/editor";
import { LinksService } from "./services/links";
import { NotesService } from "./services/notes";
import { SlashMenuService } from "./services/slash-menu";
import { SuggestionsService } from "./services/suggestions";
import type { SyncRoom, SyncStatus } from "./services/sync";
import { SyncService } from "./services/sync";
import { UiService } from "./services/ui";
import type {
  Editor,
  Note,
  NoteLink,
  NoteSummary,
  PluginStatus,
  RenameDraft,
} from "./types";

/**
 * The services and events that make up the plugin API.
 *
 * Declaration merging is how Cordis keeps `ctx.commands` typed without the
 * kernel importing every consumer: a plugin that reads `ctx.blocks` gets full
 * types from this block alone.
 */
declare module "cordis" {
  interface Context {
    /** Note storage and the note lifecycle. */
    notes: NotesService;
    /** Which note points at which, derived from the bodies by the sync server. */
    links: LinksService;
    /** The open note's Yjs document, its transport, and who else is editing. */
    sync: SyncService;
    /** The live BlockNote instance, when one is mounted. */
    editor: EditorService;
    /** Custom block and inline-content specs. */
    blocks: BlocksService;
    /** Slash-menu entries. */
    slashMenu: SlashMenuService;
    /** Menus opened by a trigger character of the plugin's own. */
    suggestions: SuggestionsService;
    /** Commands and keybindings. */
    commands: CommandsService;
    /** React slots and notifications. */
    ui: UiService;
    /** The plugin loader itself — plugins can manage plugins. */
    plugins: PluginLoader;
  }

  interface Events {
    /**
     * The note list changed (a save, a create, a delete, a new search).
     * @mode emit
     */
    "notes/changed"(summaries: readonly NoteSummary[]): void;
    /**
     * A note was opened in the editor.
     * @mode emit
     */
    "note/loaded"(note: Note): void;
    /**
     * A title is about to be written.
     *
     * Mutate `draft.title` and call `next()` to change what is stored. Return
     * *without* calling `next()` to veto the write — the caller keeps its
     * unsaved value, so a veto defers rather than discards.
     *
     * There is no equivalent for the body: it is a CRDT synced continuously,
     * not a document handed over at a save point. To hold edits back, suspend
     * the transport with `ctx.sync.pause()`.
     * @mode waterfall
     */
    "note/before-rename"(
      draft: RenameDraft,
      next: () => void | Promise<void>,
    ): void | Promise<void>;
    /**
     * A title was written.
     * @mode emit
     */
    "note/renamed"(summary: NoteSummary): void;
    /**
     * A note was deleted.
     * @mode emit
     */
    "note/deleted"(noteId: string): void;
    /**
     * The link graph was re-read.
     *
     * Fires on every successful read, including ones that changed nothing —
     * telling those apart would mean diffing an edge list to save a render.
     * @mode emit
     */
    "links/changed"(edges: readonly NoteLink[]): void;
    /**
     * A note's document was bound to a Yjs room.
     * @mode emit
     */
    "sync/opened"(room: SyncRoom): void;
    /**
     * The transport changed state — connected, dropped, or paused.
     * @mode emit
     */
    "sync/status"(status: SyncStatus, noteId: string): void;
    /**
     * Someone else's edit arrived and was merged into the open document.
     * @mode emit
     */
    "sync/received"(noteId: string): void;
    /**
     * An editor instance became available.
     * @mode emit
     */
    "editor/mounted"(editor: Editor): void;
    /**
     * An editor instance went away — a note switch, or a schema rebuild.
     * @mode emit
     */
    "editor/unmounted"(editor: Editor): void;
    /**
     * The open document changed. Fires on every keystroke, so debounce work.
     * @mode emit
     */
    "editor/changed"(editor: Editor): void;
    /**
     * The set of mounted plugins or their status changed.
     * @mode emit
     */
    "plugins/changed"(statuses: readonly PluginStatus[]): void;
  }
}

/**
 * Builds the root context and mounts the core services.
 *
 * This list is the "thin core": the seams every plugin registers against.
 * Everything past it — blocks, menu items, commands, panels — arrives from the
 * plugin directory.
 */
export async function boot(): Promise<Context> {
  const ctx = new Context();

  await ctx.plugin(BlocksService);
  await ctx.plugin(SlashMenuService);
  await ctx.plugin(SuggestionsService);
  await ctx.plugin(CommandsService);
  await ctx.plugin(UiService);
  await ctx.plugin(EditorService);
  await ctx.plugin(NotesService);
  // After NotesService: both watch the note lifecycle. A sync room refreshes
  // the note list as edits land and closes itself when its note closes; the
  // link graph re-reads itself when a note is opened, edited, or deleted.
  await ctx.plugin(SyncService);
  await ctx.plugin(LinksService);
  await ctx.plugin(PluginLoader);

  // The cached title index first: it is what the sidebar draws and searches
  // against until the note list arrives, and in place of it when the list
  // cannot be read at all.
  const cached = await ctx.notes.hydrate();

  try {
    await ctx.notes.refresh();
  } catch (error) {
    // Offline with a cache is a working app — every note that existed at the
    // last read is listed, searchable, and openable from IndexedDB. Offline
    // with nothing is not, and still fails the boot rather than presenting an
    // empty note list as the truth.
    if (!cached) {
      throw error;
    }
    ctx.logger("notes").warn(error);
  }

  // Not awaited, and not allowed to fail the boot. The graph is a convenience
  // over documents that open and read perfectly well without it, and anything
  // drawing it has `ctx.links.loaded` to tell "no links" from "not read yet".
  void ctx.links.refresh();

  await ctx.plugins.start();

  return ctx;
}

export async function shutdown(ctx: Context): Promise<void> {
  await ctx.plugins.stop();
}
