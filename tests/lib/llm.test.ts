import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getProvider, type ChatMessage, type ToolSpec } from "@/lib/llm";

/**
 * The model seam: which endpoint gets configured, and what goes over the wire.
 *
 * Both halves matter to the same claim — that this reaches any endpoint
 * speaking OpenAI's `/chat/completions`. The configuration half decides which
 * one; the request half is what makes "OpenAI-compatible" true rather than
 * merely intended. `fetch` is stubbed throughout, so nothing here leaves the
 * process.
 */

const VARIABLES = [
  "LLM_API_KEY",
  "LLM_BASE_URL",
  "LLM_MODEL",
  "DEEPSEEK_API_KEY",
  "DEEPSEEK_BASE_URL",
  "DEEPSEEK_MODEL",
];

const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const name of VARIABLES) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  vi.unstubAllGlobals();
});

/** A stubbed endpoint, plus the calls it received. */
function stubFetch(body: unknown, init: { ok?: boolean } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];

  vi.stubGlobal("fetch", (url: string, requestInit: RequestInit) => {
    calls.push({ url: String(url), init: requestInit });
    return Promise.resolve({
      ok: init.ok ?? true,
      status: init.ok === false ? 400 : 200,
      json: () => Promise.resolve(body),
    } as Response);
  });

  return calls;
}

const completion = (message: unknown, usage?: unknown) => ({
  choices: [{ message }],
  ...(usage ? { usage } : {}),
});

const user = (content: string): ChatMessage => ({ role: "user", content });

describe("getProvider availability", () => {
  it("is absent with no key, so Creator mode reports itself unavailable", () => {
    expect(getProvider()).toBeNull();
  });

  it("treats a blank key as no key", () => {
    process.env.LLM_API_KEY = "   ";
    expect(getProvider()).toBeNull();
  });

  it("is present once a key is set", () => {
    process.env.LLM_API_KEY = "sk-test";
    expect(getProvider()).not.toBeNull();
  });
});

describe("configuration", () => {
  it("defaults to DeepSeek when only a key is given", () => {
    process.env.LLM_API_KEY = "sk-test";
    const provider = getProvider()!;

    expect(provider.model).toBe("deepseek-v4-pro");
    expect(provider.label).toBe("api.deepseek.com");
  });

  it("points anywhere the base URL says", () => {
    process.env.LLM_API_KEY = "sk-test";
    process.env.LLM_BASE_URL = "https://api.openai.com/v1";
    process.env.LLM_MODEL = "gpt-4o";

    const provider = getProvider()!;
    expect(provider.model).toBe("gpt-4o");
    expect(provider.label).toBe("api.openai.com");
  });

  it("reaches a local runner", () => {
    process.env.LLM_API_KEY = "ollama";
    process.env.LLM_BASE_URL = "http://localhost:11434/v1";
    process.env.LLM_MODEL = "qwen2.5-coder";

    expect(getProvider()!.label).toBe("localhost:11434");
  });

  it("labels the provider by host rather than by vendor", () => {
    // A hardcoded vendor name would keep saying one provider while the
    // requests went somewhere else entirely.
    process.env.LLM_API_KEY = "sk-test";
    process.env.LLM_BASE_URL = "https://openrouter.ai/api/v1";

    expect(getProvider()!.label).toBe("openrouter.ai");
  });

  it("falls back to a generic label for a base URL it cannot parse", () => {
    process.env.LLM_API_KEY = "sk-test";
    process.env.LLM_BASE_URL = "not a url";

    expect(getProvider()!.label).toBe("OpenAI-compatible");
  });

  it("identifies itself by protocol, not by vendor", () => {
    process.env.LLM_API_KEY = "sk-test";
    expect(getProvider()!.id).toBe("openai-compatible");
  });
});

describe("the deprecated DEEPSEEK_ spellings", () => {
  it("still configures the provider, so an existing .env needs no edit", () => {
    process.env.DEEPSEEK_API_KEY = "sk-old";
    process.env.DEEPSEEK_BASE_URL = "https://api.deepseek.com";
    process.env.DEEPSEEK_MODEL = "deepseek-chat";

    const provider = getProvider()!;
    expect(provider.model).toBe("deepseek-chat");
    expect(provider.label).toBe("api.deepseek.com");
  });

  it("is overridden by the current names", () => {
    process.env.DEEPSEEK_API_KEY = "sk-old";
    process.env.DEEPSEEK_BASE_URL = "https://api.deepseek.com";
    process.env.DEEPSEEK_MODEL = "deepseek-v4-pro";
    process.env.LLM_API_KEY = "sk-new";
    process.env.LLM_BASE_URL = "https://api.openai.com/v1";
    process.env.LLM_MODEL = "gpt-4o";

    const provider = getProvider()!;
    expect(provider.model).toBe("gpt-4o");
    expect(provider.label).toBe("api.openai.com");
  });

  it("mixes with the current names one variable at a time", () => {
    process.env.DEEPSEEK_API_KEY = "sk-old";
    process.env.LLM_MODEL = "gpt-4o";

    expect(getProvider()!.model).toBe("gpt-4o");
  });
});

