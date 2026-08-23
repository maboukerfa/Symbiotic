"use client";

import { useEffect, useRef, useState } from "react";

import { useCtx } from "@/kernel";
import type { PluginStatus, SettingField } from "@/kernel";

/** Text and number fields commit on a pause, not on every keystroke. */
const COMMIT_DEBOUNCE_MS = 500;

function fallback(field: SettingField): unknown {
  return field.default;
}

/**
 * A form for the values a plugin declares in its `settings` export.
 *
 * Writes land in the plugin's entry in `harness.json` and remount it with the
 * new config — the same path hand-editing that file takes, so there is no
 * privileged UI route into a plugin's configuration.
 */
export default function PluginSettings({ plugin }: { plugin: PluginStatus }) {
  const ctx = useCtx();
  const { settings, record } = plugin;

  // Local echo of the stored config, so typing stays responsive while the
  // debounced write and the plugin remount happen behind it.
  const [draft, setDraft] = useState<Record<string, unknown>>(record.config);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Follow the file when it changes underneath us, unless a write is in
  // flight — otherwise a remount would snap the control back mid-edit.
  useEffect(() => {
    if (!busy) {
      setDraft(record.config);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.id, JSON.stringify(record.config)]);

  useEffect(
    () => () => {
      if (timer.current) {
        clearTimeout(timer.current);
      }
    },
    [],
  );

  if (!settings || !Object.keys(settings).length) {
    return null;
  }

  const commit = async (next: Record<string, unknown>) => {
    setBusy(true);
    try {
      await ctx.plugins.configure(record.id, next);
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  };

  const update = (key: string, value: unknown, debounce: boolean) => {
    // `undefined` removes the key, so clearing a field falls back to the
    // plugin's own default rather than pinning an empty string.
    const next = { ...draft };
    if (value === undefined || value === "") {
      delete next[key];
    } else {
      next[key] = value;
    }
    setDraft(next);

    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    if (debounce) {
      timer.current = setTimeout(() => {
        timer.current = null;
        void commit(next);
      }, COMMIT_DEBOUNCE_MS);
    } else {
      void commit(next);
    }
  };

  const reset = () => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    setDraft({});
    void commit({});
  };

  const changed = Object.keys(draft).length > 0;

  return (
    <section className="plugin-settings">
      <header>
        <button className="ghost tiny" disabled={!changed || busy} onClick={reset}>
          Reset to defaults
        </button>
      </header>

      {Object.entries(settings).map(([key, field]) => {
        const value = key in draft ? draft[key] : fallback(field);
        const id = `setting-${record.id}-${key}`;

        return (
          <div className="setting" key={key} data-type={field.type}>
            {field.type === "boolean" ? (
              <label className="setting-toggle" htmlFor={id}>
                <input
                  id={id}
                  type="checkbox"
                  checked={value === true}
                  onChange={(event) => update(key, event.target.checked, false)}
                />
                <span className="setting-label">{field.label}</span>
              </label>
            ) : (
              <>
                <label className="setting-label" htmlFor={id}>
                  {field.label}
                </label>
                {field.type === "select" ? (
                  <select
                    id={id}
                    value={typeof value === "string" ? value : ""}
                    onChange={(event) => update(key, event.target.value, false)}
                  >
                    {field.options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label ?? option.value}
                      </option>
                    ))}
                  </select>
                ) : field.type === "number" ? (
                  <input
                    id={id}
                    type="number"
                    value={typeof value === "number" ? value : ""}
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    onChange={(event) =>
                      update(
                        key,
                        event.target.value === "" ? undefined : Number(event.target.value),
                        true,
                      )
                    }
                  />
                ) : (
                  <input
                    id={id}
                    type="text"
                    value={typeof value === "string" ? value : ""}
                    placeholder={field.placeholder ?? String(field.default ?? "")}
                    onChange={(event) => update(key, event.target.value, true)}
                  />
                )}
              </>
            )}
            {field.description ? (
              <p className="setting-description muted">{field.description}</p>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
