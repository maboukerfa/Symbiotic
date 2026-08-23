/**
 * The note graph.
 *
 * ⌘⇧G opens a full-screen view of every note and every mention between them,
 * laid out by force simulation. Click a node to go there.
 *
 * The third thing built on `ctx.links`, and the one that shows why that service
 * holds the *whole* edge list rather than answering per-note questions. A
 * backlinks strip needs one note's inbound edges; this needs all of them at
 * once, and a service shaped around "ask me about a note" would have had to be
 * asked N times to draw one picture.
 *
 * Two seams and no new ones: `ctx.commands.register()` for the keybinding, and
 * `ctx.ui.slot("overlay")` for something that floats above the document. The
 * layout is the interesting part, and it is ordinary arithmetic — see `step()`.
 *
 * Nothing here is persisted. Positions are recomputed on every open, because a
 * saved layout would be wrong the moment a note was added and there is no
 * reading of this picture that depends on a node being where it was yesterday.
 */

import { useEffect, useRef, useState } from "react";

import { Cell, useCell, useCtx } from "@/kernel";
import type { Context, NoteLink, NoteSummary } from "@/kernel";

export const name = "graph";
export const inject = ["ui", "commands", "notes", "links"];

type Config = {
  /** The chord that opens it. Defaults to "mod+shift+g". */
  keybinding?: string;
  /** Include notes with no links at all. Defaults to true. */
  showIsolated?: boolean;
  /** Draw a note's title beside it. Defaults to true. */
  showLabels?: boolean;
};

export const settings = {
  keybinding: {
    type: "string",
    label: "Keybinding",
    description: "`mod` is Cmd on macOS, Ctrl elsewhere.",
    default: "mod+shift+g",
  },
  showIsolated: {
    type: "boolean",
    label: "Show unlinked notes",
    description: "Otherwise only notes with at least one mention are drawn.",
    default: true,
  },
  showLabels: {
    type: "boolean",
    label: "Show titles",
    default: true,
  },
} as const;

/**
 * The coordinate space the layout runs in.
 *
 * Fixed, and unrelated to the size of the window: the SVG scales it to fit with
 * `preserveAspectRatio`, so the simulation never has to know how big it is
 * being drawn and a resize costs no relayout.
 */
const WIDTH = 1000;
const HEIGHT = 680;

/** How hard a node may move on the first tick, in world units. */
const HEAT = 90;
/** What that is multiplied by each tick. Reaching ~0.6 takes about 250 ticks. */
const COOLING = 0.982;
/** Below this the picture has stopped changing visibly, so the loop stops. */
const SETTLED = 0.6;
/** The heat a rebuild that added no nodes starts from. */
const RESETTLE = 8;
/** Keeps two nodes in the same spot from dividing by zero. */
const EPSILON = 0.01;
/**
 * Frame the fitted layout is inset by.
 *
 * Wider horizontally because a label sits beside its node, and a node against
 * the left or right edge is the one whose text has nowhere to go.
 */
const MARGIN_X = 90;
const MARGIN_Y = 40;

type Node = {
  id: string;
  title: string;
  /** True for an id nothing answers to — a mention of a deleted note. */
  missing: boolean;
  degree: number;
  x: number;
  y: number;
  /** Displacement accumulated this tick. */
  dx: number;
  dy: number;
  /** Held in place by the pointer, and so exempt from the forces. */
  pinned: boolean;
};

type Edge = { from: Node; to: Node };

type Layout = { nodes: Node[]; edges: Edge[] };

function label(note: NoteSummary): string {
  return note.title.trim() || "Untitled";
}

/**
 * Builds the graph to lay out.
 *
 * Deterministic starting positions, from a hash of the note id rather than
 * `Math.random()`. Two opens of an unchanged graph then produce the same
 * picture, which matters more than it sounds: a layout that reshuffled every
 * time would make you re-read it every time.
 *
 * `previous` is how a rebuild stays calm. The graph is re-read as soon as it is
 * opened, so the edge list almost always changes identity a moment later — and
 * starting that second layout from the hash would throw away the one that had
 * just settled in front of you. A node that was already on screen keeps where
 * it was, and only genuinely new ones come in from the scatter.
 */
