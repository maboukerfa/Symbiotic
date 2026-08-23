import { NextResponse } from "next/server";

import { deleteNote, getNote, renameNote } from "@/lib/notes";

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  const note = getNote((await params).id);
  return note
    ? NextResponse.json(note)
    : NextResponse.json({ error: "not found" }, { status: 404 });
}

/**
 * Renames a note.
 *
 * Bodies do not come through here any more: the document is a Yjs doc synced
 * over `/api/sync/:id`, and the sync server is what writes it. A request
 * carrying `content` is refused rather than ignored, so a stale client finds
 * out instead of believing its write landed.
 */
export async function PUT(request: Request, { params }: Params) {
  const body = (await request.json().catch(() => ({}))) as {
    content?: unknown;
    title?: unknown;
  };

  if (body.content !== undefined) {
    return NextResponse.json(
      { error: "the document is synced over /api/sync/:id, not written here" },
      { status: 400 },
    );
  }

  if (typeof body.title !== "string") {
    return NextResponse.json({ error: "title must be a string" }, { status: 400 });
  }

  // A title is a single line; newlines would break the list label.
  const title = body.title.replace(/\s+/g, " ").trim().slice(0, 200);

  const note = renameNote((await params).id, title);
  return note
    ? NextResponse.json(note)
    : NextResponse.json({ error: "not found" }, { status: 404 });
}

export async function DELETE(_request: Request, { params }: Params) {
  return deleteNote((await params).id)
    ? NextResponse.json({ ok: true })
    : NextResponse.json({ error: "not found" }, { status: 404 });
}
