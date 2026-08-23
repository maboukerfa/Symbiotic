import { Context, Service } from "cordis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommandsService } from "@/kernel/services/commands";
import type { Command } from "@/kernel/types";

/**
 * Commands, their chords, and the containment around running them.
 *
 * Keyboard events are plain objects here rather than real `KeyboardEvent`s.
 * The service reads exactly `code`, `key` and the four modifier flags off one,
 * so a duck-typed object exercises the real code path and the tests need no DOM.
 */

/** Stands in for the real notification surface, so failures can be asserted. */
class FakeUi extends Service {
  readonly notified: { message: string; kind: string }[] = [];

  constructor(ctx: Context) {
    super(ctx, "ui");
  }

  notify(message: string, kind = "info"): void {
    this.notified.push({ message, kind });
  }
}

type FakeEvent = {
  code?: string;
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
};

/** A keydown as the browser reports it: `code` is physical, `key` composed. */
function press(event: FakeEvent): KeyboardEvent {
  return {
    code: "",
    key: "",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...event,
  } as KeyboardEvent;
}

/** A letter chord, where `code` carries the physical key. */
const letter = (character: string, modifiers: FakeEvent = {}) =>
  press({ code: `Key${character.toUpperCase()}`, key: character, ...modifiers });

let ctx: Context;
let commands: CommandsService;
let ui: FakeUi;

beforeEach(async () => {
  ctx = new Context();
  await ctx.plugin(FakeUi);
  await ctx.plugin(CommandsService);
  commands = ctx.commands as CommandsService;
  // `ctx.ui` is declared as the real UiService by the kernel's module
  // augmentation; this one stands in for it and only needs `notify`.
  ui = ctx.ui as unknown as FakeUi;
});

afterEach(() => {
  vi.restoreAllMocks();
});

function register(command: Partial<Command> & Pick<Command, "id" | "run">) {
  return commands.register({ title: command.id, ...command });
}

describe("register", () => {
  it("lists what was registered", () => {
    register({ id: "a", title: "Alpha", run: () => {} });

    expect(commands.list().map((command) => command.id)).toEqual(["a"]);
  });

  it("unregisters through the disposer", () => {
    const dispose = register({ id: "a", run: () => {} });
    dispose();

    expect(commands.list()).toEqual([]);
  });

  it("unregisters when the plugin that registered it unloads", async () => {
    // Registration goes through ctx.effect, which is what makes a contribution
    // disappear with its plugin — the contract the whole plugin model rests on.
    const fiber = await ctx.plugin({
      inject: ["commands"],
      apply(child: Context) {
        child.commands.register({ id: "from-plugin", title: "From plugin", run: () => {} });
      },
    });

    expect(commands.list().map((command) => command.id)).toEqual(["from-plugin"]);

    await fiber.dispose();
    expect(commands.list()).toEqual([]);
  });
});

describe("run", () => {
  it("runs the command", async () => {
    const run = vi.fn();
    register({ id: "a", run });

    await commands.run("a");
    expect(run).toHaveBeenCalledOnce();
  });

  it("awaits an async command", async () => {
    let finished = false;
    register({
      id: "a",
      run: async () => {
        await Promise.resolve();
        finished = true;
      },
    });

    await commands.run("a");
    expect(finished).toBe(true);
  });

  it("rejects for an unknown command", async () => {
    await expect(commands.run("nope")).rejects.toThrow(/no such command: nope/);
  });

  it("lets a failure reach the caller, because the palette reports it", () => {
    // The contrast with the keybinding path below: here the caller awaits, so
    // the error is theirs to show.
    register({
      id: "a",
      run: () => {
        throw new Error("boom");
      },
    });

    return expect(commands.run("a")).rejects.toThrow("boom");
  });
});