function build(
  notes: readonly NoteSummary[],
  edges: readonly NoteLink[],
  showIsolated: boolean,
  previous: Layout | null,
): { layout: Layout; fresh: number } {
  const placed = new Map(previous?.nodes.map((node) => [node.id, node]) ?? []);
  let fresh = 0;
  const degree = new Map<string, number>();
  for (const edge of edges) {
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
  }

  const nodes = new Map<string, Node>();
  const place = (id: string, title: string, missing: boolean) => {
    if (nodes.has(id)) {
      return;
    }
    // A cheap string hash, spread over a circle. Any stable scatter would do;
    // what matters is that it is a function of the id and not of the clock.
    let hash = 0;
    for (let at = 0; at < id.length; at += 1) {
      hash = (hash * 31 + id.charCodeAt(at)) | 0;
    }
    const angle = ((hash >>> 0) % 3600) / 3600 * Math.PI * 2;
    const radius = 40 + (((hash >>> 8) >>> 0) % 100) / 100 * Math.min(WIDTH, HEIGHT) * 0.3;
    const before = placed.get(id);
    if (!before) {
      fresh += 1;
    }

    nodes.set(id, {
      id,
      title,
      missing,
      // Degree is recomputed rather than carried over: an edge may have been
      // what changed, and it is what sizes the node.
      degree: degree.get(id) ?? 0,
      x: before?.x ?? WIDTH / 2 + Math.cos(angle) * radius,
      y: before?.y ?? HEIGHT / 2 + Math.sin(angle) * radius,
      dx: 0,
      dy: 0,
      pinned: false,
    });
  };

  for (const note of notes) {
    if (showIsolated || degree.has(note.id)) {
      place(note.id, label(note), false);
    }
  }

  // Ids the note list does not account for: a mention of a note that has been
  // deleted. Drawn rather than dropped, because the sentence pointing at it is
  // still in a document — it is the same broken link the chip draws struck
  // through, and a graph that hid it would be quietly lying about the edge.
  for (const edge of edges) {
    place(edge.from, "Deleted note", true);
    place(edge.to, "Deleted note", true);
  }

  const resolved: Edge[] = [];
  for (const edge of edges) {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (from && to && from !== to) {
      resolved.push({ from, to });
    }
  }

  return { layout: { nodes: [...nodes.values()], edges: resolved }, fresh };
}

/**
 * One tick of Fruchterman–Reingold.
 *
 * Every pair of nodes pushes apart, every edge pulls together, and the whole
 * thing is capped by a temperature that cools each tick — which is what turns
 * a system that would oscillate forever into one that settles. `k` is the
 * distance the two forces balance at, so it is the edge length the picture
 * converges on, derived from the area each node has to live in.
 *
 * O(n²) in the repulsion, deliberately. The alternative is a quadtree, which is
 * the right answer at ten thousand nodes and pure ceremony at the few hundred a
 * notes app has — this runs in well under a millisecond at that size.
 */
function step(layout: Layout, heat: number): void {
  const { nodes, edges } = layout;
  const k = Math.sqrt((WIDTH * HEIGHT) / Math.max(nodes.length, 1));

  for (const node of nodes) {
    node.dx = 0;
    node.dy = 0;
  }

  for (let i = 0; i < nodes.length; i += 1) {
    const a = nodes[i];
    for (let j = i + 1; j < nodes.length; j += 1) {
      const b = nodes[j];
      let deltaX = a.x - b.x;
      let deltaY = a.y - b.y;
      let distance = Math.hypot(deltaX, deltaY);
      if (distance < EPSILON) {
        // Exactly coincident: nudge them apart along a fixed axis so the next
        // tick has a direction to work with.
        deltaX = EPSILON;
        deltaY = 0;
        distance = EPSILON;
      }
      const force = (k * k) / distance;
      const pushX = (deltaX / distance) * force;
      const pushY = (deltaY / distance) * force;
      a.dx += pushX;
      a.dy += pushY;
      b.dx -= pushX;
      b.dy -= pushY;
    }
  }

  for (const edge of edges) {
    const deltaX = edge.from.x - edge.to.x;
    const deltaY = edge.from.y - edge.to.y;
    const distance = Math.max(Math.hypot(deltaX, deltaY), EPSILON);
    const force = (distance * distance) / k;
    const pullX = (deltaX / distance) * force;
    const pullY = (deltaY / distance) * force;
    edge.from.dx -= pullX;
    edge.from.dy -= pullY;
    edge.to.dx += pullX;
    edge.to.dy += pullY;
  }

  for (const node of nodes) {
    // Gravity. Without it the disconnected notes — of which a notes app has
    // many — are pushed outwards by repulsion alone and never come back.
    node.dx += (WIDTH / 2 - node.x) * 0.012;
    node.dy += (HEIGHT / 2 - node.y) * 0.012;

    if (node.pinned) {
      continue;
    }

    const distance = Math.max(Math.hypot(node.dx, node.dy), EPSILON);
    const limited = Math.min(distance, heat);
    node.x += (node.dx / distance) * limited;
    node.y += (node.dy / distance) * limited;
  }
}

