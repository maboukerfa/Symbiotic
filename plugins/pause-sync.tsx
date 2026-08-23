/**
 * A status-bar switch that suspends syncing.
 *
 * The document is a CRDT now, so there is no save to veto — a keystroke is in
 * the Yjs doc and in IndexedDB before anything touches the network. What can be
 * held back is the transport, which is what this does: `ctx.sync.pause()`
 * disconnects the provider, editing carries on entirely locally, and resuming
 * merges the whole divergence in one go rather than replaying it as writes that
 * could overwrite someone else's.
 *
 * That is the honest difference between the two models. Pausing a save queue
 * risks losing the work it was holding; pausing a CRDT cannot, because the
 * authority for the document is already on this machine.
 */

import { useCell, useCtx } from "@/kernel";
import type { Context } from "@/kernel";

export const name = "pause-sync";
export const inject = ["ui", "sync"];

function PauseToggle() {
  const ctx = useCtx();
  const paused = useCell(ctx.sync.paused);

  return (
    <button
      className="ghost tiny"
      data-active={paused}
      onClick={() => {
        ctx.sync.toggle();
        ctx.ui.notify(
          paused ? "Syncing resumed" : "Syncing paused — edits stay in this browser",
        );
      }}
    >
      {paused ? "⏸ Sync paused" : "⏵ Sync on"}
    </button>
  );
}

export function apply(ctx: Context) {
  ctx.ui.slot("statusbar.right", PauseToggle);
}
