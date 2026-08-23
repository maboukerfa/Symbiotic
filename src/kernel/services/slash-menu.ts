import { Context, Service } from "cordis";

import { Registry, type Disposer } from "../registry";
import type { SlashMenuItem } from "../types";

/**
 * Slash-menu contributions.
 *
 * Items are merged with BlockNote's defaults at render time rather than being
 * pushed into the editor, so an unloaded plugin's item is gone from the very
 * next keystroke without touching editor state.
 */
export class SlashMenuService extends Service {
  readonly items = new Registry<SlashMenuItem>(
    (a, b) => (a.order ?? 0) - (b.order ?? 0),
  );

  constructor(ctx: Context) {
    super(ctx, "slashMenu");
  }

  register(item: SlashMenuItem): Disposer {
    return this.ctx.effect(
      () => this.items.add(item),
      `ctx.slashMenu.register(${item.title})`,
    );
  }
}
