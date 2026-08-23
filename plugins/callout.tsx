/**
 * A custom "callout" block, with a slash-menu entry to insert it.
 *
 * Demonstrates: contributing to the editor schema at runtime, a slash-menu
 * item, and a reversible DOM effect. Toggle this plugin off and watch the
 * stylesheet, the menu entry, and the block type all disappear together.
 */

import { defaultProps } from "@blocknote/core";
import { insertOrUpdateBlockForSlashMenu } from "@blocknote/core/extensions";
import { createReactBlockSpec } from "@blocknote/react";

import type { Context } from "@/kernel";

export const name = "callout";
export const inject = ["blocks", "slashMenu"];

const TONES = {
  note: { icon: "ℹ", color: "#3b6cf6" },
  warn: { icon: "▲", color: "#b8860b" },
  danger: { icon: "✕", color: "#d33a3a" },
} as const;

const callout = createReactBlockSpec(
  {
    type: "callout",
    propSchema: {
      textAlignment: defaultProps.textAlignment,
      textColor: defaultProps.textColor,
      tone: { default: "note", values: ["note", "warn", "danger"] },
    },
    content: "inline",
  },
  {
    render: ({ block, editor, contentRef }) => {
      const tone = (block.props as { tone: keyof typeof TONES }).tone;

      return (
        <div className="bn-callout" data-tone={tone}>
          <button
            className="bn-callout-icon"
            contentEditable={false}
            title="Cycle tone"
            onClick={() => {
              const order = Object.keys(TONES) as (keyof typeof TONES)[];
              const next = order[(order.indexOf(tone) + 1) % order.length];
              editor.updateBlock(block, { props: { tone: next } } as never);
            }}
          >
            {TONES[tone].icon}
          </button>
          <div className="bn-callout-body" ref={contentRef} />
        </div>
      );
    },
  },
);

const STYLES = `
.bn-callout {
  display: flex;
  gap: 10px;
  padding: 10px 12px;
  margin: 4px 0;
  border-left: 3px solid var(--callout-color, #3b6cf6);
  border-radius: 6px;
  background: color-mix(in srgb, var(--callout-color, #3b6cf6) 8%, transparent);
}
.bn-callout[data-tone="note"]   { --callout-color: #3b6cf6; }
.bn-callout[data-tone="warn"]   { --callout-color: #b8860b; }
.bn-callout[data-tone="danger"] { --callout-color: #d33a3a; }
.bn-callout-icon {
  flex: none;
  width: 20px; height: 20px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--callout-color);
  font-size: 13px;
  line-height: 1;
}
.bn-callout-body { flex: 1; min-width: 0; }
`;

export function apply(ctx: Context) {
  ctx.blocks.registerBlock("callout", callout());

  ctx.slashMenu.register({
    title: "Callout",
    group: "Basic blocks",
    subtext: "Highlight a note, warning, or danger",
    aliases: ["callout", "admonition", "note"],
    // Replaces the current block when it is empty (the usual case right after
    // typing "/callout"), otherwise inserts below — and moves the caret into
    // the new block either way, which hand-rolled insertBlocks does not do.
    onItemClick: (editor) => {
      insertOrUpdateBlockForSlashMenu(editor, { type: "callout" } as never);
    },
  });

  // A reversible effect: the stylesheet is removed when this plugin unloads.
  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = name;
    style.textContent = STYLES;
    document.head.append(style);
    return () => style.remove();
  }, "callout styles");
}
