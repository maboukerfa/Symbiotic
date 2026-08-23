import { NextResponse } from "next/server";

import { generatePlugin } from "@/lib/creator";
import { getProvider } from "@/lib/llm";
import { createPlugin, getPlugin, writePluginSource } from "@/lib/plugin-files";

export const dynamic = "force-dynamic";
// Model calls outrun the default serverless budget on a long generation.
export const maxDuration = 120;

/** Whether Creator mode is usable, so the UI can say why it is not. */
export async function GET() {
  const provider = getProvider();
  return NextResponse.json(
    provider
      ? { available: true, provider: provider.label, model: provider.model }
      : {
          available: false,
          reason: "Set LLM_API_KEY in .env to enable Creator mode.",
        },
  );
}

export async function POST(request: Request) {
  const provider = getProvider();
  if (!provider) {
    return NextResponse.json(
      { error: "Creator mode is not configured. Set LLM_API_KEY in .env." },
      { status: 503 },
    );
  }

  const body = (await request.json().catch(() => ({}))) as {
    prompt?: unknown;
    targetId?: unknown;
  };

  if (typeof body.prompt !== "string" || !body.prompt.trim()) {
    return NextResponse.json({ error: "prompt is required" }, { status: 400 });
  }

  const targetId = typeof body.targetId === "string" ? body.targetId : undefined;

  try {
    // Keep the previous source so the UI can offer an undo: a generation that
    // compiles can still be the wrong feature.
    const previous = targetId ? (getPlugin(targetId)?.source ?? null) : null;

    const result = await generatePlugin(
      provider,
      { prompt: body.prompt, targetId },
      request.signal,
    );

    // Writing is what makes it live: the file watcher pushes the change to the
    // browser, which disposes the old fiber and mounts the new one.
    const record = targetId
      ? writePluginSource(result.id, result.source)
      : createPlugin(result.id, result.source);

    return NextResponse.json({
      id: record.id,
      file: record.file,
      source: record.source,
      created: !targetId,
      previous,
      model: result.model,
      repaired: result.repaired,
      usage: result.usage,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 502 },
    );
  }
}
