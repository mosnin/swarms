import type { OrbState } from "@/components/agent-orb/palette";

/**
 * The orb's state from a hosted agent's record: an active agent is idle until a
 * wake is actually running, a paused one is paused, a suspended one is offline.
 */
export function orbState(status: string, waking = false): OrbState {
  if (status === "paused") return "paused";
  if (status !== "active") return "offline";
  return waking ? "working" : "idle";
}
