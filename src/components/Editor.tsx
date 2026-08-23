"use client";

import { syntaxHighlighter } from "@blocknote/code-block";
import {
  BlockNoteEditor,
  combineByGroup,
  filterSuggestionItems,
} from "@blocknote/core";
import "@blocknote/core/fonts/inter.css";
import * as locales from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteView } from "@blocknote/mantine";
import "@blocknote/mantine/style.css";
import {
  getMathSlashMenuItems,
  locales as mathLocales,
} from "@blocknote/math-block";
import {
  getDefaultReactSlashMenuItems,
  SuggestionMenuController,
} from "@blocknote/react";
import { useEffect, useMemo } from "react";

import { Slot, useCell, useCtx, useRegistry } from "@/kernel";
import type { Editor as EditorHandle, Note } from "@/kernel";

import NoteTitle from "./NoteTitle";

/**
 * Every node and mark name a schema can render.
 *
 * The document's own type list comes from the server, which derived it from the
 * Yjs state without an editor and so reports raw ProseMirror node names — table
 * internals and marks included, not just the block types a plugin registers.
 * Comparing against the assembled ProseMirror schema is the only way to answer
 * "can this build render that" without keeping a hand-written list of
 * BlockNote's structural nodes in step with BlockNote.
 *
 * The probe editor is thrown away; it is never mounted, so it holds no DOM. It
 * cannot be the real one because collaboration binds an editor to the Yjs
 * fragment the moment it is created, and this check has to happen first.
 */
function renderableTypes(schema: Parameters<typeof BlockNoteEditor.create>[0]): Set<string> {
  const probe = BlockNoteEditor.create(schema);
  return new Set([
    ...Object.keys(probe.pmSchema.nodes),
    ...Object.keys(probe.pmSchema.marks),
  ]);
}

/**
 * True when the caret is deliberately in some other text field — the note
 * search, or the plugin panel's source editor.
 *
 * Focus must not be yanked out from under that, which would otherwise happen
 * every time editing a plugin triggers a reload and rebuilds the schema.
 */
function isTypingElsewhere(): boolean {
  const active = document.activeElement;
  return active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
}

