import { NextResponse } from "next/server";

import { AGENT_SYSTEM_SUFFIX, AGENT_TOOLS } from "@/lib/creator-agent";
import { SYSTEM_PROMPT } from "@/lib/creator";
import { getProvider, type ChatMessage } from "@/lib/llm";
import { listPlugins } from "@/lib/plugin-files";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * One turn of the agentic Creator loop.
 *
 * Deliberately stateless: the browser owns the transcript, because the browser
 * is where the tools actually run. The server's job is to hold the API key and
 * to know the plugin API, not to know where the conversation has got to.
 */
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
    messages?: unknown;
  };

  if (!Array.isArray(body.messages)) {
    return NextResponse.json({ error: "messages must be an array" }, { status: 400 });
  }

  // The system turn is rebuilt here every round rather than trusted from the
  // client: it carries the plugin API and the id the plugin must use, and a
  // client is free to send whatever it likes.
  const existing = listPlugins();
  const target =
    typeof body.targetId === "string"
      ? (existing.find((plugin) => plugin.id === body.targetId) ?? null)
      : null;

  const system: ChatMessage = {
    role: "system",
    content: `${SYSTEM_PROMPT}\n${AGENT_SYSTEM_SUFFIX}\n\n${
      target
        ? `You are EDITING the plugin "${target.id}". write_plugin replaces its whole file.`
        : `You are creating a NEW plugin. Its id is fixed by the server; write \`export const name\` to match whatever write_plugin reports.`
    }`,
  };

  try {
    const completion = await provider.complete(
      [system, ...(body.messages as ChatMessage[])],
      { tools: AGENT_TOOLS },
      request.signal,
    );

    return NextResponse.json({
      text: completion.text,
      toolCalls: completion.toolCalls,
      model: completion.model,
      usage: completion.usage,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 502 },
    );
  }
}
