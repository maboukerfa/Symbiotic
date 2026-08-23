"use client";

import { useEffect, useState } from "react";

import { Slot, useCell, useCtx } from "@/kernel";
import type { PluginStatus } from "@/kernel";

import CreatorPanel from "./CreatorPanel";
import PluginSettings from "./PluginSettings";

const STATE_LABELS: Record<PluginStatus["state"], string> = {
  active: "active",
  pending: "waiting for a service",
  disabled: "disabled",
  failed: "failed",
};

/**
 * The plugin manager.
 *
 * Editing here writes the file on disk; the server's watcher then pushes the
 * change back and the loader swaps the fiber. That means saving from this panel
 * and saving from your own editor take exactly the same path — there is no
 * privileged in-app edit.
 */
export default function PluginPanel({ onClose }: { onClose: () => void }) {
  const ctx = useCtx();
  const plugins = useCell(ctx.plugins.statuses);
  const [selected, setSelected] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<"settings" | "source">("settings");
  // The id being renamed, and the draft name. Renaming in place rather than
  // through a prompt, so the current name is visible while you edit it.
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draftId, setDraftId] = useState("");
  const [view, setView] = useState<"plugins" | "creator">("plugins");

  const current = plugins.find((plugin) => plugin.record.id === selected) ?? null;
  const configurable = Boolean(current?.settings && Object.keys(current.settings).length);
  // The list, a settings form, and a source editor do not fit in one column,
  // so the selected plugin gets tabs. Source is the only tab a plugin without
  // declared settings has, so it becomes the active one.
  const activeTab = configurable ? tab : "source";

  // Follow the file on disk unless there are unsaved edits in this textarea —
  // clobbering them would make the panel lose work on every hot reload.
  useEffect(() => {
    if (current && !dirty) {
      setDraft(current.record.source);
    }
  }, [current, current?.record.mtime, dirty]);

  const save = async () => {
    if (!selected) {
      return;
    }
    setBusy(true);
    try {
      await ctx.plugins.save(selected, draft);
      setDirty(false);
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    const id = window.prompt("New plugin id (letters, digits, dashes):")?.trim();
    if (!id) {
      return;
    }
    try {
      const record = await ctx.plugins.create(id);
      setSelected(record.id);
      setDirty(false);
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    }
  };

  const startRename = (id: string) => {
    setRenaming(id);
    setDraftId(id);
  };

  const commitRename = async () => {
    const from = renaming;
    const to = draftId.trim();
    setRenaming(null);

    if (!from || !to || to === from) {
      return;
    }

    try {
      const record = await ctx.plugins.rename(from, to);
      // Follow the plugin if it was the one open in the editor pane.
      setSelected((current) => (current === from ? record.id : current));
      ctx.ui.notify(`Renamed to ${record.id}`, "success");
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm(`Delete ${id}? The file is removed from disk.`)) {
      return;
    }
    await ctx.plugins.remove(id);
    if (selected === id) {
      setSelected(null);
    }
  };

  return (
    <section className="panel">
      <header className="panel-head">
        <div className="tabs">
          <button
            className="tab"
            data-active={view === "plugins"}
            onClick={() => setView("plugins")}
          >
            Plugins
          </button>
          <button
            className="tab"
            data-active={view === "creator"}
            onClick={() => setView("creator")}
          >
            Creator
          </button>
        </div>
        <div className="panel-actions">
          {view === "plugins" ? (
            <>
              <button className="ghost" onClick={() => void ctx.plugins.reloadAll()}>
                Reload all
              </button>
              <button className="ghost" onClick={() => void create()}>
                New
              </button>
            </>
          ) : null}
          <button className="ghost" onClick={onClose} title="Close">
            ✕
          </button>
        </div>
      </header>

      {/* Hidden rather than unmounted: switching to the plugin list and back
          must not discard a typed prompt or the undo for the last generation. */}
      <CreatorPanel hidden={view !== "creator"} />

      <div className="panel-body" hidden={view !== "plugins"}>
        <ul className="plugin-list">
          {plugins.length === 0 ? (
            <li className="muted empty">
              No plugins yet. Drop a <code>.tsx</code> file in the plugin directory.
            </li>
          ) : (
            plugins.map(({ record, state, error, staleCode }) => (
              <li key={record.id}>
                {renaming === record.id ? (
                  <input
                    className="plugin-rename"
                    autoFocus
                    value={draftId}
                    aria-label={`Rename ${record.id}`}
                    onChange={(event) => setDraftId(event.target.value)}
                    onBlur={() => void commitRename()}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void commitRename();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        setRenaming(null);
                      }
                    }}
                  />
                ) : (
                <button
                  className="plugin-item"
                  data-active={record.id === selected}
                  title="Double-click to rename"
                  onDoubleClick={() => startRename(record.id)}
                  onClick={() => {
                    setSelected(record.id);
                    setDirty(false);
                    setTab("settings");
                  }}
                >
                  <span className="plugin-name">
                    <span className="dot" data-state={state} />
                    {record.id}
                  </span>
                  <span className="plugin-meta">
                    {STATE_LABELS[state]}
                    {staleCode ? " · running previous version" : ""}
                  </span>
                  {error ? <span className="plugin-error">{error}</span> : null}
                </button>
                )}

                <div className="plugin-controls">
                  <label title={record.disabled ? "Mount this plugin" : "Unload this plugin"}>
                    <input
                      type="checkbox"
                      checked={!record.disabled}
                      onChange={(event) =>
                        void ctx.plugins.setDisabled(record.id, !event.target.checked)
                      }
                    />
                    <span />
                  </label>
                  <button className="ghost tiny" onClick={() => void remove(record.id)}>
                    Delete
                  </button>
                </div>
              </li>
            ))
          )}
        </ul>

        <div className="plugin-editor">
          {current ? (
            <>
              <div className="editor-head">
                <div className="tabs">
                  {configurable ? (
                    <button
                      className="tab"
                      data-active={activeTab === "settings"}
                      onClick={() => setTab("settings")}
                    >
                      Settings
                    </button>
                  ) : null}
                  <button
                    className="tab"
                    data-active={activeTab === "source"}
                    onClick={() => setTab("source")}
                  >
                    Source
                  </button>
                </div>

                <div className="panel-actions">
                  {activeTab === "source" ? (
                    <>
                      {dirty ? <span className="muted">unsaved</span> : null}
                      <button
                        className="primary tiny"
                        disabled={busy || !dirty}
                        onClick={() => void save()}
                      >
                        {busy ? "Saving…" : "Save & reload"}
                      </button>
                    </>
                  ) : (
                    <code>{current.record.file}</code>
                  )}
                </div>
              </div>

              {activeTab === "settings" ? <PluginSettings plugin={current} /> : null}

              <textarea
                hidden={activeTab !== "source"}
                className="code"
                spellCheck={false}
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setDirty(true);
                }}
                onKeyDown={(event) => {
                  // A textarea would otherwise move focus out of the editor.
                  if (event.key === "Tab") {
                    event.preventDefault();
                    const target = event.currentTarget;
                    const { selectionStart, selectionEnd, value } = target;
                    const next = `${value.slice(0, selectionStart)}  ${value.slice(selectionEnd)}`;
                    setDraft(next);
                    setDirty(true);
                    requestAnimationFrame(() => {
                      target.selectionStart = target.selectionEnd = selectionStart + 2;
                    });
                  } else if (event.key === "s" && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    void save();
                  }
                }}
              />
            </>
          ) : (
            <div className="plugin-placeholder muted">
              <p>Select a plugin to edit it, or edit the file directly — saving on disk hot-reloads it here.</p>
            </div>
          )}
        </div>
      </div>

      <Slot name="panel" />
    </section>
  );
}