/**
 * Rescales the settled layout to fill the frame.
 *
 * Fruchterman–Reingold decides *shape*; this decides scale. Textbook FR keeps
 * nodes in bounds by clamping each one to the frame, which is the same thing as
 * flattening every node that reaches an edge against it — with six notes and an
 * ideal edge length of a third of the canvas, that is most of them, and the
 * picture becomes a ring around the border rather than a graph.
 *
 * Fitting afterwards instead makes the constant `k` irrelevant to the result:
 * whatever spacing the forces settle on is mapped onto the space available, so
 * six notes and six hundred both fill the frame.
 */
function fit(nodes: Node[]): void {
  if (!nodes.length) {
    return;
  }
  if (nodes.length === 1) {
    nodes[0].x = WIDTH / 2;
    nodes[0].y = HEIGHT / 2;
    return;
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.x);
    maxX = Math.max(maxX, node.x);
    minY = Math.min(minY, node.y);
    maxY = Math.max(maxY, node.y);
  }

  // A degenerate span means every node shares a coordinate — a two-node graph
  // settling on a horizontal line has zero height. Dividing by it would send
  // the scale to infinity, so it is treated as one unit and the axis simply
  // ends up centred.
  const spanX = Math.max(maxX - minX, EPSILON);
  const spanY = Math.max(maxY - minY, EPSILON);
  const scale = Math.min((WIDTH - MARGIN_X * 2) / spanX, (HEIGHT - MARGIN_Y * 2) / spanY);

  // Centred: the axis that did not set the scale keeps its slack split evenly
  // rather than all of it falling on one side.
  const offsetX = (WIDTH - spanX * scale) / 2;
  const offsetY = (HEIGHT - spanY * scale) / 2;

  for (const node of nodes) {
    node.x = offsetX + (node.x - minX) * scale;
    node.y = offsetY + (node.y - minY) * scale;
  }
}

function radiusOf(node: Node): number {
  return 5 + Math.sqrt(node.degree) * 2.6;
}

