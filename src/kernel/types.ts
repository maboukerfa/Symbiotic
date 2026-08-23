import type { BlockNoteEditor } from "@blocknote/core";

/** A BlockNote editor whose schema is assembled at runtime from plugins. */
export type Editor = BlockNoteEditor<any, any, any>;

/**
 * A BlockNote block / inline-content spec, as returned by `createReactBlockSpec`
 * or `createReactInlineContentSpec`.
 *
 * These stay loosely typed on purpose: the schema is composed at runtime from
 * whatever plugins are mounted, so no static type can describe it. Plugins get
 * precise types inside their own file, where the spec is a concrete value.
 */
export type BlockSpec = any;
export type InlineContentSpec = any;

/**
 * A note as a list sees it.
 *
 * Nothing here is derived from the body. The document is a CRDT that changes
 * continuously, so a summary carrying a label or an excerpt borrowed from it
 * would be stale a keystroke later — which is why the sidebar used to re-fetch
 * this list as you typed. These fields move only on a rename, create, or delete.
 */
export type NoteSummary = {
  id: string;
  /** What the user typed in the title field. Often empty; render "Untitled". */
  title: string;
  updatedAt: number;
};

export type Note = NoteSummary & {
  /**
   * Node types the document contains, as the sync server derived them from the
   * Yjs state. The editor compares these against the schema its plugins
   * assembled and refuses to mount when something is missing.
   */
  blockTypes: string[];
};

/**
 * One note pointing at another.
 *
 * Ids on both ends. What made the link — a mention chip, or anything else a
 * plugin invents that stores a `noteId` — is not recorded: the graph is about
 * which documents refer to which, and two notes are no more linked for having
 * been linked twice.
 */
export type NoteLink = {
  from: string;
  to: string;
};

/**
 * A note that does not exist, which something thinks should.
 *
 * The search palette offers these alongside the notes it found, so the answer
 * to "where is that note" can be "it isn't, shall I make it". What proposes
 * them is left open: `mention.tsx` proposes the `@name`s in the open document
 * that resolved to nothing.
 */
export type NoteProposal = {
  /** The title it would be created with. */
  title: string;
  /** Why it is being proposed — shown under the title. */
  reason?: string;
  /**
   * Called once the note exists and before it is opened, so whatever proposed
   * it can point itself at the result.
   *
   * Before, not after, deliberately: a proposal that came out of the open
   * document has to edit that document, and opening the new note first would
   * unmount the editor holding it.
   */
  onCreated?: (note: Note) => void | Promise<void>;
};

/**
 * Asked for proposals each time the palette's query changes.
 *
 * The query is passed rather than applied afterwards: what counts as a match
 * for a proposal is the proposer's business, and a filter here could only
 * second-guess it.
 */
export type ProposeNotes = (
  query: string,
) => NoteProposal[] | Promise<NoteProposal[]>;

/** The mutable draft handed to `note/before-rename` listeners. */
export type RenameDraft = {
  readonly noteId: string;
  /** Listeners may replace this to change what gets written. */
  title: string;
};

export type SlashMenuItem = {
  title: string;
  /** Groups items under a heading; matches BlockNote's default group names. */
  group?: string;
  subtext?: string;
  aliases?: string[];
  icon?: React.ReactNode;
  /** Lower sorts first among items in the same group. Defaults to 0. */
  order?: number;
  onItemClick: (editor: Editor) => void;
};

/**
 * One entry in a plugin's suggestion menu.
 *
 * Deliberately close to `SlashMenuItem`, minus the grouping: a menu opened by
 * its own trigger character has nothing to be merged with, so there is nothing
 * to group against.
 */
export type SuggestionItem = {
  title: string;
  subtext?: string;
  /**
   * An element, not a `ReactNode` as elsewhere: BlockNote renders the icon
   * itself and its own item type asks for an element.
   */
  icon?: React.ReactElement;
  onItemClick: (editor: Editor) => void;
};

/**
 * A menu that opens when its trigger character is typed in the document.
 *
 * The slash menu is this mechanism fixed to `/` and merged with BlockNote's own
 * items; this is the general form, for a plugin that wants a menu of its own —
 * `@` for mentions, `#` for tags, `:` for emoji.
 *
 * Items are asked for per query rather than registered up front, because the
 * interesting menus are the ones whose contents are a function of what has been
 * typed: a mention menu lists notes ranked against the query, and there is no
 * static list of those to register.
 */
