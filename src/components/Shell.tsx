"use client";

import { useEffect, useState } from "react";

import { EditorBoundary, Slot, useCell, useCtx } from "@/kernel";

import CommandPalette from "./CommandPalette";
import Editor from "./Editor";
import { deleteNote } from "./delete-note";
import NoteSearch from "./NoteSearch";
import Notifications from "./Notifications";
import PluginPanel from "./PluginPanel";
import Sidebar from "./Sidebar";
import StatusBar from "./StatusBar";

/**
 * Takes a chord for the app: no browser default, and nothing further in sees it.
 *
 * Stopping propagation is the half that matters. Preventing the default only
 * settles what the *browser* does with a chord; a listener the editor attached
 * would still run, and ⌘K would open the search palette and BlockNote's link
 * popover at once.
 */
function claim(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

export default function Shell() {
  const ctx = useCtx();
  const current = useCell(ctx.notes.current);
  const summaries = useCell(ctx.notes.summaries);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);

  // Open the note named in the URL fragment, else the most recent one. The
  // fragment keeps the kernel above the router: navigating between notes never
  // remounts the app, so plugins are not torn down on every click.
  useEffect(() => {
    const fromHash = window.location.hash.slice(1);
    const target = fromHash || summaries[0]?.id;
    if (!current && target) {
      void ctx.notes.open(target);
    }
  }, [ctx, current, summaries]);

  useEffect(() => {
    if (current) {
      window.history.replaceState(null, "", `#${current.id}`);
    }
  }, [current]);

  // The shell's own commands go through the same service plugins use, so they
  // show up in the palette and a plugin can shadow them by binding the same
  // chord later.
  useEffect(() => {
    const disposers = [
      ctx.commands.register({
        id: "notes.create",
        title: "New note",
        // Not mod+n or mod+shift+n: browsers reserve both for new windows.
        keybinding: "mod+alt+n",
        run: () => ctx.notes.createAndOpen().then(() => undefined),
      }),
      ctx.commands.register({
        id: "notes.search",
        title: "Search notes",
        // ⌘K is free because the command palette moved to ⌘/ — and it is what
        // everything else with a search palette uses.
        keybinding: "mod+k",
        run: () => {
          // One overlay at a time: they share a z-index, and two stacked
          // palettes is a state with no way to read it.
          setPaletteOpen(false);
          setSearchOpen(true);
        },
      }),
      ctx.commands.register({
        id: "notes.delete",
        title: "Delete note",
        // No keybinding, deliberately. It is the only command the shell owns
        // that destroys something, and a chord is how that gets pressed by
        // accident — the palette is the whole of the way in.
        run: async () => {
          // Read the cell rather than the `current` this effect closed over:
          // commands are registered once per context, so that binding is the
          // note that was open when the shell mounted, not the one on screen.
          const note = ctx.notes.current.get();
          if (!note) {
            ctx.ui.notify("No note is open.", "error");
            return;
          }
          await deleteNote(ctx, note);
        },
      }),
    ];

    return () => {
      for (const dispose of disposers) {
        dispose();
      }
    };
  }, [ctx]);

  // The shell owns two bindings; everything else comes from plugins via
  // ctx.commands, which is why this handler defers to the service first.
  //
  // Listened for in the *capture* phase, so a registered chord is the thing
  // that runs rather than the second thing to happen. The editor binds chords
  // of its own — BlockNote's formatting toolbar takes ⌘K for links, which is
  // the chord search wants — and those listeners sit inside the document, so
  // nothing bubbling could have got there first.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      // Matched on `event.key`, not `event.code`: "/" sits on different
      // physical keys across layouts, so the character the user actually
      // produced is the right thing to compare. Shift is not excluded — some
      // layouts need it to type "/" at all.
      if ((event.metaKey || event.ctrlKey) && event.key === "/") {
        claim(event);
        setSearchOpen(false);
        setPaletteOpen((open) => !open);
        return;
      }
      // Not claimed: Escape has a meaning further in as well — closing
      // BlockNote's own menus — and the overlays here are only two of the
      // things it can be aimed at.
      if (event.key === "Escape") {
        setPaletteOpen(false);
        setSearchOpen(false);
        return;
      }
      if (ctx.commands.handleKey(event)) {
        claim(event);
      }
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [ctx]);

  return (
    <div className="shell" data-panel={panelOpen}>
      <Sidebar />

      {/*
        The way to another note once the sidebar is off the screen — which is
        the whole of what a narrow window shows of the app. Rendered always and
        revealed by CSS at the same width that hides the sidebar, rather than
        gated on a viewport measured here: one breakpoint, in one place, and no
        first paint that disagrees with the one the server rendered.

        It runs the command rather than the state behind it, so this button, ⌘K,
        and the palette's own "Search notes" row stay one thing.
      */}
      <button
        className="search-fab"
        onClick={() =>
          void ctx.commands.run("notes.search").catch((error: unknown) => {
            ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          })
        }
      >
        <svg
          viewBox="0 0 16 16"
          width="13"
          height="13"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          aria-hidden="true"
        >
          <circle cx="7" cy="7" r="4.4" />
          <path d="M10.4 10.4 14 14" strokeLinecap="round" />
        </svg>
        Search notes
      </button>

      <main className="main">
        {current ? (
          // Keyed by note so a failed render is retried on the next note, and
          // so "Try again" after fixing a plugin gets a fresh mount.
          <EditorBoundary key={current.id}>
            <Editor note={current} />
          </EditorBoundary>
        ) : (
          <div className="empty-state">
            <h1>No note open</h1>
            <p className="muted">
              Create one from the sidebar, press <kbd>⌘K</kbd> to search, or{" "}
              <kbd>⌘/</kbd> for the command palette.
            </p>
          </div>
        )}
      </main>

      {panelOpen ? <PluginPanel onClose={() => setPanelOpen(false)} /> : null}

      <StatusBar panelOpen={panelOpen} onTogglePanel={() => setPanelOpen((open) => !open)} />

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
      <NoteSearch open={searchOpen} onClose={() => setSearchOpen(false)} />
      <Notifications />
      <Slot name="overlay" />
    </div>
  );
}
