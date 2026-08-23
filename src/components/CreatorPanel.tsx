"use client";

import { useEffect, useRef, useState } from "react";

import { useCell, useCtx } from "@/kernel";
import { runCreatorTool } from "@/kernel/creator-tools";

type Availability =
  | { state: "checking" }
  | { state: "ready"; provider: string; model: string }
  | { state: "unavailable"; reason: string };

type Outcome = {
  id: string;
  file: string;
  created: boolean;
  /** Source before this generation, or null when the plugin is new. */
  previous: string | null;
  model: string;
  repaired: boolean;
};

const MAX_ROUNDS = 16;

/** One line of what the agent did, for the transcript. */
type Step = { label: string; detail?: string; ok: boolean };

type Turn = {
  role: "assistant" | "tool" | "user";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
};

const EXAMPLES = [
  "Show the current note's character count in the status bar",
  "Add a command that converts the whole note to uppercase",
  "A sidebar panel listing every note that links to the open one",
];

/** A short, readable line for one tool call in the transcript. */
function describeCall(
  name: string,
  args: Record<string, unknown>,
  result: unknown,
): string | undefined {
  const value = result as Record<string, unknown>;

  switch (name) {
    case "write_plugin":
      return value.error ? String(value.error) : `mounted — ${String(value.state)}`;
    case "check_ui":
      return `${String(args.selector)} → ${String(value.matched)} match${
        value.matched === 1 ? "" : "es"
      }${value.contains === false ? `, missing ${JSON.stringify(args.expectText)}` : ""}`;
    case "run_command":
      return value.error ? `${String(args.id)}: ${String(value.error)}` : String(args.id);
    case "read_plugin":
      return String(args.id);
    case "inspect_runtime":
      return `${(value.plugins as unknown[] | undefined)?.length ?? 0} plugins, ${
        (value.commands as unknown[] | undefined)?.length ?? 0
      } commands`;
    default:
      return undefined;
  }
}

/**
 * Creator mode: describe a feature, get a plugin.
 *
 * The model writes one file into the plugin directory; everything after that is
 * machinery this app already had — the watcher pushes the change, the loader
 * disposes the old fiber and mounts the new one, and a version that fails to
 * compile rolls back to the last working one.
 */
