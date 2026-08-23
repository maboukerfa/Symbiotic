"use client";

import type { Context } from "cordis";
import { useEffect, useState } from "react";

import { boot, shutdown } from "./context";
import { KernelContext } from "./react";

/**
 * Boots the kernel and provides it to the tree.
 *
 * Children do not render until the core services are mounted and the plugin
 * directory has been loaded once, so no component ever has to defend against a
 * half-built context. Boot is idempotent: React's development double-mount
 * builds a kernel, tears it down, and builds another, which is also the code
 * path a hot reload takes.
 */
export function KernelProvider({
  children,
  fallback = null,
}: {
  children: React.ReactNode;
  fallback?: React.ReactNode;
}): React.ReactNode {
  const [ctx, setCtx] = useState<Context | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let built: Context | null = null;

    void boot()
      .then((next) => {
        if (cancelled) {
          // Unmounted while booting — tear down rather than leaking the
          // plugin file-watch stream this kernel just opened.
          void shutdown(next);
          return;
        }
        built = next;
        // Handy when writing a plugin: inspect services and registries from
        // the console. Development only, and never read by app code.
        if (process.env.NODE_ENV !== "production") {
          (window as unknown as { __kernel?: Context }).__kernel = next;
        }
        setCtx(next);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      });

    return () => {
      cancelled = true;
      if (built) {
        void shutdown(built);
      }
      setCtx(null);
    };
  }, []);

  if (error) {
    return <div className="boot-error">Kernel failed to boot: {error}</div>;
  }

  if (!ctx) {
    return fallback;
  }

  return <KernelContext.Provider value={ctx}>{children}</KernelContext.Provider>;
}
