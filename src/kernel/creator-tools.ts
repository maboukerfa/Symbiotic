"use client";

import type { Context } from "cordis";

/**
 * The tools the Creator agent runs, executed against the LIVE app.
 *
 * These live in the browser because that is where the thing being tested is:
 * the registries a plugin contributes to, and the DOM it renders. A server-side
 * tool could confirm a file compiles; only these can confirm a feature exists.
 */

export type ToolOutcome = { ok: boolean; result: unknown };

/** How long to let a write settle before reporting whether it mounted. */
const MOUNT_SETTLE_MS = 900;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function summariseRuntime(ctx: Context) {
  const slots = ctx.ui.slots.list();

  return {
    plugins: ctx.plugins.list().map((plugin) => ({
      id: plugin.record.id,
      state: plugin.state,
      error: plugin.error,
    })),
    commands: ctx.commands.list().map((command) => ({
      id: command.id,
      title: command.title,
      keybinding: command.keybinding ?? null,
    })),
    slots: slots.reduce<Record<string, number>>((counts, entry) => {
      counts[entry.name] = (counts[entry.name] ?? 0) + 1;
      return counts;
    }, {}),
    blockTypes: ctx.blocks.blocks.list().map((entry) => entry.type),
    inlineTypes: ctx.blocks.inline.list().map((entry) => entry.type),
    noteCount: ctx.notes.summaries.get().length,
    openNote: ctx.notes.current.get()?.id ?? null,
  };
}

async function writePlugin(
  ctx: Context,
  pluginId: string,
  source: string,
): Promise<ToolOutcome> {
  // Whether this is a create or an update is decided per call, not once per
  // session: the agent's second write_plugin is an update even when its first
  // one created the file. Deciding up front made every retry fail with
  // "plugin already exists", which is exactly when a retry matters most.
  const exists = (await fetch(`/api/plugins/${pluginId}`)).ok;

  const response = await fetch(exists ? `/api/plugins/${pluginId}` : "/api/plugins", {
    method: exists ? "PUT" : "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(exists ? { source } : { id: pluginId, source }),
  });

  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) {
    return { ok: false, result: { written: false, error: body.error ?? "write failed" } };
  }

  await ctx.plugins.reload(pluginId);
  // The mount is asynchronous — an unmet `inject` leaves a plugin pending for a
  // moment — so let it settle before reporting a verdict.
  await delay(MOUNT_SETTLE_MS);

  const status = ctx.plugins.list().find((plugin) => plugin.record.id === pluginId);

  return {
    ok: status?.state === "active",
    result: {
      written: true,
      id: pluginId,
      state: status?.state ?? "unknown",
      error: status?.error ?? null,
      // A plugin reported as failed while an older version keeps running is a
      // specific, confusing state — say so rather than just "failed".
      runningPreviousVersion: status?.staleCode ?? false,
    },
  };
}

export async function runCreatorTool(
  ctx: Context,
  pluginId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  switch (name) {
    case "inspect_runtime":
      return { ok: true, result: summariseRuntime(ctx) };

    case "read_plugin": {
      const id = String(args.id ?? "");
      const plugin = ctx.plugins.list().find((entry) => entry.record.id === id);
      return plugin
        ? { ok: true, result: { id, source: plugin.record.source } }
        : { ok: false, result: { error: `no such plugin: ${id}` } };
    }

    case "write_plugin": {
      const source = args.source;
      if (typeof source !== "string" || !source.trim()) {
        return { ok: false, result: { error: "source must be a non-empty string" } };
      }
      return writePlugin(ctx, pluginId, source);
    }

    case "check_ui": {
      const selector = String(args.selector ?? "");
      let matches: Element[];
      try {
        matches = [...document.querySelectorAll(selector)];
      } catch {
        return { ok: false, result: { error: `invalid selector: ${selector}` } };
      }

      const texts = matches
        .slice(0, 5)
        .map((element) => (element.textContent ?? "").trim().slice(0, 200));
      const expect = typeof args.expectText === "string" ? args.expectText : null;
      const contains = expect ? texts.some((text) => text.includes(expect)) : null;

      return {
        // An expectation that is not met is a failed check, not a failed call —
        // the model must see `ok: false` to know it has more work to do.
        ok: matches.length > 0 && contains !== false,
        result: { selector, matched: matches.length, texts, expectText: expect, contains },
      };
    }

    case "run_command": {
      const id = String(args.id ?? "");
      try {
        await ctx.commands.run(id);
        return { ok: true, result: { id, ran: true } };
      } catch (error) {
        return {
          ok: false,
          result: { id, ran: false, error: error instanceof Error ? error.message : String(error) },
        };
      }
    }

    default:
      return { ok: false, result: { error: `unknown tool: ${name}` } };
  }
}
