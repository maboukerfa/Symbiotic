import { NextResponse } from "next/server";

import { createNote, listNotes } from "@/lib/notes";

export async function GET() {
  // No `q`: the note list is not searched here. The browser holds a BM25 index
  // over the titles and ranks a query against that, so this only ever answers
  // with all of them.
  return NextResponse.json(listNotes());
}

export async function POST() {
  return NextResponse.json(createNote(), { status: 201 });
}
