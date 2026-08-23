"use client";

import { useEffect, useMemo, useState } from "react";

import { useCtx, useRegistry } from "@/kernel";

export default function CommandPalette({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const ctx = useCtx();
  const commands = useRegistry(ctx.commands.commands);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const visible = commands.filter((command) => !command.hidden);
    return needle
      ? visible.filter((command) => command.title.toLowerCase().includes(needle))
      : visible;
  }, [commands, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setIndex(0);
    }
  }, [open]);

  if (!open) {
    return null;
  }

  const run = (id: string) => {
    onClose();
    void ctx.commands.run(id).catch((error: unknown) => {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    });
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="palette" onClick={(event) => event.stopPropagation()}>
        <input
          autoFocus
          className="palette-input"
          placeholder="Run a command…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setIndex((current) => Math.min(current + 1, matches.length - 1));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setIndex((current) => Math.max(current - 1, 0));
            } else if (event.key === "Enter" && matches[index]) {
              event.preventDefault();
              run(matches[index].id);
            } else if (event.key === "Escape") {
              onClose();
            }
          }}
        />

        <ul className="palette-list">
          {matches.length === 0 ? (
            <li className="muted palette-empty">
              No commands. Plugins register them with <code>ctx.commands.register()</code>.
            </li>
          ) : (
            matches.map((command, position) => (
              <li key={command.id}>
                <button
                  className="palette-item"
                  data-active={position === index}
                  onMouseEnter={() => setIndex(position)}
                  onClick={() => run(command.id)}
                >
                  <span>{command.title}</span>
                  {command.keybinding ? (
                    <kbd>{command.keybinding}</kbd>
                  ) : null}
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}
