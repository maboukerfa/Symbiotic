import { useEffect, useRef, useState } from "react";

import { Cell, useCell } from "@/kernel";
import type { Context } from "@/kernel";

export const name = "code-a-pomodoro-timer";
export const inject = ["ui", "commands"];

type Phase = "focus" | "break";

type TimerState = {
  phase: Phase;
  /**
   * When the current phase ends, as epoch milliseconds. This is the truth
   * while running — `remaining` is derived from it.
   */
  endsAt: number;
  /**
   * Whole seconds left. While running this is a cache of `endsAt` refreshed on
   * each tick; while paused it is the truth, since a paused timer has no
   * deadline to count towards.
   */
  remaining: number;
  running: boolean;
  focusSeconds: number;
  breakSeconds: number;
};

type Config = {
  focusMinutes?: number;
  breakMinutes?: number;
};

export const settings = {
  focusMinutes: {
    type: "number",
    label: "Focus duration",
    description: "Minutes for each focus session.",
    default: 25,
    min: 1,
    max: 120,
  },
  breakMinutes: {
    type: "number",
    label: "Break duration",
    description: "Minutes for each break.",
    default: 5,
    min: 1,
    max: 60,
  },
} as const;

const POSITION_STORAGE_KEY = "harness:pomodoro-position";
// v2: the persisted shape carries a deadline instead of a countdown plus the
// time it was written. A v1 record fails validation and starts a fresh timer,
// which is the right trade for one lost in-flight session.
const TIMER_STORAGE_KEY = "harness:pomodoro-state:v2";
const EXPANDED_STORAGE_KEY = "harness:pomodoro-expanded";
const EDGE_INSET = 24;

type Position = { x: number; y: number };

/**
 * The widget, tick loop, and commands share module-level cells so they all see
 * the same values. State is also mirrored to localStorage so a reload resumes
 * where the timer left off instead of resetting to the configured default.
 */
const timer = new Cell<TimerState>({
  phase: "focus",
  endsAt: 0,
  remaining: 25 * 60,
  running: false,
  focusSeconds: 25 * 60,
  breakSeconds: 5 * 60,
});

const expanded = new Cell(loadExpanded());

