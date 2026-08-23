"use client";

import type { Context } from "cordis";

/**
 * Deletes a note, with the two pieces around the delete that both ways in need
 * — the ⌘/ command and the sidebar row's ✕.
 *
 * Deliberately not folded into `ctx.notes.remove`. Both of these are shell
 * concerns: the service is what plugins call, and it has no business opening a
 * modal or knowing that this app keeps the open note's id in `location.hash`.
 *
 * @returns whether the note actually went, so a caller can tell a cancelled
 *   confirmation from a completed delete.
 */
export async function deleteNote(
  ctx: Context,
  note: { id: string; title: string },
): Promise<boolean> {
  const title = note.title.trim() || "Untitled";
  if (!window.confirm(`Delete “${title}”? This cannot be undone.`)) {
    return false;
  }

  // Only when this is the note the fragment names — deleting any other one
  // leaves it pointing somewhere that still exists. Cleared *before* the
  // delete rather than after: `remove` yields while it re-reads the list, and
  // the shell effect that prefers the fragment over the list can run in that
  // gap, reopening the note being deleted.
  if (ctx.notes.current.get()?.id === note.id) {
    window.history.replaceState(null, "", window.location.pathname);
  }

  await ctx.notes.remove(note.id);
  ctx.ui.notify(`Deleted “${title}”.`);
  return true;
}