function Graph({ open, config }: { open: Cell<boolean>; config: Config }) {
  const ctx = useCtx();
  const visible = useCell(open);
  const edges = useCell(ctx.links.edges);
  const current = useCell(ctx.notes.current);
  // For the notification, not the value: a rename moves a label, and the list
  // on screen may be filtered. The lookup goes to the full list.
  useCell(ctx.notes.summaries);

  const layout = useRef<Layout | null>(null);
  const [, redraw] = useState(0);
  const [hovered, setHovered] = useState<string | null>(null);
  const svg = useRef<SVGSVGElement | null>(null);

  const showIsolated = config.showIsolated !== false;

  // Rebuilt when the graph is opened or its contents change, and never while it
  // is closed — a simulation running behind a hidden overlay would be a rAF
  // loop nobody is watching.
  useEffect(() => {
    if (!visible) {
      layout.current = null;
      return;
    }

    const built = build(ctx.notes.all(), edges, showIsolated, layout.current);
    layout.current = built.layout;

    // A rebuild that introduced nobody has nothing to place, so it re-settles
    // gently — enough for the edges to take up any slack, not enough to be a
    // visible re-shuffle of a picture already on screen.
    let heat = built.fresh > 0 ? HEAT : RESETTLE;
    let frame = 0;
    const tick = () => {
      const current = layout.current;
      if (!current) {
        return;
      }
      // Several ticks per frame: one tick per frame would take four seconds to
      // settle, and the intermediate states are not interesting to watch.
      for (let i = 0; i < 3 && heat > SETTLED; i += 1) {
        step(current, heat);
        heat *= COOLING;
      }
      fit(current.nodes);
      redraw((count) => count + 1);
      if (heat > SETTLED) {
        frame = requestAnimationFrame(tick);
      }
    };
    frame = requestAnimationFrame(tick);

    return () => cancelAnimationFrame(frame);
  }, [ctx, visible, edges, showIsolated]);

  useEffect(() => {
    if (!visible) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        open.set(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, open]);

  if (!visible) {
    return null;
  }

  const graph = layout.current;
  const nodes = graph?.nodes ?? [];
  const lines = graph?.edges ?? [];

  /** Everything one hop from the hovered node, so an edge can dim the rest. */
  const near = new Set<string>();
  if (hovered) {
    near.add(hovered);
    for (const edge of lines) {
      if (edge.from.id === hovered) near.add(edge.to.id);
      if (edge.to.id === hovered) near.add(edge.from.id);
    }
  }

  /** Pointer position in world units, which is what the layout speaks. */
  const toWorld = (event: React.PointerEvent): { x: number; y: number } | null => {
    const element = svg.current;
    if (!element) {
      return null;
    }
    const box = element.getBoundingClientRect();
    // The viewBox is letterboxed by `preserveAspectRatio`, so the scale is the
    // smaller of the two ratios and the slack is split evenly.
    const scale = Math.min(box.width / WIDTH, box.height / HEIGHT);
    return {
      x: (event.clientX - box.left - (box.width - WIDTH * scale) / 2) / scale,
      y: (event.clientY - box.top - (box.height - HEIGHT * scale) / 2) / scale,
    };
  };

  const drag = (node: Node) => (event: React.PointerEvent<SVGGElement>) => {
    if (node.missing) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    node.pinned = true;
    let moved = false;

    const move = (moveEvent: PointerEvent) => {
      const point = toWorld(moveEvent as unknown as React.PointerEvent);
      if (!point) {
        return;
      }
      moved = true;
      node.x = point.x;
      node.y = point.y;
      redraw((count) => count + 1);
    };

    const up = () => {
      node.pinned = false;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      // A press that never moved is a click, and clicking a node opens it.
      // Distinguished here rather than with an `onClick` handler, which would
      // fire at the end of a drag too.
      if (!moved) {
        open.set(false);
        void ctx.notes.open(node.id);
      }
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div
      className="graph-overlay"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          open.set(false);
        }
      }}
    >
      <div className="graph-frame">
        <header>
          <h2>Note graph</h2>
          <span className="muted">
            {nodes.length} {nodes.length === 1 ? "note" : "notes"} · {lines.length}{" "}
            {lines.length === 1 ? "link" : "links"}
          </span>
          <button type="button" onClick={() => open.set(false)} aria-label="Close">
            ✕
          </button>
        </header>

        {nodes.length === 0 ? (
          <p className="graph-empty muted">
            Nothing to draw yet. Mention a note with <code>@</code> and it appears here.
          </p>
        ) : (
          <svg
            ref={svg}
            className="graph-canvas"
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label="Notes and the mentions between them"
          >
            <defs>
              <marker
                id="graph-arrow"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 8 4 L 0 7 z" fill="currentColor" />
              </marker>
            </defs>

            {lines.map((edge, index) => {
              // Stopped short of the target so the arrowhead lands on the rim
              // of the circle rather than under it.
              const deltaX = edge.to.x - edge.from.x;
              const deltaY = edge.to.y - edge.from.y;
              const distance = Math.max(Math.hypot(deltaX, deltaY), EPSILON);
              const trim = radiusOf(edge.to) + 5;
              const active = !hovered || near.has(edge.from.id) || near.has(edge.to.id);

              return (
                <line
                  key={`${edge.from.id}-${edge.to.id}-${index}`}
                  className="graph-edge"
                  data-dim={hovered ? !active : false}
                  data-broken={edge.to.missing}
                  x1={edge.from.x}
                  y1={edge.from.y}
                  x2={edge.to.x - (deltaX / distance) * trim}
                  y2={edge.to.y - (deltaY / distance) * trim}
                  markerEnd="url(#graph-arrow)"
                />
              );
            })}

            {nodes.map((node) => {
              const radius = radiusOf(node);
              const dim = !!hovered && !near.has(node.id);
              return (
                <g
                  key={node.id}
                  className="graph-node"
                  data-current={node.id === current?.id}
                  data-missing={node.missing}
                  data-dim={dim}
                  data-linked={node.degree > 0}
                  transform={`translate(${node.x} ${node.y})`}
                  onPointerDown={drag(node)}
                  onPointerEnter={() => setHovered(node.id)}
                  onPointerLeave={() => setHovered((was) => (was === node.id ? null : was))}
                >
                  <circle r={radius} />
                  {config.showLabels === false ? null : (
                    // The label sits on whichever side has the room. Always
                    // drawing it to the right puts the text of every node in
                    // the right-hand half outside the frame.
                    <text
                      x={node.x > WIDTH / 2 ? -(radius + 5) : radius + 5}
                      y={4}
                      textAnchor={node.x > WIDTH / 2 ? "end" : "start"}
                    >
                      {node.title.length > 28 ? `${node.title.slice(0, 27)}…` : node.title}
                    </text>
                  )}
                  <title>
                    {node.missing
                      ? "This note has been deleted"
                      : `${node.title} — ${node.degree} ${node.degree === 1 ? "link" : "links"}`}
                  </title>
                </g>
              );
            })}
          </svg>
        )}
      </div>
    </div>
  );
}

