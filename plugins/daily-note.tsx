/**
 * Creates (or opens) today's note.
 *
 * Demonstrates: a command with a keybinding, and driving note storage from a
 * plugin. Open the palette with ⌘/, or press ⌘⇧D.
 */

import type { Context } from "@/kernel";

export const name = "daily-note";
export const inject = ["commands", "notes", "ui"];

function today(): string {
  return new Date().toLocaleDateString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

export function apply(ctx: Context) {
  ctx.commands.register({
    id: "daily-note.open",
    title: "Open today's daily note",
    keybinding: "mod+shift+d",
    async run() {
      const title = today();

      // Reuse today's note if it already exists.
      const existing = ctx.notes.summaries.get().find((note) => note.title === title);
      if (existing) {
        await ctx.notes.open(existing.id);
        ctx.ui.notify(`Opened ${title}`);
        return;
      }

      // The title is its own field now, so it is set directly rather than
      // written as a heading and derived back out of the body.
      const note = await ctx.notes.create();
      await ctx.notes.rename(note.id, title);
      await ctx.notes.open(note.id);
      ctx.ui.notify(`Created ${title}`, "success");
    },
  });
}
