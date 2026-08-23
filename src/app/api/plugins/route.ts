import { NextResponse } from "next/server";

import { createPlugin, listPlugins } from "@/lib/plugin-files";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(listPlugins());
}

const TEMPLATE = `import type { Context } from "@/kernel";

export const name = "%ID%";

// Services this plugin needs. It stays unmounted until they all exist, and is
// unloaded again if one goes away — the same contract as a dsh plugin.
export const inject = ["commands", "ui"];

export function apply(ctx: Context) {
  ctx.commands.register({
    id: "%ID%.hello",
    title: "Say hello",
    run: () => ctx.ui.notify("Hello from %ID%"),
  });
}
`;

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as {
    id?: unknown;
    source?: unknown;
  };

  if (typeof body.id !== "string" || !body.id.trim()) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }

  const id = body.id.trim();
  const source =
    typeof body.source === "string" && body.source.trim()
      ? body.source
      : TEMPLATE.replaceAll("%ID%", id);

  try {
    return NextResponse.json(createPlugin(id, source), { status: 201 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
}