const CSS = `
.graph-overlay {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 4vh 4vw;
  background: rgb(0 0 0 / 0.42);
}

.graph-frame {
  display: flex;
  flex-direction: column;
  width: min(1180px, 100%);
  height: 100%;
  border: 1px solid var(--border, #e3e6ea);
  border-radius: 12px;
  background: var(--bg-raised, #fff);
  box-shadow: 0 20px 60px rgb(0 0 0 / 0.3);
  overflow: hidden;
}

.graph-frame header {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 11px 14px;
  border-bottom: 1px solid var(--border, #e3e6ea);
}
.graph-frame header h2 { margin: 0; font-size: 14px; }
.graph-frame header .muted { font-size: 12px; }
.graph-frame header button {
  margin-left: auto;
  padding: 2px 7px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.graph-frame header button:hover { background: var(--bg-sunken, #f3f4f6); }

.graph-canvas { flex: 1; min-height: 0; width: 100%; touch-action: none; }
.graph-empty { margin: auto; font-size: 13px; }

.graph-edge {
  stroke: var(--border, #e3e6ea);
  stroke-width: 1.4;
  color: var(--border, #e3e6ea);
  transition: opacity 120ms ease;
}
.graph-edge[data-dim="true"] { opacity: 0.15; }
.graph-edge[data-broken="true"] {
  stroke: var(--danger, #d33a3a);
  color: var(--danger, #d33a3a);
  stroke-dasharray: 3 3;
  opacity: 0.6;
}

.graph-node { cursor: pointer; transition: opacity 120ms ease; }
.graph-node[data-dim="true"] { opacity: 0.2; }
.graph-node circle {
  fill: var(--bg-raised, #fff);
  stroke: var(--text-muted, #6b7280);
  stroke-width: 1.6;
}
.graph-node[data-linked="true"] circle { fill: var(--accent-soft, #eaf0ff); stroke: var(--accent, #3b6cf6); }
.graph-node[data-current="true"] circle {
  fill: var(--accent, #3b6cf6);
  stroke: var(--accent, #3b6cf6);
  stroke-width: 3;
}
.graph-node[data-missing="true"] {
  cursor: default;
}
.graph-node[data-missing="true"] circle {
  fill: var(--danger-soft, #fdeced);
  stroke: var(--danger, #d33a3a);
  stroke-dasharray: 3 2;
}
.graph-node text {
  fill: var(--text, #1a1d21);
  font-size: 11px;
  pointer-events: none;
  user-select: none;
}
.graph-node[data-current="true"] text { font-weight: 600; }
.graph-node[data-missing="true"] text { fill: var(--danger, #d33a3a); }
.graph-node:hover circle { stroke-width: 3; }
`;

export function apply(ctx: Context, config: Config = {}) {
  const open = new Cell<boolean>(false);

  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = name;
    style.textContent = CSS;
    document.head.append(style);
    return () => style.remove();
  }, "graph styles");

  ctx.commands.register({
    id: "graph.toggle",
    title: "Show the note graph",
    keybinding: config.keybinding ?? "mod+shift+g",
    run() {
      // Re-read on the way in. The graph is refreshed as notes are opened and
      // edited, but opening this is the one moment someone is about to look at
      // all of it — including the parts no editor has touched this session.
      if (!open.get()) {
        void ctx.links.refresh();
      }
      open.set(!open.get());
    },
  });

  // The `overlay` slot floats at z-index 40, which is *below* the plugin panel.
  // Deliberately left there: a plugin that could draw over the app's own chrome
  // is a plugin that can trap you in it, and this one is closed with Escape,
  // the backdrop, or the same chord that opened it.
  ctx.ui.slot("overlay", () => <Graph open={open} config={config} />);
}
