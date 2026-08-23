/**
 * The plugin-facing API.
 *
 * Everything a plugin can import from `"@/kernel"` is re-exported here; the
 * loader's module shim resolves that specifier to this module's exports.
 */

export { Cell, Registry, type Disposer } from "./registry";
export {
  Bm25Index,
  endsMidWord,
  tokenize,
  type Bm25Snapshot,
  type Match,
} from "./search/bm25";
export {
  EditorBoundary,
  KernelContext,
  Slot,
  useCell,
  useCtx,
  useRegistry,
  useSlot,
  Wrappers,
} from "./react";
export { blockText, inlineRuns, mapInline, type InlineRun } from "./document";
export { KernelProvider } from "./provider";
export { boot, shutdown } from "./context";
export { PluginLoader } from "./loader";
export { AVAILABLE_MODULES } from "./runtime";

export { BlocksService } from "./services/blocks";
export { CommandsService } from "./services/commands";
export { EditorService } from "./services/editor";
export { LinksService } from "./services/links";
export { NotesService, type RenameState } from "./services/notes";
export { SlashMenuService } from "./services/slash-menu";
export { SuggestionsService } from "./services/suggestions";
export {
  SyncService,
  type Collaborator,
  type Peer,
  type SyncRoom,
  type SyncStatus,
} from "./services/sync";
export { UiService } from "./services/ui";

export type { Context } from "cordis";
export type {
  BlockSpec,
  Command,
  Editor,
  InlineContentSpec,
  Note,
  NoteLink,
  NoteProposal,
  NoteSummary,
  Notification,
  PluginRecord,
  PluginStatus,
  ProposeNotes,
  RenameDraft,
  SettingField,
  SettingsSchema,
  SlashMenuItem,
  SlotEntry,
  SlotName,
  SuggestionItem,
  SuggestionMenu,
  WrapperEntry,
} from "./types";
