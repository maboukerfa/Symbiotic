import { Context, Service } from "cordis";

import { Cell, Registry, type Disposer } from "../registry";
import type { Notification, SlotEntry, SlotName, WrapperEntry } from "../types";

const NOTIFICATION_MS = 4000;

/**
 * React surface area a plugin can contribute to.
 *
 * The shell renders `<Slot name="…" />` at each extension point and asks this
 * service what belongs there. Because a contribution is an effect, unloading a
 * plugin removes its UI on the next render — no unmount bookkeeping in the
 * plugin itself.
 */
export class UiService extends Service {
  readonly slots = new Registry<SlotEntry>((a, b) => (a.order ?? 0) - (b.order ?? 0));
  readonly wrappers = new Registry<WrapperEntry>((a, b) => (a.order ?? 0) - (b.order ?? 0));
  readonly notifications = new Cell<readonly Notification[]>([]);

  // A plain `private` field, not `#private`: Cordis calls service methods
  // with a shadow `this` whose prototype chain reaches the instance, and an
  // ECMAScript private field brand-checks against the instance itself, so
  // `this.#x` throws inside any service method. TypeScript `private` compiles
  // to an ordinary property and works.
  private nextId = 1;

  constructor(ctx: Context) {
    super(ctx, "ui");
  }

  slot(
    name: SlotName,
    component: React.ComponentType,
    options: { order?: number; title?: string } = {},
  ): Disposer {
    return this.ctx.effect(
      () => this.slots.add({ name, component, ...options }),
      `ctx.ui.slot(${name})`,
    );
  }

  /**
   * Wraps the entire shell in a component.
   *
   * Use this when a plugin must supply React context to the whole tree rather
   * than render something at a point — the dark-mode plugin uses it to hand
   * BlockNote a colour-scheme preference. A wrapper must render its `children`.
   */
  wrap(
    component: React.ComponentType<{ children: React.ReactNode }>,
    options: { order?: number; title?: string } = {},
  ): Disposer {
    return this.ctx.effect(
      () => this.wrappers.add({ component, ...options }),
      `ctx.ui.wrap(${options.title ?? "anonymous"})`,
    );
  }

  /** Components registered for one slot, in order. */
  entries(name: SlotName): readonly SlotEntry[] {
    return this.slots.list().filter((entry) => entry.name === name);
  }

  notify(message: string, kind: Notification["kind"] = "info"): void {
    const id = this.nextId++;
    this.notifications.set([...this.notifications.get(), { id, message, kind }]);

    // Errors stay until dismissed; they usually need reading, and a plugin
    // that fails on mount would otherwise flash its reason and vanish.
    if (kind !== "error") {
      setTimeout(() => this.dismiss(id), NOTIFICATION_MS);
    }
  }

  dismiss(id: number): void {
    this.notifications.set(this.notifications.get().filter((entry) => entry.id !== id));
  }
}
