/**
 * Dates as first-class inline content.
 *
 * ⌘; inserts today's date at the caret as a custom inline node, not as text.
 * The document stores an ISO date in the node's props, so the value stays
 * machine-readable and the *display* format is a separate, changeable prop —
 * click a date to cycle long → medium → short → ISO → relative.
 *
 * Demonstrates two seams:
 *
 * - `ctx.blocks.registerInline()` — a custom inline content type contributed at
 *   runtime. Note that `createReactInlineContentSpec` returns the spec directly,
 *   unlike `createReactBlockSpec`, which returns a factory you must call.
 * - Plugin **config** — format, locale, and the keybinding all come from this
 *   plugin's entry in `plugins/harness.json`:
 *
 *     { "entries": { "insert-date": { "config": { "format": "iso" } } } }
 */

import { createReactInlineContentSpec } from "@blocknote/react";

import type { Context, Editor } from "@/kernel";

export const name = "insert-date";
export const inject = ["commands", "editor", "ui", "slashMenu", "blocks"];

const FORMATS = ["long", "medium", "short", "iso", "relative"] as const;
type Format = (typeof FORMATS)[number];

type Config = {
  /** Initial display format. Defaults to "long". */
  format?: Format;
  /** BCP 47 tag, e.g. "fr-FR". Defaults to the browser's locale. */
  locale?: string;
  /** Defaults to "mod+;" — mod is Cmd on macOS, Ctrl elsewhere. */
  keybinding?: string;
  /** Set false to insert plain text instead of an inline node. */
  inline?: boolean;
};

/**
 * Declaring the config here is what makes it editable in the plugin panel
 * instead of only by hand in `harness.json`. Keys match `Config`.
 */
export const settings = {
  format: {
    type: "select",
    label: "Date format",
    description: "How an inserted date is displayed. The stored value stays ISO either way.",
    default: "long",
    options: [
      { value: "long", label: "Long — Saturday, August 22, 2026" },
      { value: "medium", label: "Medium — Aug 22, 2026" },
      { value: "short", label: "Short — 8/22/26" },
      { value: "iso", label: "ISO — 2026-08-22" },
      { value: "relative", label: "Relative — today" },
    ],
  },
  locale: {
    type: "string",
    label: "Locale",
    description: "A BCP 47 tag such as fr-FR. Empty follows the browser.",
    placeholder: "browser default",
  },
  keybinding: {
    type: "string",
    label: "Shortcut",
    description: "mod is Cmd on macOS, Ctrl elsewhere.",
    default: "mod+;",
  },
  inline: {
    type: "boolean",
    label: "Insert as a date chip",
    description: "Off inserts plain text instead of a custom inline node.",
    default: true,
  },
} as const;

const STYLES: Record<Exclude<Format, "iso" | "relative">, Intl.DateTimeFormatOptions> = {
  long: { dateStyle: "full" }, //     Saturday, August 22, 2026
  medium: { dateStyle: "medium" }, // Aug 22, 2026
  short: { dateStyle: "short" }, //   8/22/26
};

/** Midnight local time, so day arithmetic is not skewed by the clock. */
function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * Parses YYYY-MM-DD as a *local* date.
 *
 * `new Date("2026-08-22")` is specified to parse as UTC midnight, which lands
 * on the previous day for anyone west of Greenwich.
 */
function parseISO(iso: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) {
    return null;
  }
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

function toISO(date: Date): string {
  // Not `toISOString()`: that converts to UTC first, so it reports the wrong
  // day late in the evening at a positive offset. "en-CA" is YYYY-MM-DD local.
  return new Intl.DateTimeFormat("en-CA").format(date);
}

function render(date: Date, format: Format, locale?: string): string {
  if (format === "iso") {
    return toISO(date);
  }
  if (format === "relative") {
    const days = Math.round((startOfDay(date) - startOfDay(new Date())) / 86_400_000);
    // `numeric: "auto"` is what turns 0 / 1 / -1 into today / tomorrow / yesterday.
    return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(days, "day");
  }
  return new Intl.DateTimeFormat(locale, STYLES[format] ?? STYLES.long).format(date);
}

