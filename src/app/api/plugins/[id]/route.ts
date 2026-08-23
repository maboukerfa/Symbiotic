import { NextResponse } from "next/server";

import {
  deletePlugin,
  getPlugin,
  setPluginState,
  writePluginSource,
} from "@/lib/plugin-files";

type Params = { params: Promise<{ id: string }> };

export const dynamic = "force-dynamic";

function fail(error: unknown, status = 400) {
  return NextResponse.json(
    { error: error instanceof Error ? error.message : String(error) },
    { status },
  );
}

export async function GET(_request: Request, { params }: Params) {
  try {
    const plugin = getPlugin((await params).id);
    return plugin
      ? NextResponse.json(plugin)
      : NextResponse.json({ error: "not found" }, { status: 404 });
  } catch (error) {
    return fail(error);
  }
}

/**
 * Accepts a source rewrite, a state change (disabled / config), or both.
 * Source is written first so a single call can save and re-enable at once.
 */
export async function PUT(request: Request, { params }: Params) {
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as {
    source?: unknown;
    disabled?: unknown;
    config?: unknown;
  };

  try {
    let plugin = getPlugin(id);
    if (!plugin) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }

    if (typeof body.source === "string") {
      plugin = writePluginSource(id, body.source);
    }

    const state: { disabled?: boolean; config?: Record<string, unknown> } = {};
    if (typeof body.disabled === "boolean") {
      state.disabled = body.disabled;
    }
    if (body.config && typeof body.config === "object" && !Array.isArray(body.config)) {
      state.config = body.config as Record<string, unknown>;
    }
    if (Object.keys(state).length) {
      plugin = setPluginState(id, state) ?? plugin;
    }

    return NextResponse.json(plugin);
  } catch (error) {
    return fail(error);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    return deletePlugin((await params).id)
      ? NextResponse.json({ ok: true })
      : NextResponse.json({ error: "not found" }, { status: 404 });
  } catch (error) {
    return fail(error);
  }
}
