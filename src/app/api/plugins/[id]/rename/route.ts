import { NextResponse } from "next/server";

import { renamePlugin } from "@/lib/plugin-files";

type Params = { params: Promise<{ id: string }> };

export const dynamic = "force-dynamic";

/**
 * Renames a plugin.
 *
 * Its own endpoint rather than a field on PUT: a rename changes the resource's
 * identity, so the record that comes back is not the one the URL addressed.
 */
export async function POST(request: Request, { params }: Params) {
  const body = (await request.json().catch(() => ({}))) as { id?: unknown };

  if (typeof body.id !== "string" || !body.id.trim()) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }

  try {
    return NextResponse.json(renamePlugin((await params).id, body.id.trim()));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json(
      { error: message },
      { status: message.startsWith("no such plugin") ? 404 : 400 },
    );
  }
}
