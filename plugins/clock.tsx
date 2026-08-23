/**
 * A floating clock you can drag anywhere.
 *
 * Demonstrates the `overlay` slot: unlike the other slots, nothing positions
 * an overlay component for you, so it owns its own placement. It starts in the
 * top-right corner and remembers wherever you drop it.
 *
 * Config, from this plugin's entry in `plugins/harness.json`:
 *
 *   { "entries": { "clock": { "config": { "hour12": true, "seconds": true } } } }
 */

import { useEffect, useRef, useState } from "react";

import type { Context } from "@/kernel";

export const name = "clock";
export const inject = ["ui"];

const STORAGE_KEY = "harness:clock-position";
const EDGE_INSET = 24;

type Config = {
  /** 1:30 PM rather than 13:30. Defaults to false — the ask was HH:MM. */
  hour12?: boolean;
  /** Show seconds too. Defaults to false. */
  seconds?: boolean;
};

/**
 * Declaring the config here is what makes it editable in the plugin panel
 * instead of only by hand in `harness.json`. Keys match `Config`.
 */
export const settings = {
  hour12: {
    type: "boolean",
    label: "12-hour clock",
    description: "Show 1:30 PM rather than 13:30.",
    default: false,
  },
  seconds: {
    type: "boolean",
    label: "Show seconds",
    default: false,
  },
} as const;

type Position = { x: number; y: number };

function loadPosition(): Position | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as Position).x === "number" &&
      typeof (parsed as Position).y === "number"
    ) {
      return parsed as Position;
    }
  } catch {
    // Blocked or corrupt storage just means starting from the default corner.
  }
  return null;
}

function savePosition(position: Position): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(position));
  } catch {
    // Not persisting is survivable; the drag still works for this session.
  }
}

/** Keeps the widget inside the viewport, including after a window resize. */
function clamp(position: Position, element: HTMLElement | null): Position {
  const width = element?.offsetWidth ?? 0;
  const height = element?.offsetHeight ?? 0;
  return {
    x: Math.min(Math.max(position.x, 0), Math.max(window.innerWidth - width, 0)),
    y: Math.min(Math.max(position.y, 0), Math.max(window.innerHeight - height, 0)),
  };
}

function Clock({ hour12, seconds }: Required<Config>) {
  const [now, setNow] = useState(() => new Date());
  // null means "never dragged", which renders from the default corner instead
  // of an absolute x/y — so the widget stays corner-anchored across resizes
  // until the user actually moves it.
  const [position, setPosition] = useState<Position | null>(loadPosition);
  const [dragging, setDragging] = useState(false);

  const ref = useRef<HTMLDivElement>(null);
  const grab = useRef<Position>({ x: 0, y: 0 });

  // A plain one-second interval rather than a timer aligned to the minute:
  // it costs nothing, and it recovers on its own after the machine sleeps or
  // the system clock jumps. Re-renders are free when the label is unchanged.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    function onResize() {
      setPosition((current) => (current ? clamp(current, ref.current) : null));
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const label = new Intl.DateTimeFormat(undefined, {
    // Zero-padded for 24-hour, since HH:MM is the point; but "01:47 PM" reads
    // wrong, so a 12-hour clock drops the padding.
    hour: hour12 ? "numeric" : "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
    hour12,
  }).format(now);

  return (
    <div
      ref={ref}
      className="plugin-clock"
      data-dragging={dragging}
      title={new Intl.DateTimeFormat(undefined, {
        dateStyle: "full",
        timeStyle: "medium",
      }).format(now)}
      style={
        position
          ? { left: `${position.x}px`, top: `${position.y}px` }
          : { right: `${EDGE_INSET}px`, top: `${EDGE_INSET}px` }
      }
      onPointerDown={(event) => {
        const element = ref.current;
        if (!element || event.button !== 0) {
          return;
        }
        const box = element.getBoundingClientRect();
        grab.current = { x: event.clientX - box.left, y: event.clientY - box.top };
        // Pointer capture keeps the drag alive when the cursor outruns the
        // element, which it does on almost every quick drag.
        element.setPointerCapture(event.pointerId);
        setDragging(true);
      }}
      onPointerMove={(event) => {
        if (!dragging) {
          return;
        }
        setPosition(
          clamp(
            { x: event.clientX - grab.current.x, y: event.clientY - grab.current.y },
            ref.current,
          ),
        );
      }}
      onPointerUp={(event) => {
        if (!dragging) {
          return;
        }
        ref.current?.releasePointerCapture(event.pointerId);
        setDragging(false);
        setPosition((current) => {
          if (current) {
            savePosition(current);
          }
          return current;
        });
      }}
    >
      {label}
    </div>
  );
}

const STYLES = `
.plugin-clock {
  position: fixed;
  z-index: 40;
  padding: 5px 11px;
  border: 1px solid var(--border, #e3e6ea);
  border-radius: 999px;
  background: var(--bg-raised, #fff);
  color: var(--text, #1a1d21);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  line-height: 1.4;
  box-shadow: 0 2px 10px rgb(0 0 0 / 0.08);
  cursor: grab;
  user-select: none;
  /* The pointer must belong to the widget for the whole drag, and a native
     drag would otherwise fight the pointer events. */
  touch-action: none;
}
.plugin-clock[data-dragging="true"] {
  cursor: grabbing;
  box-shadow: 0 6px 20px rgb(0 0 0 / 0.18);
}
`;

export function apply(ctx: Context, config: Config = {}) {
  ctx.ui.slot("overlay", () => (
    <Clock hour12={config.hour12 ?? false} seconds={config.seconds ?? false} />
  ));

  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = name;
    style.textContent = STYLES;
    document.head.append(style);
    return () => style.remove();
  }, "clock styles");
}