describe("handleKey chord matching", () => {
  it("matches a canonical chord", () => {
    const run = vi.fn();
    register({ id: "a", keybinding: "mod+k", run });

    expect(commands.handleKey(letter("k", { metaKey: true }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it("treats mod as Cmd on macOS and Ctrl elsewhere", () => {
    const run = vi.fn();
    register({ id: "a", keybinding: "mod+k", run });

    commands.handleKey(letter("k", { metaKey: true }));
    commands.handleKey(letter("k", { ctrlKey: true }));

    expect(run).toHaveBeenCalledTimes(2);
  });

  it("normalises case, spacing, and the cmd/ctrl spellings", () => {
    for (const binding of ["Mod+Shift+K", " mod + shift + k ", "cmd+shift+k", "CTRL+SHIFT+K"]) {
      const run = vi.fn();
      const dispose = register({ id: binding, keybinding: binding, run });

      expect(
        commands.handleKey(letter("k", { metaKey: true, shiftKey: true })),
        binding,
      ).toBe(true);
      expect(run, binding).toHaveBeenCalledOnce();
      dispose();
    }
  });

  it("normalises modifier order", () => {
    const run = vi.fn();
    register({ id: "a", keybinding: "shift+alt+mod+k", run });

    expect(commands.handleKey(letter("k", { metaKey: true, altKey: true, shiftKey: true }))).toBe(
      true,
    );
    expect(run).toHaveBeenCalledOnce();
  });

  it("does not match when a modifier is missing or extra", () => {
    const run = vi.fn();
    register({ id: "a", keybinding: "mod+k", run });

    expect(commands.handleKey(letter("k"))).toBe(false);
    expect(commands.handleKey(letter("k", { metaKey: true, shiftKey: true }))).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("matches an alt chord through a macOS dead key", () => {
    // `event.key` reports the composed character, so on macOS Option+N is "˜"
    // and an alt chord could never match on it. `event.code` is the physical
    // key and is what the matcher uses for letters and digits.
    const run = vi.fn();
    register({ id: "a", keybinding: "alt+n", run });

    expect(commands.handleKey(press({ code: "KeyN", key: "˜", altKey: true }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it("matches a digit through its physical key", () => {
    const run = vi.fn();
    register({ id: "a", keybinding: "mod+1", run });

    expect(commands.handleKey(press({ code: "Digit1", key: "!", metaKey: true }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it("falls back to `key` for everything that is not a letter or digit", () => {
    const run = vi.fn();
    register({ id: "a", keybinding: "mod+/", run });

    expect(commands.handleKey(press({ code: "Slash", key: "/", metaKey: true }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it("matches named keys case-insensitively", () => {
    const run = vi.fn();
    register({ id: "a", keybinding: "Escape", run });

    expect(commands.handleKey(press({ code: "Escape", key: "Escape" }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it("ignores commands with no keybinding", () => {
    const run = vi.fn();
    register({ id: "a", run });

    expect(commands.handleKey(letter("a"))).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("lets the last registration win, which is how a plugin overrides a chord", () => {
    const first = vi.fn();
    const second = vi.fn();
    register({ id: "first", keybinding: "mod+k", run: first });
    register({ id: "second", keybinding: "mod+k", run: second });

    commands.handleKey(letter("k", { metaKey: true }));

    expect(second).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
  });

  it("falls back to the earlier binding once the later one unloads", () => {
    const first = vi.fn();
    const dispose = register({ id: "first", keybinding: "mod+k", run: first });
    register({ id: "second", keybinding: "mod+k", run: () => {} });

    dispose();
    commands.handleKey(letter("k", { metaKey: true }));

    expect(first).not.toHaveBeenCalled();
  });
});

describe("handleKey containment", () => {
  it("contains a command that throws synchronously", async () => {
    // The bug this guards: `run()`'s argument is evaluated before
    // `Promise.resolve` sees it, so a synchronous throw escapes the promise
    // chain entirely. From a keydown handler it unwinds into the browser as an
    // unhandled error — a plugin bug presenting as an app crash.
    register({
      id: "a",
      title: "Explode",
      keybinding: "mod+k",
      run: () => {
        throw new Error("boom");
      },
    });

    expect(() => commands.handleKey(letter("k", { metaKey: true }))).not.toThrow();
    await Promise.resolve();

    // Reaching the notification also means the log line before it ran.
    expect(ui.notified).toEqual([
      { message: 'Command "Explode" failed: boom', kind: "error" },
    ]);
  });

  it("still reports that a command ran, so the caller prevents the default", () => {
    register({
      id: "a",
      keybinding: "mod+k",
      run: () => {
        throw new Error("boom");
      },
    });

    expect(commands.handleKey(letter("k", { metaKey: true }))).toBe(true);
  });

  it("contains a command that rejects asynchronously", async () => {
    register({
      id: "a",
      title: "Explode later",
      keybinding: "mod+k",
      run: () => Promise.reject(new Error("later")),
    });

    commands.handleKey(letter("k", { metaKey: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(ui.notified[0].message).toBe('Command "Explode later" failed: later');
  });

  it("reports a thrown non-Error", () => {
    register({
      id: "a",
      title: "Odd",
      keybinding: "mod+k",
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      run: () => {
        throw "a string";
      },
    });

    commands.handleKey(letter("k", { metaKey: true }));

    expect(ui.notified[0].message).toBe('Command "Odd" failed: a string');
  });

  it("survives having no ui service to report through", async () => {
    // Reporting a failure must not itself become one. The log still has it.
    const bare = new Context();
    await bare.plugin(CommandsService);
    const bareCommands = bare.commands as CommandsService;

    bareCommands.register({
      id: "a",
      title: "Explode",
      keybinding: "mod+k",
      run: () => {
        throw new Error("boom");
      },
    });

    expect(() => bareCommands.handleKey(letter("k", { metaKey: true }))).not.toThrow();
  });
});
