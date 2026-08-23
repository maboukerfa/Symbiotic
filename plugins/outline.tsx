/**
 * A heading outline in the sidebar.
 *
 * Demonstrates: a sidebar slot that tracks the open document and scrolls the
 * editor. Nothing in the core knows this panel exists.
 */

import { useEffect, useState } from "react";

import { useCell, useCtx } from "@/kernel";
import type { Context, Editor } from "@/kernel";

export const name = "outline";
export const inject = ["ui", "editor"];

type Heading = { id: string; text: string; level: number };

function headings(editor: Editor): Heading[] {
  return (editor.document as any[])
    .filter((block) => block.type === "heading")
    .map((block) => ({
      id: block.id as string,
      level: (block.props?.level as number) ?? 1,
      text: (block.content ?? [])
        .map((node: any) => node.text ?? "")
        .join("")
        .trim(),
    }))
    .filter((heading) => heading.text.length > 0);
}

function Outline() {
  const ctx = useCtx();
  const editor = useCell(ctx.editor.current);
  const [items, setItems] = useState<Heading[]>([]);

  useEffect(() => {
    if (!editor) {
      setItems([]);
      return;
    }

    const refresh = () => setItems(headings(editor));
    refresh();
    const dispose = ctx.on("editor/changed", refresh);
    return () => {
      dispose();
    };
  }, [ctx, editor]);

  if (!items.length) {
    return null;
  }

  return (
    <div className="plugin-outline">
      <h3>Outline</h3>
      {items.map((heading) => (
        <button
          key={heading.id}
          style={{ paddingLeft: `${(heading.level - 1) * 12 + 8}px` }}
          onClick={() => {
            // BlockNote tags each rendered block with its id.
            document
              .querySelector(`[data-id="${heading.id}"]`)
              ?.scrollIntoView({ behavior: "smooth", block: "center" });
          }}
        >
          {heading.text}
        </button>
      ))}
    </div>
  );
}

const STYLES = `
.plugin-outline { display: flex; flex-direction: column; gap: 1px; }
.plugin-outline h3 {
  margin: 8px 4px 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--text-muted);
}
.plugin-outline button {
  padding: 4px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.plugin-outline button:hover { background: var(--bg-raised); color: var(--text); }
`;

export function apply(ctx: Context) {
  ctx.ui.slot("sidebar.top", Outline, { order: -10 });

  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = name;
    style.textContent = STYLES;
    document.head.append(style);
    return () => style.remove();
  }, "outline styles");
}