export default function CreatorPanel({ hidden = false }: { hidden?: boolean }) {
  const ctx = useCtx();
  const plugins = useCell(ctx.plugins.statuses);

  const [availability, setAvailability] = useState<Availability>({ state: "checking" });
  const [prompt, setPrompt] = useState("");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [verdict, setVerdict] = useState<{ summary: string; verified: boolean } | null>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/creator")
      .then((response) => response.json())
      .then((body: { available: boolean; provider?: string; model?: string; reason?: string }) => {
        if (cancelled) {
          return;
        }
        setAvailability(
          body.available
            ? { state: "ready", provider: body.provider ?? "model", model: body.model ?? "" }
            : { state: "unavailable", reason: body.reason ?? "Not configured." },
        );
      })
      .catch(() => {
        if (!cancelled) {
          setAvailability({ state: "unavailable", reason: "Could not reach the server." });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => () => abort.current?.abort(), []);

  /**
   * The agentic loop.
   *
   * Each round asks the server for one model turn and runs whatever tools come
   * back against the live app. The transcript stays here rather than on the
   * server because the tools do too — the thing being tested is this browser.
   */
  const generate = async () => {
    if (!prompt.trim() || busy) {
      return;
    }
    setBusy(true);
    setError(null);
    setOutcome(null);
    setSteps([]);
    setVerdict(null);
    abort.current = new AbortController();
    const signal = abort.current.signal;

    const note = (label: string, ok: boolean, detail?: string) =>
      setSteps((current) => [...current, { label, ok, detail }]);

    try {
      // The server owns id allocation so two prompts cannot collide; asking for
      // it up front lets write_plugin target the right file from round one.
      const planResponse = await fetch("/api/creator/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, targetId: target || undefined }),
        signal,
      });
      const plan = (await planResponse.json()) as {
        id: string;
        isNew: boolean;
        previous: string | null;
        error?: string;
      };
      if (!planResponse.ok) {
        throw new Error(plan.error ?? "Could not start");
      }

      const messages: Turn[] = [
        {
          role: "user",
          content:
            `${plan.isNew ? `Create a plugin with the id "${plan.id}".` : `Edit the plugin "${plan.id}".`}\n\n` +
            `What to build:\n\n${prompt}`,
        },
      ];

      let model = "";
      let finished = false;

      for (let round = 0; round < MAX_ROUNDS && !finished; round++) {
        const response = await fetch("/api/creator/step", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messages, targetId: plan.isNew ? undefined : plan.id }),
          signal,
        });
        const turn = (await response.json()) as {
          text: string;
          toolCalls: Turn["tool_calls"];
          model: string;
          error?: string;
        };
        if (!response.ok) {
          throw new Error(turn.error ?? `Model turn failed: ${response.status}`);
        }
        model = turn.model;

        const calls = turn.toolCalls ?? [];
        messages.push({ role: "assistant", content: turn.text || null, tool_calls: calls });

        if (!calls.length) {
          // No tool call means the model answered with prose. Nudge it once;
          // repeating rounds of prose would just burn the budget.
          note("model replied without calling a tool", false, turn.text.slice(0, 160));
          messages.push({
            role: "user",
            content: "Use the tools. Call write_plugin with the file contents, then verify it.",
          });
          continue;
        }

        for (const call of calls) {
          const args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;

          if (call.function.name === "finish") {
            finished = true;
            setVerdict({
              summary: String(args.summary ?? ""),
              verified: args.verified === true,
            });
            note("finished", args.verified === true, String(args.summary ?? ""));
            break;
          }

          const outcomeOfCall = await runCreatorTool(ctx, plan.id, call.function.name, args);

          note(
            call.function.name,
            outcomeOfCall.ok,
            describeCall(call.function.name, args, outcomeOfCall.result),
          );

          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify({ ok: outcomeOfCall.ok, ...(outcomeOfCall.result as object) }),
          });
        }
      }

      if (!finished) {
        note("stopped after " + MAX_ROUNDS + " rounds", false);
      }

      const written = ctx.plugins.list().find((entry) => entry.record.id === plan.id);
      if (written) {
        setOutcome({
          id: plan.id,
          file: written.record.file,
          created: plan.isNew,
          previous: plan.previous,
          model,
          repaired: false,
        });
        setPrompt("");
      } else {
        throw new Error("The agent did not write a plugin.");
      }
    } catch (reason) {
      if ((reason as Error).name !== "AbortError") {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setBusy(false);
      abort.current = null;
    }
  };

  const generateOneShot = async () => {
    if (!prompt.trim() || busy) {
      return;
    }
    setBusy(true);
    setError(null);
    setOutcome(null);
    abort.current = new AbortController();

    try {
      const response = await fetch("/api/creator", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, targetId: target || undefined }),
        signal: abort.current.signal,
      });
      const body = (await response.json()) as Outcome & { error?: string };

      if (!response.ok) {
        throw new Error(body.error ?? `Generation failed: ${response.status}`);
      }

      setOutcome(body);
      setPrompt("");
      // The file watcher mounts it; this only guarantees the panel reflects it
      // even if that event is missed.
      await ctx.plugins.reload(body.id);
      ctx.ui.notify(
        `${body.created ? "Created" : "Updated"} ${body.id}${body.repaired ? " (repaired once)" : ""}`,
        "success",
      );
    } catch (reason) {
      if ((reason as Error).name !== "AbortError") {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setBusy(false);
      abort.current = null;
    }
  };

  const undo = async () => {
    if (!outcome) {
      return;
    }
    setSteps([]);
    setVerdict(null);
    try {
      await fetch("/api/creator/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: outcome.id, previous: outcome.previous }),
      });
      await ctx.plugins.reload(outcome.id);
      setOutcome(null);
      ctx.ui.notify(outcome.created ? `Removed ${outcome.id}` : `Reverted ${outcome.id}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  if (availability.state === "unavailable") {
    return (
      <div className="creator creator-off" hidden={hidden}>
        <h3>Creator mode is off</h3>
        <p className="muted">{availability.reason}</p>
        <p className="muted">
          It writes model-authored code into your plugin directory, and that code then runs
          in this browser with the same reach as any other plugin.
        </p>
      </div>
    );
  }

  return (
    <div className="creator" hidden={hidden}>
      <label className="creator-target">
        <span className="muted">Target</span>
        <select value={target} onChange={(event) => setTarget(event.target.value)}>
          <option value="">New plugin</option>
          {plugins.map((plugin) => (
            <option key={plugin.record.id} value={plugin.record.id}>
              Edit {plugin.record.id}
            </option>
          ))}
        </select>
      </label>

      <textarea
        className="creator-prompt"
        placeholder="Describe a feature — it becomes a plugin and loads immediately."
        value={prompt}
        disabled={busy}
        onChange={(event) => setPrompt(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void generate();
          }
        }}
      />

      <div className="creator-actions">
        <span className="muted">
          {availability.state === "ready"
            ? `${availability.provider} · ${availability.model}`
            : "checking…"}
        </span>
        <div className="panel-actions">
          <button
            className="ghost tiny"
            disabled={busy || !prompt.trim()}
            onClick={() => void generateOneShot()}
            title="Write the plugin in one pass, without verifying it"
          >
            Quick
          </button>
          <button className="primary tiny" disabled={busy || !prompt.trim()} onClick={() => void generate()}>
            {busy ? "Working…" : "Build & verify"}
          </button>
        </div>
      </div>

      {!prompt && !outcome && !error ? (
        <div className="creator-examples">
          {EXAMPLES.map((example) => (
            <button key={example} className="creator-example" onClick={() => setPrompt(example)}>
              {example}
            </button>
          ))}
        </div>
      ) : null}

      {steps.length ? (
        <ol className="creator-steps">
          {steps.map((step, index) => (
            <li key={index} data-ok={step.ok}>
              <span className="creator-step-name">{step.label}</span>
              {step.detail ? <span className="creator-step-detail">{step.detail}</span> : null}
            </li>
          ))}
          {busy ? (
            <li data-pending="true">
              <span className="creator-step-name">thinking…</span>
            </li>
          ) : null}
        </ol>
      ) : null}

      {verdict ? (
        <p className="creator-verdict" data-verified={verdict.verified}>
          {verdict.verified ? "Verified — " : "Unverified — "}
          {verdict.summary}
        </p>
      ) : null}

      {error ? <p className="creator-error">{error}</p> : null}

      {outcome ? (
        <div className="creator-outcome">
          <p>
            {outcome.created ? "Created" : "Updated"} <code>{outcome.file}</code>
            {outcome.repaired ? " — it did not compile first time and was repaired." : ""}
          </p>
          <button className="ghost tiny" onClick={() => void undo()}>
            {outcome.created ? "Delete it" : "Revert"}
          </button>
        </div>
      ) : null}

      <p className="creator-trust muted">
        Generated plugins run in this browser with the same reach as any plugin you write
        yourself. Read what it produced on the Source tab.
      </p>
    </div>
  );
}
