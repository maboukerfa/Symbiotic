/**
 * The model seam.
 *
 * Creator mode needs exactly one capability — turn a description into plugin
 * source — so this is deliberately small: a provider interface, and one
 * implementation. Adding another provider means another `Provider` object, not
 * changes to the route that consumes it.
 *
 * The one implementation speaks OpenAI's `/chat/completions`, which is the
 * shape almost every vendor and local runner exposes — DeepSeek, OpenAI itself,
 * Ollama, vLLM, LM Studio, the aggregators. So "which model" is three
 * environment variables rather than a code change, and the interface above is
 * for a provider that is genuinely a different protocol.
 *
 * Nothing here is configured in code. With no API key the provider is absent,
 * and Creator mode reports itself unavailable rather than half-working.
 */

/** The OpenAI wire shape, which every endpoint reached here speaks. */
export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

/** A tool the model may call, described as JSON Schema. */
export type ToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type Completion = {
  text: string;
  /** Empty when the model answered with prose instead of calling a tool. */
  toolCalls: ToolCall[];
  model: string;
  usage?: { promptTokens?: number; completionTokens?: number };
};

export type Provider = {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  complete(
    messages: ChatMessage[],
    options?: { tools?: ToolSpec[] },
    signal?: AbortSignal,
  ): Promise<Completion>;
};

/**
 * Where an unconfigured install points.
 *
 * DeepSeek because that is what this app was built against, not because
 * anything here is specific to it — see `LLM_BASE_URL` to point it elsewhere.
 * The model has to move with the endpoint: no other provider answers to this
 * name, so changing one without the other fails at the first request.
 */
const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-v4-pro";

/**
 * Reads the first of several environment variables that is set.
 *
 * The `LLM_*` names are the current ones. `DEEPSEEK_*` came first, back when
 * the endpoint was assumed rather than configured, and is still honoured so an
 * existing `.env` keeps working — it is a deprecated spelling of the same
 * setting, not a second provider.
 */
function fromEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) {
      return value;
    }
  }
  return undefined;
}

/**
 * What the Creator panel calls the thing it is talking to.
 *
 * The host rather than a vendor name, because the vendor is exactly what this
 * file no longer knows: "api.openai.com" or "localhost:11434" tells you which
 * endpoint answered, where a hardcoded label would keep saying one provider's
 * name while the requests went somewhere else entirely.
 */
function labelFor(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "OpenAI-compatible";
  }
}

type ChatCompletionResponse = {
  choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
};

/**
 * A plain fetch against `/chat/completions` rather than a vendor SDK — one
 * less dependency, and the same code reaches every endpoint speaking this
 * protocol by changing the base URL.
 */
function openAiCompatible(apiKey: string): Provider {
  const baseUrl = (fromEnv("LLM_BASE_URL", "DEEPSEEK_BASE_URL") ?? DEFAULT_BASE_URL).replace(
    /\/$/,
    "",
  );
  const model = fromEnv("LLM_MODEL", "DEEPSEEK_MODEL") ?? DEFAULT_MODEL;
  const label = labelFor(baseUrl);

  return {
    id: "openai-compatible",
    label,
    model,

    async complete(messages, options, signal) {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          // Code generation wants the boring answer, not a creative one.
          temperature: 0,
          ...(options?.tools?.length
            ? {
                tools: options.tools.map((tool) => ({ type: "function", function: tool })),
                tool_choice: "auto",
              }
            : {}),
        }),
        signal,
      });

      const body = (await response.json().catch(() => null)) as ChatCompletionResponse | null;

      if (!response.ok) {
        // The provider's own message is far more useful than the status code
        // ("insufficient balance", "model not found"), so prefer it.
        throw new Error(
          body?.error?.message ?? `${label} request failed: ${response.status}`,
        );
      }

      const message = body?.choices?.[0]?.message;
      const text = typeof message?.content === "string" ? message.content : "";
      const toolCalls = message?.tool_calls ?? [];

      // A turn is empty only when it carries neither prose nor a tool call.
      if (!text.trim() && !toolCalls.length) {
        throw new Error(`${label} returned an empty completion`);
      }

      return {
        text,
        toolCalls,
        model,
        usage: {
          promptTokens: body?.usage?.prompt_tokens,
          completionTokens: body?.usage?.completion_tokens,
        },
      };
    },
  };
}

/** The configured provider, or null when no key is set. */
export function getProvider(): Provider | null {
  const apiKey = fromEnv("LLM_API_KEY", "DEEPSEEK_API_KEY");
  return apiKey ? openAiCompatible(apiKey) : null;
}
