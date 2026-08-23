import { codeBlockOptions } from "@blocknote/code-block";
import {
  BlockNoteSchema,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
  defaultStyleSpecs,
} from "@blocknote/core";
import { createCodeBlockSpec } from "@blocknote/core/blocks";
import {
  createReactInlineMathSpec,
  createReactMathBlockSpec,
} from "@blocknote/math-block";
import { Context, Service } from "cordis";

import { Cell, Registry, type Disposer } from "../registry";
import type { BlockSpec, InlineContentSpec } from "../types";

export type BlockContribution = { type: string; spec: BlockSpec };
export type InlineContribution = { type: string; spec: InlineContentSpec };

/**
 * Rejects a malformed spec at the point of registration.
 *
 * BlockNote reaches into `spec.implementation.node` while building a schema, so
 * a wrong shape surfaces as a minified "cannot read properties of undefined"
 * from deep inside its internals — with nothing pointing at the plugin that
 * caused it. Failing here instead means the plugin fails to mount with a
 * message naming the mistake, and the app stays up.
 */
function assertSpec(kind: "block" | "inline", type: string, spec: unknown): void {
  const call = kind === "block" ? "registerBlock" : "registerInline";

  if (typeof spec === "function") {
    throw new Error(
      `ctx.blocks.${call}(${JSON.stringify(type)}) was given a function. ` +
        (kind === "block"
          ? "createReactBlockSpec() returns a factory — pass createX(), not createX."
          : "createReactInlineContentSpec() returns the spec itself — pass it without calling it."),
    );
  }

  const candidate = spec as { config?: unknown; implementation?: unknown } | null;
  if (!candidate || typeof candidate !== "object" || !candidate.config || !candidate.implementation) {
    throw new Error(
      `ctx.blocks.${call}(${JSON.stringify(type)}) expects a spec with \`config\` and ` +
        `\`implementation\`, from ${
          kind === "block" ? "createReactBlockSpec(…)()" : "createReactInlineContentSpec(…)"
        }.`,
    );
  }
}

/** Shared, so clearing the reject list twice is not two distinct values. */
const NONE: readonly string[] = [];

/**
 * What the core adds to BlockNote's own defaults — types they lack, and
 * configuration the pre-built specs ship without.
 *
 * Math is here rather than in a plugin because of the guard in `Editor.tsx`: a
 * document using a type the schema cannot render is refused, so a block type
 * that comes and goes with a plugin is a block type that can strand documents.
 * An equation has to be as safe to store as a paragraph, which means the specs
 * have to be present whatever is loaded.
 *
 * The code block replaces its own default because that spec is the only way to
 * configure it: `defaultBlockSpecs.codeBlock` is `createCodeBlockSpec()` called
 * with nothing, and a code block with no `supportedLanguages` draws no language
 * picker and leaves every block on `"text"` — so the syntax highlighter the
 * editor already installs has nothing to colour. `codeBlockOptions` is the
 * language set `@blocknote/code-block` bundles grammars for, which is what
 * makes the two agree.
 *
 * Built once, for the same reason `defaultBlockSpecs` is a module-level object:
 * a spec is immutable configuration, and rebuilding it on every schema would
 * allocate on every plugin toggle for nothing.
 */
const coreBlockSpecs: Record<string, BlockSpec> = {
  codeBlock: createCodeBlockSpec(codeBlockOptions),
  mathBlock: createReactMathBlockSpec(),
};
const coreInlineContentSpecs: Record<string, InlineContentSpec> = {
  math: createReactInlineMathSpec(),
};

/**
 * The schema seam.
 *
 * BlockNote fixes its schema when an editor is created, so a plugin cannot
 * splice a block into a running editor. What it can do is contribute a spec
 * here and let the shell rebuild: every change invalidates the registries, the
 * editor component re-creates itself against a fresh schema, and the open
 * document is carried across. Unloading the plugin rebuilds again without it.
 */
/**
 * Assembles a schema from the defaults plus the given contributions.
 *
 * Contributions spread last, so a plugin registering `mathBlock` overrides the
 * core one — the same "last registration wins" rule that lets a plugin replace
 * any built-in block.
 */
function build(
  blockSpecs: Record<string, BlockSpec>,
  inlineContentSpecs: Record<string, InlineContentSpec>,
) {
  return BlockNoteSchema.create({
    blockSpecs: { ...defaultBlockSpecs, ...coreBlockSpecs, ...blockSpecs },
    inlineContentSpecs: {
      ...defaultInlineContentSpecs,
      ...coreInlineContentSpecs,
      ...inlineContentSpecs,
    },
    styleSpecs: { ...defaultStyleSpecs },
  });
}

export class BlocksService extends Service {
  readonly blocks = new Registry<BlockContribution>();
  readonly inline = new Registry<InlineContribution>();
  /** Types the last schema build had to discard, for the UI to report. */
  readonly rejected = new Cell<readonly string[]>([]);

  constructor(ctx: Context) {
    super(ctx, "blocks");
  }

  /**
   * Contributes a custom block type.
   *
   * @param type — the block's `type` string, as it appears in stored documents.
   *   Registering a type twice is allowed; the last registration wins, which is
   *   how a plugin overrides a built-in block.
   * @param spec — a `createReactBlockSpec(…)` result, already invoked: that
   *   helper returns a factory, so pass `createAlert()` rather than `createAlert`.
   */
  registerBlock(type: string, spec: BlockSpec): Disposer {
    assertSpec("block", type, spec);
    return this.ctx.effect(
      () => this.blocks.add({ type, spec }),
      `ctx.blocks.registerBlock(${type})`,
    );
  }

