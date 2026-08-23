"use client";

import { BlockNoteContext } from "@blocknote/react";
import { useMemo } from "react";

import { KernelProvider, Wrappers } from "@/kernel";

import Shell from "./Shell";

export default function HarnessApp() {
  // The core ships a light palette, so it pins BlockNote to light too —
  // otherwise the editor would follow the OS while the chrome around it did
  // not. This sits *outside* the plugin wrappers on purpose: the dark-mode
  // plugin provides its own BlockNoteContext further in, and the nearest
  // provider wins, so a plugin can override this baseline but nothing breaks
  // when no theme plugin is loaded.
  const baseline = useMemo(() => ({ colorSchemePreference: "light" as const }), []);

  return (
    <KernelProvider
      fallback={
        <div className="booting">
          <span className="spinner" />
          Booting kernel…
        </div>
      }
    >
      <BlockNoteContext.Provider value={baseline}>
        <Wrappers>
          <Shell />
        </Wrappers>
      </BlockNoteContext.Provider>
    </KernelProvider>
  );
}
