import { Context, Service } from "cordis";

import { Registry, type Disposer } from "../registry";
import type { Command } from "../types";

/** Normalizes `"Mod+Shift+K"` to a canonical `"mod+shift+k"`. */
function normalize(binding: string): string {
  const parts = binding
    .toLowerCase()
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);

  const key = parts.pop() ?? "";
  const modifiers = new Set(parts.map((part) => (part === "cmd" || part === "ctrl" ? "mod" : part)));

  return [...["mod", "alt", "shift"].filter((m) => modifiers.has(m)), key].join("+");
}

/**
 * The key a binding refers to, independent of the modifiers held down.
 *
 * `event.key` reports the *composed* character, so on macOS Option+N is the
 * dead key "\u02dc" rather than "n" and an alt chord could never match. For letters
 * and digits the physical `event.code` is stable, so it wins; everything else
 * (Enter, Escape, ";", arrows) falls back to `event.key`.
 */
function baseKey(event: KeyboardEvent): string {
  const letter = /^Key([A-Z])$/.exec(event.code);
  if (letter) {
    return letter[1].toLowerCase();
  }
  const digit = /^Digit(\d)$/.exec(event.code);
  if (digit) {
    return digit[1];
  }
  return event.key.toLowerCase();
}

/** Describes a keyboard event in the same canonical form. */
function describe(event: KeyboardEvent): string {
  const modifiers: string[] = [];
  // `mod` is Cmd on macOS and Ctrl elsewhere, matching editor convention.
  if (event.metaKey || event.ctrlKey) {
    modifiers.push("mod");
  }
  if (event.altKey) {
    modifiers.push("alt");
  }
  if (event.shiftKey) {
    modifiers.push("shift");
  }
  return [...modifiers, baseKey(event)].join("+");
}

/**
 * Commands and their keybindings.
 *
 * A command is the unit a palette, a keybinding, and a button can all share, so
 * a plugin declares behavior once. Later registrations shadow earlier ones for
 * the same chord, which is how a plugin deliberately overrides a binding.
 */
export class CommandsService extends Service {
  readonly commands = new Registry<Command>();

  constructor(ctx: Context) {
    super(ctx, "commands");
  }

  register(command: Command): Disposer {
    return this.ctx.effect(
      () => this.commands.add(command),
      `ctx.commands.register(${command.id})`,
    );
  }

  list(): readonly Command[] {
    return this.commands.list();
  }

  async run(id: string): Promise<void> {
    const command = this.commands.list().find((entry) => entry.id === id);
    if (!command) {
      throw new Error(`no such command: ${id}`);
    }
    // Awaited, so the caller sees the failure — the palette reports it. The
    // keybinding path cannot await anything, which is what `dispatch` is for.
    await command.run();
  }

  /**
   * Runs a command, containing whatever it throws.
   *
   * `run()` is called inside the try rather than being handed straight to
   * `Promise.resolve`: its argument is evaluated first, so a command that
   * throws SYNCHRONOUSLY escapes the promise chain entirely. From a keydown
   * handler that means the exception unwinds into the browser as an unhandled
   * error — a plugin bug presenting as an app crash.
   */
  private dispatch(command: Command): void {
    const report = (error: unknown) => {
      this.ctx.logger("commands").error(error);
      try {
        this.ctx.ui.notify(
          `Command "${command.title}" failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          "error",
        );
      } catch {
        // No ui service to report through; the log above still has it.
      }
    };

    try {
      void Promise.resolve(command.run()).catch(report);
    } catch (error) {
      report(error);
    }
  }

  /**
   * Dispatches a keyboard event to a bound command.
   *
   * @returns true when a command ran, so the caller can prevent the default.
   */
  handleKey(event: KeyboardEvent): boolean {
    const chord = describe(event);
    // Last registration wins: search from the end.
    const commands = this.commands.list();
    for (let index = commands.length - 1; index >= 0; index--) {
      const command = commands[index];
      if (command.keybinding && normalize(command.keybinding) === chord) {
        this.dispatch(command);
        return true;
      }
    }
    return false;
  }
}