  /**
   * Contributes custom inline content — a mention, a date chip, an inline
   * formula.
   *
   * @param spec — a `createReactInlineContentSpec(…)` result. Unlike the block
   *   helper, this one returns the spec itself rather than a factory, so pass
   *   it straight through without calling it.
   */
  registerInline(type: string, spec: InlineContentSpec): Disposer {
    assertSpec("inline", type, spec);
    return this.ctx.effect(
      () => this.inline.add({ type, spec }),
      `ctx.blocks.registerInline(${type})`,
    );
  }

  /**
   * Collapses contributions into spec maps. Later registrations overwrite
   * earlier ones for the same type.
   */
  specs(): {
    blockSpecs: Record<string, BlockSpec>;
    inlineContentSpecs: Record<string, InlineContentSpec>;
  } {
    const blockSpecs: Record<string, BlockSpec> = {};
    for (const { type, spec } of this.blocks.list()) {
      blockSpecs[type] = spec;
    }

    const inlineContentSpecs: Record<string, InlineContentSpec> = {};
    for (const { type, spec } of this.inline.list()) {
      inlineContentSpecs[type] = spec;
    }

    return { blockSpecs, inlineContentSpecs };
  }

  /**
   * The extensions a schema's inline content specs bring with them.
   *
   * BlockNote registers what a *block* spec carries — its editor walks
   * `schema.blockSpecs` and adds each spec's `extensions`. In 0.54.0 there is no
   * matching pass over `inlineContentSpecs`, so an inline spec's extensions are
   * held on the spec and never reach the editor. Forwarding them here is what
   * makes `$…$` expand into inline math; without it only the block-level `$$`
   * rule fires, and a plugin whose inline content needs an input rule or a
   * ProseMirror plugin would fail the same way with nothing to point at.
   *
   * Reading them off the built schema rather than off the registry is
   * deliberate: that is the set the editor will actually use, so anything
   * `schema()` had to drop is already gone. Registration dedupes by key, so if
   * BlockNote grows the missing pass this becomes a no-op rather than a double
   * registration.
   *
   * Loosely typed for the same reason `BlockSpec` is: a spec carries
   * `Extension | ExtensionFactoryInstance`, while the editor option accepts
   * only the latter, so a precise signature would push a cast onto the caller
   * to describe a distinction neither side actually enforces.
   */
  inlineExtensions(schema: {
    inlineContentSpecs: Record<string, InlineContentSpec>;
  }): any[] {
    return Object.values(schema.inlineContentSpecs).flatMap(
      (spec) => spec?.extensions ?? [],
    );
  }

  /**
   * Builds a schema from the default specs plus everything plugins contribute.
   *
   * Deliberately *not* `BlockNoteSchema.create().extend(…)`. `extend()` is a
   * builder that does `Object.assign(this.opts.blockSpecs, …)` and returns
   * `this` — and a no-argument `create()` sets `opts.blockSpecs` to the
   * module-level `defaultBlockSpecs` object itself. Extending therefore mutates
   * that shared singleton for the lifetime of the page: a block registered once
   * would reappear in every later schema and could never be unregistered,
   * which would quietly break the reversibility the whole plugin model rests on.
   *
   * Passing fresh object literals to `create()` keeps every mutation confined
   * to the schema we are building.
   */
  schema() {
    const { blockSpecs, inlineContentSpecs } = this.specs();

    try {
      const schema = build(blockSpecs, inlineContentSpecs);
      // Nothing was dropped this time, so the last build's list is stale — the
      // editor draws a banner from it, which would otherwise keep naming a type
      // after the plugin contributing it was fixed or unloaded. Deferred for
      // the same reason as the failure path below, and skipped when there is
      // nothing to clear: a fresh empty array would be a new identity on every
      // build, waking every subscriber on a render that changed nothing.
      if (this.rejected.get().length) {
        queueMicrotask(() => this.rejected.set(NONE));
      }
      return schema;
    } catch (error) {
      // A contributed spec can still be malformed in a way registration cannot
      // detect. Rather than let one plugin blank the editor — and with it the
      // app — find which contributions are unusable, drop them, and carry on.
      const rejected: string[] = [];
      const safeBlocks = { ...blockSpecs };
      const safeInline = { ...inlineContentSpecs };

      for (const type of Object.keys(blockSpecs)) {
        try {
          build({ [type]: blockSpecs[type] }, {});
        } catch {
          rejected.push(type);
          delete safeBlocks[type];
        }
      }
      for (const type of Object.keys(inlineContentSpecs)) {
        try {
          build({}, { [type]: inlineContentSpecs[type] });
        } catch {
          rejected.push(type);
          delete safeInline[type];
        }
      }

      this.ctx.logger("blocks").error(
        `dropped unusable schema contributions: ${rejected.join(", ") || "none identified"}`,
        error,
      );
      // schema() is called from a render, and notifying subscribers there would
      // update one component while another is rendering. Defer past the commit.
      queueMicrotask(() => this.rejected.set(rejected));

      // If nothing was pinned down, fall back to the defaults rather than
      // rethrowing: an editor with no custom types beats no editor at all.
      return rejected.length ? build(safeBlocks, safeInline) : build({}, {});
    }
  }
}
