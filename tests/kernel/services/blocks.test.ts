import { createBlockSpec } from "@blocknote/core";
import { Context } from "cordis";
import { beforeEach, describe, expect, it } from "vitest";

import { BlocksService } from "@/kernel/services/blocks";
import type { BlockSpec, InlineContentSpec } from "@/kernel/types";

/**
 * The schema seam, and the two guards around it.
 *
 * `assertSpec` catches a wrong shape at registration, where the message can name
 * the mistake. What it cannot catch is a spec that is well-formed enough to
 * register and still unusable — BlockNote only finds that out while assembling
 * the schema, and an exception there would blank the editor and with it the app.
 * `schema()` is what turns that into one dropped block type.
 *
 * All of this runs headlessly: `BlockNoteSchema.create` needs no DOM.
 */

/**
 * A spec BlockNote accepts, as `createReactBlockSpec(…)()` would produce.
 *
 * `render` is never called: these tests assemble schemas, they do not mount an
 * editor, so there is no DOM for it to return a node into.
 */
function goodSpec(type: string): BlockSpec {
  return blockSpecFactory(type)();
}

/**
 * `createBlockSpec`, loosely typed on purpose.
 *
 * Its real signature insists `render` returns a DOM node, and there is no DOM
 * here to return one from — these tests assemble schemas rather than mount an
 * editor, so `render` is never called.
 */
const create = createBlockSpec as unknown as (
  config: unknown,
  implementation: unknown,
) => () => BlockSpec;

/** The factory, uninvoked — what a plugin passes by mistake. */
const blockSpecFactory = (type: string) =>
  create({ type, content: "inline", propSchema: {} }, { render: () => ({}) });

/**
 * A spec registration cannot reject: it has both `config` and `implementation`,
 * so `assertSpec` passes it, and it fails only once BlockNote tries to build a
 * node out of it.
 */
function unusableSpec(type: string): BlockSpec {
  return {
    config: { type, content: "none", propSchema: {} },
    implementation: { node: {} },
  } as unknown as BlockSpec;
}

let ctx: Context;
let blocks: BlocksService;

beforeEach(async () => {
  ctx = new Context();
  await ctx.plugin(BlocksService);
  blocks = ctx.blocks as BlocksService;
});

/** `rejected` is published in a microtask, to stay clear of a React render. */
const settled = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe("registerBlock validation", () => {
  it("names the mistake when handed a factory instead of a spec", () => {
    // `createReactBlockSpec()` returns a factory. Passing it uninvoked would
    // otherwise surface as a minified error from inside BlockNote, with
    // nothing pointing at the plugin that caused it.
    const factory = blockSpecFactory("demo");

    expect(() => blocks.registerBlock("demo", factory as unknown as BlockSpec)).toThrow(
      /pass createX\(\), not createX/,
    );
  });

  it("rejects a spec missing config or implementation", () => {
    for (const spec of [{}, { config: {} }, { implementation: {} }, null]) {
      expect(() => blocks.registerBlock("demo", spec as unknown as BlockSpec)).toThrow(
        /expects a spec with `config` and `implementation`/,
      );
    }
  });

  it("names the block type in the message", () => {
    expect(() => blocks.registerBlock("callout", {} as BlockSpec)).toThrow(/"callout"/);
  });

  it("accepts a well-formed spec", () => {
    expect(() => blocks.registerBlock("demo", goodSpec("demo"))).not.toThrow();
    expect(blocks.blocks.list().map((entry) => entry.type)).toEqual(["demo"]);
  });
});

describe("registerInline validation", () => {
  it("tells the inline helper apart from the block one", () => {
    // Unlike the block helper, this one returns the spec itself.
    expect(() => blocks.registerInline("mention", (() => {}) as never)).toThrow(
      /returns the spec itself — pass it without calling it/,
    );
  });

  it("rejects a spec missing config or implementation", () => {
    expect(() => blocks.registerInline("mention", {} as never)).toThrow(
      /expects a spec with `config` and `implementation`/,
    );
  });
});

describe("reversibility", () => {
  it("removes a contribution through its disposer", () => {
    const dispose = blocks.registerBlock("demo", goodSpec("demo"));
    dispose();

    expect(blocks.blocks.list()).toEqual([]);
  });

  it("removes a contribution when the plugin that made it unloads", async () => {
    const fiber = await ctx.plugin({
      inject: ["blocks"],
      apply(child: Context) {
        child.blocks.registerBlock("demo", goodSpec("demo"));
      },
    });

    expect(blocks.blocks.list()).toHaveLength(1);
    await fiber.dispose();
    expect(blocks.blocks.list()).toEqual([]);
  });
});

describe("specs", () => {
  it("collapses contributions into maps keyed by type", () => {
    blocks.registerBlock("demo", goodSpec("demo"));

    expect(Object.keys(blocks.specs().blockSpecs)).toEqual(["demo"]);
  });

  it("lets the last registration win, which is how a built-in is overridden", () => {
    const first = goodSpec("demo");
    const second = goodSpec("demo");
    blocks.registerBlock("demo", first);
    blocks.registerBlock("demo", second);

    expect(blocks.specs().blockSpecs.demo).toBe(second);
  });
});

