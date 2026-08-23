import { Context, Service } from "cordis";

import { Registry, type Disposer } from "../registry";
import type { SuggestionMenu } from "../types";

/**
 * Menus a plugin opens with a trigger character of its own.
 *
 * `ctx.slashMenu` is this same mechanism nailed to `/` and merged with
 * BlockNote's default items. This is the general seam: a plugin registers a
 * trigger and a function from the typed query to items, and the editor renders
 * a controller for it. `@` to mention a note, `#` to tag, `:` for emoji.
 *
 * It has to be a seam rather than something a plugin can do for itself, because
 * BlockNote's `SuggestionMenuController` reads the live editor out of React
 * context and so must render *inside* `BlockNoteView` — which no UI slot is,
 * and none should be: a slot that rendered into the editor's own tree would let
 * a plugin's error boundary sit between ProseMirror and its view.
 *
 * Registering is an effect like everything else, so a menu disappears with the
 * plugin that added it, on the next keystroke, with no editor state to unwind.
 */
export class SuggestionsService extends Service {
  readonly menus = new Registry<SuggestionMenu>();

  constructor(ctx: Context) {
    super(ctx, "suggestions");
  }

  /**
   * Adds a menu.
   *
   * Nothing stops two plugins claiming the same character; both menus open and
   * BlockNote shows whichever it resolves first. That is left alone rather than
   * policed — the same "last registration wins" latitude keybindings have, and
   * a collision is visible the moment you type the character.
   */
  register(menu: SuggestionMenu): Disposer {
    if (menu.trigger.length !== 1) {
      throw new Error(
        `ctx.suggestions.register: trigger must be a single character, got ${JSON.stringify(menu.trigger)}`,
      );
    }

    return this.ctx.effect(
      () => this.menus.add(menu),
      `ctx.suggestions.register(${menu.title ?? menu.trigger})`,
    );
  }
}