export type SuggestionMenu = {
  /** The character that opens it. One menu per character. */
  trigger: string;
  /** Named in errors, and used to tell two menus apart. */
  title?: string;
  /** The text typed since the trigger; empty the moment it opens. */
  getItems: (
    query: string,
    editor: Editor,
  ) => SuggestionItem[] | Promise<SuggestionItem[]>;
};

export type Command = {
  id: string;
  title: string;
  /**
   * A key chord like `"mod+shift+k"`. `mod` is Cmd on macOS, Ctrl elsewhere.
   * Bindings are matched against the last registration to win, so a plugin
   * mounted later can deliberately shadow an earlier one.
   */
  keybinding?: string;
  /** Hides the command from the palette while leaving its keybinding live. */
  hidden?: boolean;
  run: () => void | Promise<void>;
};

/**
 * Where a plugin can contribute React UI.
 *
 * These are the shell's extension points. A plugin renders into a slot with
 * `ctx.ui.slot(name, Component)`; unloading the plugin removes the component.
 */
export type SlotName =
  | "sidebar.top"
  | "sidebar.bottom"
  | "editor.above"
  | "editor.below"
  | "statusbar.left"
  | "statusbar.right"
  | "panel"
  /**
   * Floats above the whole app. Nothing positions these for you — a component
   * here is responsible for its own `position: fixed` placement, which is what
   * makes free-floating widgets possible without a wrapper remounting the tree.
   */
  | "overlay";

export type SlotEntry = {
  name: SlotName;
  component: React.ComponentType;
  /** Lower renders first. Defaults to 0. */
  order?: number;
  /** Identifies a `panel` contribution in the panel switcher. */
  title?: string;
};

/**
 * A component that wraps the whole shell.
 *
 * Slots render *at* a point; a wrapper renders *around* everything, which is
 * what a plugin needs when it must provide React context to the entire tree
 * (a theme, a locale, a data provider) rather than draw something.
 */
export type WrapperEntry = {
  component: React.ComponentType<{ children: React.ReactNode }>;
  /** Lower wraps further out. Defaults to 0. */
  order?: number;
  /** Named in the error message if the wrapper throws. */
  title?: string;
};

export type Notification = {
  id: number;
  message: string;
  kind: "info" | "error" | "success";
};

/**
 * One configurable value a plugin exposes.
 *
 * A plugin declares these in a `settings` export; the plugin panel renders a
 * control per field and writes the result to that plugin's entry in
 * `harness.json`. This is deliberately a small, closed vocabulary rather than a
 * general schema language: it has to be renderable as a form, and a plugin
 * author should be able to write one without reading a spec.
 */
export type SettingField =
  | { type: "boolean"; label: string; description?: string; default?: boolean }
  | {
      type: "string";
      label: string;
      description?: string;
      default?: string;
      placeholder?: string;
    }
  | {
      type: "number";
      label: string;
      description?: string;
      default?: number;
      min?: number;
      max?: number;
      step?: number;
    }
  | {
      type: "select";
      label: string;
      description?: string;
      default?: string;
      options: { value: string; label?: string }[];
    };

/** A plugin's `settings` export: config key → how to edit it. */
export type SettingsSchema = Record<string, SettingField>;

/** A plugin as the server reports it. Mirrors `lib/plugin-files.ts`. */
export type PluginRecord = {
  id: string;
  file: string;
  source: string;
  code: string | null;
  error: string | null;
  disabled: boolean;
  config: Record<string, unknown>;
  mtime: number;
};

/**
 * Runtime status of a plugin in the browser, on top of its server record.
 *
 * `pending` is not an error: it means the plugin mounted but is waiting for a
 * service it declared in `inject`. Cordis activates it by itself the moment
 * that service appears, which is how load order stays a consequence of
 * dependencies rather than of list position.
 */
export type PluginStatus = {
  record: PluginRecord;
  state: "active" | "pending" | "disabled" | "failed";
  /** Compile or mount failure, whichever stopped it. */
  error: string | null;
  /** True while an older version stays mounted because the new one failed. */
  staleCode: boolean;
  /** The plugin's `settings` export, when it declares one. */
  settings: SettingsSchema | null;
};