function loadExpanded(): boolean {
  try {
    return localStorage.getItem(EXPANDED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function saveExpanded(value: boolean): void {
  try {
    localStorage.setItem(EXPANDED_STORAGE_KEY, String(value));
  } catch {
    // Collapsed state is cosmetic; losing it is harmless.
  }
}

function setExpanded(value: boolean): void {
  expanded.set(value);
  saveExpanded(value);
}

function isPhase(value: unknown): value is Phase {
  return value === "focus" || value === "break";
}

function secondsUntil(endsAt: number): number {
  return Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
}

function phaseSeconds(state: TimerState, phase: Phase): number {
  return phase === "focus" ? state.focusSeconds : state.breakSeconds;
}

/**
 * Rolls a running timer forward until its deadline is in the future.
 *
 * Handles any gap at all — a tab left in the background, a machine asleep, a
 * page closed overnight — because the deadline is absolute rather than a count
 * of ticks that did or did not fire.
 */
function rollForward(state: TimerState): TimerState {
  const now = Date.now();
  let { phase, endsAt } = state;

  // A whole focus+break cycle returns to the same phase, so long gaps are
  // skipped in one step instead of looping once per phase.
  const cycleMs = (state.focusSeconds + state.breakSeconds) * 1000;
  if (cycleMs > 0 && endsAt <= now - cycleMs) {
    endsAt += Math.floor((now - endsAt) / cycleMs) * cycleMs;
  }

  // At most two more phases remain after that skip.
  while (endsAt <= now) {
    phase = phase === "focus" ? "break" : "focus";
    endsAt += phaseSeconds(state, phase) * 1000;
  }

  return { ...state, phase, endsAt, remaining: secondsUntil(endsAt) };
}

/**
 * Restores the last saved timer. A running one is rolled forward to now, so the
 * countdown reflects real time rather than pausing while the page was closed.
 */
function loadTimerState(): TimerState | null {
  try {
    const raw = localStorage.getItem(TIMER_STORAGE_KEY);
    if (!raw) {
      return null;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return null;
    }

    const candidate = parsed as Record<string, unknown>;
    if (
      !isPhase(candidate.phase) ||
      typeof candidate.endsAt !== "number" ||
      typeof candidate.remaining !== "number" ||
      typeof candidate.running !== "boolean" ||
      typeof candidate.focusSeconds !== "number" ||
      typeof candidate.breakSeconds !== "number"
    ) {
      return null;
    }

    const focusSeconds = Math.max(1, Math.floor(candidate.focusSeconds));
    const breakSeconds = Math.max(1, Math.floor(candidate.breakSeconds));
    const duration = candidate.phase === "focus" ? focusSeconds : breakSeconds;
    const state: TimerState = {
      phase: candidate.phase,
      endsAt: candidate.endsAt,
      remaining: Math.min(Math.max(1, Math.floor(candidate.remaining)), duration),
      running: candidate.running,
      focusSeconds,
      breakSeconds,
    };

    // Paused: `remaining` is the truth and nothing has moved. Running: the
    // stored `remaining` is a stale cache, so derive it from the deadline.
    return state.running ? rollForward(state) : state;
  } catch {
    return null;
  }
}

function saveTimerState(state: TimerState): void {
  try {
    localStorage.setItem(TIMER_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Private browsing or blocked storage still leaves the in-memory timer working.
  }
}

/** Publishes state AND persists it. For real transitions, not for ticks. */
function commitTimer(state: TimerState): void {
  timer.set(state);
  saveTimerState(state);
}

/**
 * Applies current settings to a restored timer. Changing a duration scales the
 * time left in the active phase, rather than discarding the saved progress.
 */
function reconcileTimerState(
  saved: TimerState,
  focusSeconds: number,
  breakSeconds: number,
): TimerState {
  if (saved.focusSeconds === focusSeconds && saved.breakSeconds === breakSeconds) {
    return saved;
  }

  const oldDuration = saved.phase === "focus" ? saved.focusSeconds : saved.breakSeconds;
  const newDuration = saved.phase === "focus" ? focusSeconds : breakSeconds;
  const scaled = Math.min(
    Math.max(Math.round((saved.remaining / oldDuration) * newDuration), 1),
    newDuration,
  );

  return {
    ...saved,
    remaining: scaled,
    // The deadline has to move with the scaled remainder, or the next tick
    // would immediately snap back to the old one.
    endsAt: saved.running ? Date.now() + scaled * 1000 : saved.endsAt,
    focusSeconds,
    breakSeconds,
  };
}

function toggle(): void {
  const current = timer.get();

  if (current.running) {
    // Freeze what is left; there is no deadline while paused.
    commitTimer({ ...current, running: false, remaining: secondsUntil(current.endsAt) });
    return;
  }

  commitTimer({
    ...current,
    running: true,
    endsAt: Date.now() + current.remaining * 1000,
  });
}

function reset(): void {
  const current = timer.get();
  const full = phaseSeconds(current, current.phase);
  commitTimer({ ...current, running: false, remaining: full, endsAt: Date.now() + full * 1000 });
}

/**
 * Refreshes the countdown from the deadline. Returns a notification message
 * when a phase ends.
 *
 * Nothing here decrements a counter, so a tick that fires late — or not at all,
 * as happens in a background tab the browser has throttled — costs no time.
 * Ticks only decide how often the display refreshes.
 */
function tick(): string | null {
  const current = timer.get();
  if (!current.running) {
    return null;
  }

  if (current.endsAt > Date.now()) {
    const remaining = Math.max(1, secondsUntil(current.endsAt));
    if (remaining !== current.remaining) {
      // Display-only: `endsAt` already holds the truth, and persisting every
      // second would write to localStorage 3,600 times an hour for nothing.
      timer.set({ ...current, remaining });
    }
    return null;
  }

  const rolled = rollForward(current);
  commitTimer(rolled);

  return rolled.phase === "focus"
    ? "Break finished — back to focus."
    : "Focus finished — time for a break.";
}

function loadPosition(): Position | null {
  try {
    const raw = localStorage.getItem(POSITION_STORAGE_KEY);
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
    localStorage.setItem(POSITION_STORAGE_KEY, JSON.stringify(position));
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

function formatTime(totalSeconds: number): string {
  const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, "0");
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

/**
 * The collapsed home for the timer. It sits in statusbar.right alongside the
 * dark-mode and autosave toggles, and clicking it expands the draggable card.
 */
function PomodoroStatus() {
  const state = useCell(timer);
  const isExpanded = useCell(expanded);

  return (
    <button
      type="button"
      className="ghost tiny pomodoro-status"
      data-active={isExpanded}
      data-running={state.running}
      title={isExpanded ? "Collapse pomodoro timer" : "Expand pomodoro timer"}
      onClick={() => setExpanded(!isExpanded)}
    >
      <span className="pomodoro-status-dot" aria-hidden="true" />
      <span className="pomodoro-status-label">
        {state.phase === "focus" ? "Focus" : "Break"}
      </span>
      <span className="pomodoro-status-time">{formatTime(state.remaining)}</span>
    </button>
  );
}

function PomodoroWidget() {
  const state = useCell(timer);
  // null means "never dragged", which renders from the default corner instead
  // of an absolute x/y — so the widget stays corner-anchored across resizes
  // until the user actually moves it.
  const [position, setPosition] = useState<Position | null>(loadPosition);
  const [dragging, setDragging] = useState(false);

  const ref = useRef<HTMLDivElement>(null);
  const grab = useRef<Position>({ x: 0, y: 0 });

  useEffect(() => {
    function onResize() {
      setPosition((current) => (current ? clamp(current, ref.current) : null));
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const time = formatTime(state.remaining);

  return (
    <div
      ref={ref}
      className="pomodoro-timer-widget"
      role="timer"
      aria-label="Pomodoro timer"
      data-dragging={dragging}
      style={
        position
          ? { left: `${position.x}px`, top: `${position.y}px` }
          : { right: `${EDGE_INSET}px`, bottom: `${EDGE_INSET}px` }
      }
      onPointerDown={(event) => {
        const element = ref.current;
        if (!element || event.button !== 0) {
          return;
        }
        // Buttons remain ordinary click targets; the rest of the card is the
        // drag surface.
        if ((event.target as HTMLElement).closest("button")) {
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
      <div className="pomodoro-timer-header">
        <div className="pomodoro-timer-phase">
          {state.phase === "focus" ? "Focus session" : "Break"}
        </div>
        <button
          type="button"
          className="pomodoro-timer-collapse"
          // The card this button controls is open, so the state it reports is
          // `true`. It was hardcoded to "false", telling assistive tech the
          // opposite of what is on screen.
          aria-expanded={true}
          aria-label="Collapse pomodoro timer into the status bar"
          title="Collapse pomodoro timer into the status bar"
          onClick={() => setExpanded(false)}
        >
          −
        </button>
      </div>
      <div className="pomodoro-timer-time">{time}</div>
      <div className="pomodoro-timer-controls">
        <button type="button" className="primary" onClick={toggle}>
          {state.running ? "Pause" : "Start"}
        </button>
        <button type="button" onClick={reset}>
          Reset
        </button>
      </div>
    </div>
  );
}

function PomodoroOverlay() {
  const isExpanded = useCell(expanded);
  return isExpanded ? <PomodoroWidget /> : null;
}

const STYLES = `
.pomodoro-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-variant-numeric: tabular-nums;
}

.pomodoro-status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent, #5b7cfa);
  transition: background 0.2s ease;
}

.pomodoro-status[data-running="true"] .pomodoro-status-dot {
  background: var(--ok, #56c98d);
}

.pomodoro-status[data-active="true"] {
  color: var(--accent, #5b7cfa);
}

.pomodoro-status-label {
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.pomodoro-status-time {
  font-size: 12px;
  font-weight: 650;
}

.pomodoro-timer-widget {
  position: fixed;
  z-index: 40;
  min-width: 188px;
  padding: 14px 16px;
  border: 1px solid var(--border, #e3e6ea);
  border-radius: var(--radius, 10px);
  background: var(--bg-raised, #fff);
  color: var(--text, #1a1d21);
  box-shadow: 0 8px 24px rgb(0 0 0 / 0.12);
  font-variant-numeric: tabular-nums;
  user-select: none;
  cursor: grab;
  /* The pointer must belong to the widget for the whole drag, and a native
     drag would otherwise fight the pointer events. */
  touch-action: none;
}

.pomodoro-timer-widget[data-dragging="true"] {
  cursor: grabbing;
  box-shadow: 0 8px 28px rgb(0 0 0 / 0.2);
}

.pomodoro-timer-header {
  display: flex;
  align-items: center;
  gap: 10px;
}

.pomodoro-timer-phase {
  color: var(--text-muted, #7a828c);
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.pomodoro-timer-time {
  margin-top: 4px;
  margin-bottom: 12px;
  font-size: 32px;
  font-weight: 650;
  line-height: 1;
}

.pomodoro-timer-collapse {
  /* A 23x18 target was fiddly to hit, especially as it sits on a surface that
     is otherwise a drag handle. 26x26 is comfortable without dominating the
     header. */
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  margin-left: auto;
  margin-right: -4px;
  padding: 0;
  border: 0;
  border-radius: var(--radius, 10px);
  background: transparent;
  color: var(--text-muted, #7a828c);
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
}

.pomodoro-timer-collapse:hover {
  background: var(--bg-sunken, #f5f6f8);
  color: var(--text, #1a1d21);
}

.pomodoro-timer-controls {
  display: flex;
  gap: 8px;
}

.pomodoro-timer-controls button {
  flex: 1;
  padding: 6px 10px;
  border: 1px solid var(--border, #e3e6ea);
  border-radius: var(--radius, 10px);
  background: var(--bg-sunken, #f5f6f8);
  color: var(--text, #1a1d21);
  cursor: pointer;
  font-size: 12px;
  font-weight: 550;
}

.pomodoro-timer-controls button:hover {
  border-color: var(--accent, #5b7cfa);
  color: var(--accent, #5b7cfa);
}

.pomodoro-timer-controls button.primary {
  border-color: var(--accent, #5b7cfa);
  background: var(--accent, #5b7cfa);
  color: #fff;
}

.pomodoro-timer-controls button.primary:hover {
  filter: brightness(0.95);
  color: #fff;
}
`;

export function apply(ctx: Context, config: Config = {}) {
  const clamp = (value: number, min: number, max: number) =>
    Math.min(Math.max(value, min), max);

  const focusSeconds = clamp(config.focusMinutes ?? 25, 1, 120) * 60;
  const breakSeconds = clamp(config.breakMinutes ?? 5, 1, 60) * 60;

  const saved = loadTimerState();
  const initialState: TimerState = saved
    ? reconcileTimerState(saved, focusSeconds, breakSeconds)
    : {
        phase: "focus",
        endsAt: Date.now() + focusSeconds * 1000,
        remaining: focusSeconds,
        running: false,
        focusSeconds,
        breakSeconds,
      };
  commitTimer(initialState);

  // The compact state lives in the bottom bar, directly after dark mode.
  ctx.ui.slot("statusbar.right", PomodoroStatus, { order: -9 });

  // The expanded state remains a draggable overlay card.
  ctx.ui.slot("overlay", () => <PomodoroOverlay />);

  ctx.commands.register({
    id: `${name}.toggle`,
    title: "Toggle pomodoro timer",
    keybinding: "mod+shift+p",
    run: toggle,
  });

  ctx.commands.register({
    id: `${name}.reset`,
    title: "Reset pomodoro timer",
    run: reset,
  });

  ctx.commands.register({
    id: `${name}.collapse`,
    title: "Collapse or expand pomodoro timer",
    run: () => setExpanded(!expanded.get()),
  });

  ctx.effect(() => {
    const interval = setInterval(() => {
      const message = tick();
      if (message) {
        ctx.ui.notify(message, "info");
      }
    }, 1000);
    return () => clearInterval(interval);
  }, "pomodoro tick");

  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = name;
    style.textContent = STYLES;
    document.head.append(style);
    return () => style.remove();
  }, "pomodoro styles");
}
