import { describe, expect, it, vi } from "vitest";

import { Cell, Registry } from "@/kernel/registry";

/**
 * The primitive every seam is built on, and a `useSyncExternalStore` source.
 *
 * The identity rules are the whole contract. React re-renders when `list()`
 * returns a new array, so an array rebuilt on every read renders forever, and a
 * cached one that survives a change never renders at all. Both failures are
 * invisible in a unit that only checks contents.
 */

describe("Registry", () => {
  it("lists what was added, in registration order", () => {
    const registry = new Registry<string>();
    registry.add("first");
    registry.add("second");

    expect(registry.list()).toEqual(["first", "second"]);
  });

  it("returns the same array identity until the contents change", () => {
    const registry = new Registry<string>();
    registry.add("a");

    const first = registry.list();
    expect(registry.list()).toBe(first);

    registry.add("b");
    expect(registry.list()).not.toBe(first);
  });

  it("removes exactly the entry its disposer belongs to", () => {
    const registry = new Registry<string>();
    const disposeA = registry.add("a");
    registry.add("b");

    disposeA();
    expect(registry.list()).toEqual(["b"]);
  });

  it("removes the right entry when two are equal", () => {
    // Keyed by an opaque handle rather than by value, so duplicates are
    // independent — two plugins contributing the same thing unload separately.
    const registry = new Registry<string>();
    registry.add("same");
    const disposeSecond = registry.add("same");

    disposeSecond();
    expect(registry.list()).toEqual(["same"]);
  });

  it("is safe to dispose twice", () => {
    const registry = new Registry<string>();
    const dispose = registry.add("a");

    dispose();
    const afterFirst = registry.list();
    dispose();

    expect(registry.list()).toBe(afterFirst);
    expect(registry.list()).toEqual([]);
  });

  it("sorts by the comparator when given one", () => {
    const registry = new Registry<number>((a, b) => a - b);
    registry.add(3);
    registry.add(1);
    registry.add(2);

    expect(registry.list()).toEqual([1, 2, 3]);
  });

  it("notifies subscribers on add and on remove", () => {
    const registry = new Registry<string>();
    const listener = vi.fn();
    registry.subscribe(listener);

    const dispose = registry.add("a");
    expect(listener).toHaveBeenCalledTimes(1);

    dispose();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("does not notify a subscriber that unsubscribed", () => {
    const registry = new Registry<string>();
    const listener = vi.fn();
    registry.subscribe(listener)();

    registry.add("a");
    expect(listener).not.toHaveBeenCalled();
  });

  it("does not notify when a disposer removes nothing", () => {
    const registry = new Registry<string>();
    const dispose = registry.add("a");
    dispose();

    const listener = vi.fn();
    registry.subscribe(listener);
    dispose();

    expect(listener).not.toHaveBeenCalled();
  });

  it("gives a subscriber a list that already reflects the change", () => {
    const registry = new Registry<string>();
    const seen: number[] = [];
    registry.subscribe(() => seen.push(registry.list().length));

    registry.add("a");
    registry.add("b");

    expect(seen).toEqual([1, 2]);
  });
});

describe("Cell", () => {
  it("holds its initial value", () => {
    expect(new Cell("initial").get()).toBe("initial");
  });

  it("notifies on a change", () => {
    const cell = new Cell("a");
    const listener = vi.fn();
    cell.subscribe(listener);

    cell.set("b");

    expect(cell.get()).toBe("b");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("notifies nobody when the value is Object.is-equal", () => {
    const cell = new Cell("a");
    const listener = vi.fn();
    cell.subscribe(listener);

    cell.set("a");

    expect(listener).not.toHaveBeenCalled();
  });

  it("compares by identity, not by contents", () => {
    // Two equal arrays are two values: the whole point of holding one is that
    // React can diff on identity.
    const cell = new Cell<readonly string[]>([]);
    const listener = vi.fn();
    cell.subscribe(listener);

    cell.set([]);

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("treats NaN as unchanged, as Object.is does", () => {
    const cell = new Cell(Number.NaN);
    const listener = vi.fn();
    cell.subscribe(listener);

    cell.set(Number.NaN);

    expect(listener).not.toHaveBeenCalled();
  });

  it("stops notifying once unsubscribed", () => {
    const cell = new Cell("a");
    const listener = vi.fn();
    cell.subscribe(listener)();

    cell.set("b");

    expect(listener).not.toHaveBeenCalled();
  });
});