describe("schema", () => {
  it("returns the defaults when nothing is contributed", () => {
    const schema = blocks.schema();

    expect(Object.keys(schema.blockSpecs)).toContain("paragraph");
    expect(blocks.rejected.get()).toEqual([]);
  });

  it("carries the math specs with nothing contributed", () => {
    // Math is core precisely so it cannot go missing: the editor refuses to
    // mount a document whose types the schema lacks, so an equation behind a
    // plugin would be an equation that can strand the note holding it.
    const schema = blocks.schema();

    expect(Object.keys(schema.blockSpecs)).toContain("mathBlock");
    expect(Object.keys(schema.inlineContentSpecs)).toContain("math");
    // In the build, not in the registry — `specs()` reports what plugins
    // contributed, and demoting math into it is exactly the regression this
    // guards against.
    expect(Object.keys(blocks.specs().blockSpecs)).toEqual([]);
    expect(Object.keys(blocks.specs().inlineContentSpecs)).toEqual([]);
  });

  it("replaces the code block with a configured one", () => {
    // `defaultBlockSpecs.codeBlock` is the factory called with nothing, which
    // leaves it without `supportedLanguages` — no language picker, every block
    // stuck on "text", and so nothing for the syntax highlighter to colour.
    // The language default is the observable half of that configuration; the
    // language set itself is closed over by the spec's implementation.
    const language = blocks.schema().blockSpecs.codeBlock.config.propSchema.language;

    expect(language.default).toBe("javascript");
    expect(language.default).not.toBe("text");
  });

  it("includes a contributed block type", () => {
    blocks.registerBlock("demo", goodSpec("demo"));

    expect(Object.keys(blocks.schema().blockSpecs)).toContain("demo");
  });

  it("does not mutate the shared default specs between builds", () => {
    // `extend()` would `Object.assign` into the module-level defaults, so a
    // block registered once would reappear in every later schema and could
    // never be unregistered — which would quietly break reversibility.
    const dispose = blocks.registerBlock("demo", goodSpec("demo"));
    blocks.schema();
    dispose();

    expect(Object.keys(blocks.schema().blockSpecs)).not.toContain("demo");
  });

  it("drops one unusable contribution and keeps the rest", async () => {
    blocks.registerBlock("good", goodSpec("good"));
    blocks.registerBlock("bad", unusableSpec("bad"));

    const schema = blocks.schema();

    expect(Object.keys(schema.blockSpecs)).toContain("good");
    expect(Object.keys(schema.blockSpecs)).not.toContain("bad");
    // The defaults survive too — the editor is still a working editor.
    expect(Object.keys(schema.blockSpecs)).toContain("paragraph");

    await settled();
    expect(blocks.rejected.get()).toEqual(["bad"]);
  });

  it("reports every unusable contribution, not just the first", async () => {
    blocks.registerBlock("bad1", unusableSpec("bad1"));
    blocks.registerBlock("bad2", unusableSpec("bad2"));
    blocks.registerBlock("good", goodSpec("good"));

    blocks.schema();
    await settled();

    expect([...blocks.rejected.get()].sort()).toEqual(["bad1", "bad2"]);
  });

  it("publishes the rejects past the render that produced them", () => {
    // schema() is called from a render; notifying subscribers there would
    // update one component while another is rendering.
    blocks.registerBlock("bad", unusableSpec("bad"));
    blocks.schema();

    expect(blocks.rejected.get()).toEqual([]);
  });

  it("recovers once the broken contribution goes away", async () => {
    const dispose = blocks.registerBlock("bad", unusableSpec("bad"));
    blocks.registerBlock("good", goodSpec("good"));
    blocks.schema();
    await settled();
    expect(blocks.rejected.get()).toEqual(["bad"]);

    dispose();
    const schema = blocks.schema();
    await settled();

    expect(blocks.rejected.get()).toEqual([]);
    expect(Object.keys(schema.blockSpecs)).toContain("good");
  });

  it("does not wake subscribers on a clean build", async () => {
    // schema() runs on every render. Publishing a fresh empty array each time
    // would be a new identity every build, and the editor subscribes to it.
    const seen: number[] = [];
    blocks.rejected.subscribe(() => seen.push(blocks.rejected.get().length));

    blocks.registerBlock("good", goodSpec("good"));
    blocks.schema();
    blocks.schema();
    await settled();

    expect(seen).toEqual([]);
  });

  it("never throws, whatever was contributed", () => {
    blocks.registerBlock("bad", unusableSpec("bad"));

    expect(() => blocks.schema()).not.toThrow();
  });
});

/**
 * BlockNote walks `schema.blockSpecs` and registers the extensions each spec
 * carries. In 0.54.0 there is no matching pass over `inlineContentSpecs`, so an
 * inline spec's extensions sit on the spec and never reach the editor — which
 * is the difference between `$$` opening a math block and `$…$` doing nothing.
 * Forwarding them is the kernel's job, and it is not visible from the outside:
 * nothing throws, the feature is just quietly absent.
 */
describe("inlineExtensions", () => {
  it("collects what the inline content specs carry", () => {
    const rules = { key: "demo-inline-rules" };

    expect(
      blocks.inlineExtensions({
        inlineContentSpecs: {
          demo: { extensions: [rules] } as unknown as InlineContentSpec,
          plain: {} as unknown as InlineContentSpec,
        },
      }),
    ).toEqual([rules]);
  });

  it("carries the inline math input rules the core schema ships", () => {
    // The regression this guards is silent: drop the forwarding, or the spec
    // stops bringing its rules, and typing `$…$` simply leaves the text alone.
    expect(blocks.inlineExtensions(blocks.schema())).not.toHaveLength(0);
  });
});
