/**
 * The agentic half of Creator mode.
 *
 * One-shot generation can only prove a plugin *compiles*. To show it actually
 * works, the model has to write it, mount it, and then look at the running app
 * — which means tools, and a loop.
 *
 * The loop is driven by the CLIENT, not this module. The runtime being
 * inspected lives in the browser: the registries a plugin contributes to, and
 * the DOM it renders. The server can only reach the filesystem and the model,
 * so it serves one model turn at a time and the browser executes the tools
 * against its own kernel. That split is the whole design.
 */

import type { ToolSpec } from "./llm";

export const MAX_ROUNDS = 16;

export const AGENT_TOOLS: ToolSpec[] = [
  {
    name: "inspect_runtime",
    description:
      "Read the live app: mounted plugins and their state, registered commands, UI slot contributions, custom block and inline-content types, and how many notes exist. Call this first to see what is already there, and again after writing to confirm your registrations arrived.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "read_plugin",
    description:
      "Read an existing plugin's source, to edit it or to copy a pattern from it.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "The plugin id." } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "write_plugin",
    description:
      "Write the plugin file and mount it. Returns whether it compiled and mounted, with the error if not. Call it again with corrected source to iterate.",
    parameters: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "The complete .tsx file contents. No markdown fences.",
        },
      },
      required: ["source"],
      additionalProperties: false,
    },
  },
  {
    name: "check_ui",
    description:
      "Query the live DOM with a CSS selector. Returns how many elements match and the text of the first few. This is how you verify a plugin's UI actually rendered, rather than assuming it did.",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", description: "A CSS selector." },
        expectText: {
          type: "string",
          description: "Optional substring the matched text should contain.",
        },
      },
      required: ["selector"],
      additionalProperties: false,
    },
  },
  {
    name: "run_command",
    description:
      "Run a registered command by id, to exercise a command this plugin added. Returns whether it threw.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "The command id." } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "finish",
    description:
      "End the session. Call this only after write_plugin succeeded AND you have verified the feature through inspect_runtime, check_ui, or run_command.",
    parameters: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "One or two sentences: what you built and how you verified it.",
        },
        verified: {
          type: "boolean",
          description: "True only if a check actually confirmed the feature is live.",
        },
      },
      required: ["summary", "verified"],
      additionalProperties: false,
    },
  },
];

/** Appended to the shared plugin-API prompt when running agentically. */
export const AGENT_SYSTEM_SUFFIX = `
# How this session works

You have tools. Use them — do not answer with prose or with a bare code block.

The expected sequence:

1. inspect_runtime — see what already exists, and what names are taken.
2. write_plugin — write the file. It is compiled and mounted immediately.
3. If it failed, read the error and call write_plugin again with a fix.
4. VERIFY. A mounted plugin is not a working feature. Confirm what you built:
   - inspect_runtime shows your command, slot contribution, or block type.
   - check_ui confirms your UI actually rendered, with the text you expect.
   - run_command exercises a command you registered.
5. finish — summarise, and set verified only if a check really confirmed it.

Rules:

- Verify with a check whose failure would mean the feature is broken. Confirming
  a plugin is "active" proves it mounted, not that it works.
- If a check comes back empty or wrong, fix the plugin and check again.
- You have at most ${MAX_ROUNDS} rounds. Spend them on writing and verifying.
- Useful selectors: .statusbar for the status bar, .sidebar for the sidebar,
  .bn-editor for the document, .plugin-clock for an overlay widget's own class.
  Give your own elements a distinctive class so you can select them.
`;
