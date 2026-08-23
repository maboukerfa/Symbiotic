"use client";

import { Slot, useCell, useCtx } from "@/kernel";
import type { SyncStatus } from "@/kernel";

const LABELS: Record<SyncStatus, string> = {
  idle: "No note open",
  connected: "Synced",
  connecting: "Connecting…",
  offline: "Offline — editing locally",
  paused: "Sync paused",
};

const TITLES: Record<SyncStatus, string> = {
  idle: "Nothing to sync until a note is open.",
  connected: "Edits are streaming to the server as you type.",
  connecting: "Reconnecting to the sync server.",
  offline:
    "The server is unreachable. Edits are kept in this browser and merge when it comes back.",
  paused: "Syncing is suspended. Edits are kept locally until you resume.",
};

export default function StatusBar({
  onTogglePanel,
  panelOpen,
}: {
  onTogglePanel: () => void;
  panelOpen: boolean;
}) {
  const ctx = useCtx();
  const status = useCell(ctx.sync.status);
  const peers = useCell(ctx.sync.peers);
  const plugins = useCell(ctx.plugins.statuses);

  const active = plugins.filter((plugin) => plugin.state === "active").length;
  const failed = plugins.filter((plugin) => plugin.state === "failed").length;

  return (
    <footer className="statusbar">
      <div className="statusbar-group">
        <span className="save-state" data-state={status} title={TITLES[status]}>
          {LABELS[status]}
        </span>
        {peers.length ? (
          <span
            className="sync-peers"
            // Deduplicated: two windows of one browser share an identity, so
            // listing the name per connection would repeat it.
            title={[...new Set(peers.map((peer) => peer.name))].join(", ")}
          >
            {peers.map((peer) => (
              <span
                key={peer.clientId}
                className="sync-peer"
                style={{ background: peer.color }}
                aria-hidden
              />
            ))}
            {peers.length} other{peers.length === 1 ? "" : "s"} editing
          </span>
        ) : null}
        <Slot name="statusbar.left" />
      </div>

      <div className="statusbar-group">
        <Slot name="statusbar.right" />
        <button className="ghost panel-toggle" onClick={onTogglePanel} data-active={panelOpen}>
          {active} plugin{active === 1 ? "" : "s"}
          {failed ? <span className="badge-error">{failed} failed</span> : null}
        </button>
      </div>
    </footer>
  );
}
