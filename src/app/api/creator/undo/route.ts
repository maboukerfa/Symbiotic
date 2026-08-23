import { NextResponse } from "next/server";

import { deletePlugin, writePluginSource } from "@/lib/plugin-files";

export const dynamic = "force-dynamic";

/**
 * Reverts what Creator mode just wrote: restores the previous source, or
 * deletes the file when the generation created it.
 *
 * A generation that compiles can still be the wrong feature, so undo is a
 * first-class step rather than something to reconstruct from git.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as {
    id?: unknown;
    previous?: unknown;
  };

  if (typeof body.id !== "string" || !body.id) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }

  try {
    if (typeof body.previous === "string") {
      return NextResponse.json(writePluginSource(body.id, body.previous));
    }
    return NextResponse.json({ ok: deletePlugin(body.id) });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
}
