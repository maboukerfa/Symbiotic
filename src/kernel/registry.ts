/**
 * The primitive every seam is built on.
 *
 * A registry holds contributions keyed by an opaque handle and hands back a
 * disposer. Services wrap `add()` in `ctx.effect()`, which is what makes a
 * contribution disappear when its plugin unloads — the same reversible-effect
 * contract dsh uses for tools and prompt sections.
 *
 * It doubles as a `useSyncExternalStore` source: `list()` returns a cached
 * array whose identity only changes when the contents actually change, so React
 * re-renders exactly when a plugin adds or removes something.
 */

export type Disposer = () => void;

export class Registry<T> {
  #items = new Map<number, T>();
  #key = 0;
  #snapshot: readonly T[] | null = null;
  #listeners = new Set<() => void>();

  /**
   * @param compare — optional ordering; contributions are otherwise listed in
   *   registration order, which follows plugin mount order.
   */
  constructor(private readonly compare?: (a: T, b: T) => number) {}

  add(item: T): Disposer {
    const key = this.#key++;
    this.#items.set(key, item);
    this.#invalidate();

    return () => {
      if (this.#items.delete(key)) {
        this.#invalidate();
      }
    };
  }

  list = (): readonly T[] => {
    if (!this.#snapshot) {
      const items = [...this.#items.values()];
      this.#snapshot = this.compare ? items.sort(this.compare) : items;
    }
    return this.#snapshot;
  };

  subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  #invalidate(): void {
    this.#snapshot = null;
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

/**
 * A single-valued reactive cell, for state the shell reads and plugins watch
 * (the open note, the live editor handle).
 */
export class Cell<T> {
  #listeners = new Set<() => void>();

  constructor(private value: T) {}

  get = (): T => this.value;

  set(next: T): void {
    if (Object.is(next, this.value)) {
      return;
    }
    this.value = next;
    for (const listener of this.#listeners) {
      listener();
    }
  }

  subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };
}
