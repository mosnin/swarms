"use client";

import { Search } from "@/components/jiggicons";

/**
 * Looks exactly like the dashboard search input but is a button: clicking it
 * opens the command palette via the `swarms:open-palette` window event (the
 * palette also opens on Cmd+K / "/").
 */
export function SearchTrigger() {
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new CustomEvent("swarms:open-palette"))}
      className="relative block h-11 w-full rounded-xl border bg-background pl-10 pr-12 text-left text-sm text-muted-foreground shadow-sm outline-none transition-colors hover:border-foreground/20 focus-visible:border-foreground/20"
    >
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      Search runs, swarms, connectors…
      <kbd className="absolute right-3 top-1/2 -translate-y-1/2 rounded-md border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
        /
      </kbd>
    </button>
  );
}