function createDateSpec(locale: string | undefined) {
  return createReactInlineContentSpec(
    {
      type: "date",
      propSchema: {
        /** ISO 8601 date — the stored source of truth. */
        date: { default: "" },
        /** How it is displayed. Cycles on click; never affects `date`. */
        format: { default: "long" as string, values: [...FORMATS] },
        /**
         * The rendered text, mirrored into the document.
         *
         * It had a reader: the body was flattened to a `plaintext` column for
         * SQL search, and an inline node with `content: "none"` has nothing to
         * flatten otherwise. Search is an index over titles now and that column
         * is gone, so this is written and read by nobody — kept because it
         * costs a string per chip and existing documents already carry it.
         */
        label: { default: "" },
      },
      content: "none",
    },
    {
      render: ({ inlineContent, updateInlineContent }) => {
        const props = inlineContent.props as {
          date: string;
          format: Format;
          label: string;
        };
        const parsed = parseISO(props.date);

        if (!parsed) {
          return (
            <span className="bn-date" data-invalid="true">
              {props.date || "invalid date"}
            </span>
          );
        }

        const cycle = () => {
          const next = FORMATS[(FORMATS.indexOf(props.format) + 1) % FORMATS.length];
          updateInlineContent({
            type: "date",
            props: {
              date: props.date,
              format: next,
              label: render(parsed, next, locale),
            },
          } as never);
        };

        return (
          <span
            className="bn-date"
            data-today={startOfDay(parsed) === startOfDay(new Date())}
            // Without this the caret can land inside the atom and the click is
            // swallowed by the surrounding contenteditable.
            contentEditable={false}
            title={`${render(parsed, "long", locale)} — click to change format`}
            onClick={cycle}
          >
            {render(parsed, props.format, locale)}
          </span>
        );
      },
    },
  );
}

const CSS = `
.bn-date {
  padding: 1px 6px;
  border: none;
  outline: none;
  border-radius: 5px;
  background: var(--accent-soft, #eaf0ff);
  color: var(--accent, #3b6cf6);
  cursor: pointer;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.bn-date:hover { filter: brightness(0.96); }
.bn-date[data-invalid="true"] {
  background: var(--danger-soft, #fdeced);
  color: var(--danger, #d33a3a);
  cursor: default;
}
`;

/**
 * Refuses when the editor is not focused rather than guessing: the shortcut is
 * global, so it also fires while you are typing in the search box, and silently
 * dropping a date into a note you cannot see is worse than doing nothing.
 */
function withEditor(ctx: Context, use: (editor: Editor) => void): void {
  const editor = ctx.editor.get();
  if (!editor) {
    ctx.ui.notify("Open a note first.", "error");
    return;
  }
  if (!editor.isFocused()) {
    ctx.ui.notify("Click into the editor first.");
    return;
  }
  use(editor);
}

export function apply(ctx: Context, config: Config = {}) {
  const format = config.format ?? "long";
  const locale = config.locale;
  const useInline = config.inline !== false;

  ctx.blocks.registerInline("date", createDateSpec(locale));

  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = name;
    style.textContent = CSS;
    document.head.append(style);
    return () => style.remove();
  }, "inline date styles");

  const insert = (editor: Editor, date: Date) => {
    if (!useInline) {
      editor.insertInlineContent([
        { type: "text", text: render(date, format, locale), styles: {} },
      ]);
      return;
    }

    editor.insertInlineContent([
      {
        type: "date",
        props: { date: toISO(date), format, label: render(date, format, locale) },
      },
      // A trailing space gives the caret somewhere to land after the atom.
      " ",
    ] as never);
  };

  ctx.commands.register({
    id: "insert-date.today",
    title: `Insert today's date (${format})`,
    keybinding: config.keybinding ?? "mod+;",
    run: () => withEditor(ctx, (editor) => insert(editor, new Date())),
  });

  ctx.commands.register({
    id: "insert-date.tomorrow",
    title: "Insert tomorrow's date",
    run: () =>
      withEditor(ctx, (editor) => {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        insert(editor, tomorrow);
      }),
  });

  ctx.slashMenu.register({
    title: "Today's date",
    group: "Basic blocks",
    subtext: render(new Date(), format, locale),
    aliases: ["date", "today", "now"],
    // The slash menu has already removed the "/date" query and left the caret
    // in place, so this inserts exactly where it was typed.
    onItemClick: (editor) => insert(editor, new Date()),
  });
}
