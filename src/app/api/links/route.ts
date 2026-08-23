import { NextResponse } from "next/server";

import { listLinks } from "@/lib/notes";

/**
 * The whole link graph, as a flat edge list.
 *
 * Ids only. Titles are already in the browser — the note list holds every one
 * of them, and the BM25 index is built from them — so sending them again would
 * be the same strings twice and a second thing to keep current when a note is
 * renamed.
 */
export async function GET() {
  return NextResponse.json(listLinks());
}