describe("the request", () => {
  async function complete(options?: { tools?: ToolSpec[] }) {
    process.env.LLM_API_KEY ??= "sk-test";
    const calls = stubFetch(completion({ content: "hello" }));
    await getProvider()!.complete([user("hi")], options);
    return { call: calls[0], body: JSON.parse(String(calls[0].init.body)) };
  }

  it("posts to /chat/completions under the configured base URL", async () => {
    process.env.LLM_BASE_URL = "https://api.openai.com/v1";
    const { call } = await complete();

    expect(call.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(call.init.method).toBe("POST");
  });

  it("tolerates a trailing slash on the base URL", async () => {
    process.env.LLM_BASE_URL = "https://api.openai.com/v1/";
    const { call } = await complete();

    expect(call.url).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("sends the key as a bearer token", async () => {
    process.env.LLM_API_KEY = "sk-secret";
    const { call } = await complete();

    expect(call.init.headers).toMatchObject({
      Authorization: "Bearer sk-secret",
      "Content-Type": "application/json",
    });
  });

  it("asks for the boring answer, unstreamed", async () => {
    const { body } = await complete();

    // Code generation wants determinism, and the caller reads one response.
    expect(body.temperature).toBe(0);
    expect(body.stream).toBe(false);
  });

  it("sends the configured model and the messages as given", async () => {
    process.env.LLM_MODEL = "gpt-4o";
    const { body } = await complete();

    expect(body.model).toBe("gpt-4o");
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("wraps tools in the function envelope and lets the model choose", async () => {
    const tool: ToolSpec = {
      name: "write_plugin",
      description: "Write the plugin file.",
      parameters: { type: "object", properties: {} },
    };
    const { body } = await complete({ tools: [tool] });

    expect(body.tools).toEqual([{ type: "function", function: tool }]);
    expect(body.tool_choice).toBe("auto");
  });

  it("omits the tool keys entirely when there are none", async () => {
    // An endpoint that does not implement tools should see a plain request.
    const { body } = await complete({ tools: [] });

    expect(body).not.toHaveProperty("tools");
    expect(body).not.toHaveProperty("tool_choice");
  });

  it("passes an abort signal through", async () => {
    process.env.LLM_API_KEY = "sk-test";
    const calls = stubFetch(completion({ content: "hello" }));
    const controller = new AbortController();

    await getProvider()!.complete([user("hi")], undefined, controller.signal);

    expect(calls[0].init.signal).toBe(controller.signal);
  });
});

describe("the response", () => {
  beforeEach(() => {
    process.env.LLM_API_KEY = "sk-test";
  });

  it("reads the assistant's prose", async () => {
    stubFetch(completion({ content: "the answer" }));
    const result = await getProvider()!.complete([user("hi")]);

    expect(result.text).toBe("the answer");
    expect(result.toolCalls).toEqual([]);
  });

  it("reads tool calls", async () => {
    const toolCall = {
      id: "call_1",
      type: "function",
      function: { name: "finish", arguments: "{}" },
    };
    stubFetch(completion({ content: null, tool_calls: [toolCall] }));

    const result = await getProvider()!.complete([user("hi")]);
    expect(result.toolCalls).toEqual([toolCall]);
    expect(result.text).toBe("");
  });

  it("reports the model and token usage", async () => {
    process.env.LLM_MODEL = "gpt-4o";
    stubFetch(completion({ content: "hi" }, { prompt_tokens: 12, completion_tokens: 34 }));

    const result = await getProvider()!.complete([user("hi")]);
    expect(result.model).toBe("gpt-4o");
    expect(result.usage).toEqual({ promptTokens: 12, completionTokens: 34 });
  });

  it("prefers the provider's own message to the status code", async () => {
    // "insufficient balance" or "model not found" is far more useful than 400.
    stubFetch({ error: { message: "insufficient balance" } }, { ok: false });

    await expect(getProvider()!.complete([user("hi")])).rejects.toThrow("insufficient balance");
  });

  it("names the endpoint when the failure carries no message", async () => {
    process.env.LLM_BASE_URL = "https://api.openai.com/v1";
    stubFetch({}, { ok: false });

    await expect(getProvider()!.complete([user("hi")])).rejects.toThrow(
      /api\.openai\.com request failed: 400/,
    );
  });

  it("rejects a turn carrying neither prose nor a tool call", async () => {
    process.env.LLM_BASE_URL = "https://api.openai.com/v1";
    stubFetch(completion({ content: "   " }));

    await expect(getProvider()!.complete([user("hi")])).rejects.toThrow(
      /api\.openai\.com returned an empty completion/,
    );
  });

  it("rejects a response that is not the expected shape", async () => {
    stubFetch({ unexpected: true });

    await expect(getProvider()!.complete([user("hi")])).rejects.toThrow(/empty completion/);
  });
});