export default function Editor({ note }: { note: Note }) {
  const ctx = useCtx();

  // Re-render (and therefore rebuild the schema) whenever a plugin contributes
  // or withdraws a block spec.
  const blockContributions = useRegistry(ctx.blocks.blocks);
  const inlineContributions = useRegistry(ctx.blocks.inline);

  const schema = useMemo(
    () => ctx.blocks.schema(),
    // `schema()` reads the registries these two values come from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ctx, blockContributions, inlineContributions],
  );

  // The Yjs room, not the editor, is what holds the document. That is what
  // makes a schema rebuild cheap: BlockNote fixes its schema at creation, so a
  // plugin toggling a block type still means building a new editor — but the
  // new one binds to the same live document, with nothing to carry across.
  //
  // Read, not opened: the room follows the open note from inside the service,
  // because opening one here would mean writing to its cells during a render
  // and updating the status bar out from under React.
  const open = useCell(ctx.sync.room);
  const room = open?.noteId === note.id ? open : null;

  const missing = useMemo(() => {
    const renderable = renderableTypes({ schema });
    return note.blockTypes.filter((type) => !renderable.has(type));
  }, [schema, note.blockTypes]);

  const editor = useMemo(() => {
    if (missing.length || !room) {
      // Binding an editor that cannot render these types would let it rewrite
      // the shared document into something the other clients lose content to.
      return null;
    }

    return BlockNoteEditor.create(
      withCollaboration({
        schema,
        // `syntaxHighlighter` colours the LaTeX source of a math block while
        // its popup is open — they declare `highlight: () => "latex"` and
        // render as plain text without a highlighter. It reaches the built-in
        // code block too, which had none. The rest is what the schema's inline
        // content specs carry and BlockNote does not pick up on its own; see
        // `BlocksService.inlineExtensions`. `withCollaboration` appends to this
        // array rather than replacing it, so the Yjs extensions still arrive.
        extensions: [syntaxHighlighter, ...ctx.blocks.inlineExtensions(schema)],
        // The defaults, plus the `math` section the math block and inline math
        // read their strings from. They fall back to bundled English without
        // one; naming it here is what makes them translatable alongside the
        // rest of the editor.
        dictionary: { ...locales.en, math: mathLocales.en },
        collaboration: {
          fragment: room.fragment,
          user: ctx.sync.identity,
          provider: room.provider,
          showCursorLabels: "activity",
        },
      }),
    ) as EditorHandle;
  }, [ctx, schema, room, missing]);

  // Publish the handle so plugins can reach the live document.
  useEffect(() => {
    if (!editor) {
      return;
    }
    return ctx.editor.attach(editor);
  }, [ctx, editor]);

  // Put the caret in the document as soon as a note opens, so you can type
  // without clicking first. This runs for every new editor instance — a note
  // switch, a new note, and a schema rebuild — which is also why focus returns
  // to where you were after a plugin adds or removes a block type.
  useEffect(() => {
    if (!editor) {
      return;
    }
    // Deferred a frame: BlockNote mounts its ProseMirror view in its own
    // effect, and focusing before that has run is a no-op.
    const frame = requestAnimationFrame(() => {
      if (!isTypingElsewhere()) {
        editor.focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [editor]);

  const pluginItems = useRegistry(ctx.slashMenu.items);
  const menus = useRegistry(ctx.suggestions.menus);
  const rejected = useCell(ctx.blocks.rejected);

  if (!editor) {
    if (!missing.length) {
      // The room is a tick behind the note; nothing to say about it yet.
      return (
        <div className="editor-pane">
          <NoteTitle note={note} />
        </div>
      );
    }

    return (
      <div className="editor-pane">
        <NoteTitle note={note} />
        <div className="editor-blocked">
          <h2>This note needs a plugin that is not loaded</h2>
          <p>
            It contains {missing.length === 1 ? "a block type" : "block types"}{" "}
            the current schema does not define:{" "}
            {missing.map((type) => (
              <code key={type}>{type}</code>
            ))}
            .
          </p>
          <p className="muted">
            Enable the plugin that provides {missing.length === 1 ? "it" : "them"} to edit
            this note. Editing is disabled meanwhile, so this window cannot rewrite the
            document into a shape the others cannot read.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="editor-pane">
      <NoteTitle note={note} />
      {rejected.length ? (
        <div className="schema-rejected">
          A plugin contributed {rejected.length === 1 ? "a type" : "types"} the editor cannot
          use, so {rejected.length === 1 ? "it was" : "they were"} left out:{" "}
          {rejected.map((type) => (
            <code key={type}>{type}</code>
          ))}
        </div>
      ) : null}
      <Slot name="editor.above" />
      <BlockNoteView
        editor={editor}
        // Replaced so plugin items can be merged with the defaults.
        slashMenu={false}
        // No save here any more. A keystroke goes into the Yjs document, which
        // the provider streams to the server and IndexedDB writes locally —
        // both without a round trip to wait on or a failure to retry.
        onChange={() => ctx.emit("editor/changed", editor)}
      >
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={async (query) =>
            filterSuggestionItems(
              combineByGroup(
                getDefaultReactSlashMenuItems(editor),
                // Core, but opt-in on the menu: the specs ship their items
                // separately so a host can place them. They carry their own
                // group ("Advanced"), so they sit with the code block rather
                // than in a section of their own.
                getMathSlashMenuItems(editor),
                pluginItems.map((item) => ({
                  title: item.title,
                  subtext: item.subtext,
                  aliases: item.aliases,
                  icon: item.icon,
                  group: item.group ?? "Plugins",
                  onItemClick: () => item.onItemClick(editor),
                })),
              ),
              query,
            )
          }
        />
        {/*
          A menu per plugin-registered trigger. These sit here rather than in a
          slot because `SuggestionMenuController` reads the editor out of React
          context, so it only works inside this tree.

          Unfiltered on the way out: `getItems` is handed the query and is the
          thing that knows what matching means for its own items — a mention
          menu ranks notes with BM25, which a title substring filter applied
          afterwards would only undo.
        */}
        {menus.map((menu, index) => (
          <SuggestionMenuController
            key={`${menu.trigger}:${index}`}
            triggerCharacter={menu.trigger}
            getItems={async (query) =>
              (await menu.getItems(query, editor)).map((item) => ({
                title: item.title,
                subtext: item.subtext,
                icon: item.icon,
                onItemClick: () => item.onItemClick(editor),
              }))
            }
          />
        ))}
      </BlockNoteView>
      <Slot name="editor.below" />
    </div>
  );
}
