import { NextResponse } from "next/server";

import { allocatePluginId } from "@/lib/creator";
import { getPlugin } from "@/lib/plugin-files";

export const dynamic = "force-dynamic";

/**
 * Starts an agentic session: reserves the id the plugin will be written under,
 * and captures the current source so the run can be undone.
 *
 * Id allocation belongs to the server so two prompts cannot collide on one
 * file, and so the model is told the id rather than inventing one.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as {
    prompt?: unknown;
    targetId?: unknown;
  };

  if (typeof body.prompt !== "string" || !body.prompt.trim()) {
    return NextResponse.json({ error: "prompt is required" }, { status: 400 });
  }

  if (typeof body.targetId === "string" && body.targetId) {
    const existing = getPlugin(body.targetId);
    if (!existing) {
      return NextResponse.json({ error: `no such plugin: ${body.targetId}` }, { status: 404 });
    }
    return NextResponse.json({
      id: existing.id,
      isNew: false,
      previous: existing.source,
    });
  }

  return NextResponse.json({
    id: allocatePluginId(body.prompt),
    isNew: true,
    previous: null,
  });
}
