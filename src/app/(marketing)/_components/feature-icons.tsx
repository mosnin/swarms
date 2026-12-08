import type { JiggiconComponent } from "jiggicons-react";

import {
  Bot,
  Clock,
  Code,
  Database,
  DocumentText,
  Gauge,
  ArrowTrending,
  Network,
  PeopleTeam,
  Rocket,
  Search,
  ShieldCheckmark,
} from "@/components/jiggicons";

/**
 * Icons for features and use cases, keyed by site-map slug so the mega menu,
 * feature pages, and footers all pull the same Jiggicon.
 */
export function FeatureIcon({ slug, className }: { slug: string; className?: string }) {
  const Glyph = ICONS[slug] ?? ICONS.spawn!;
  return <Glyph className={className ?? "h-5 w-5"} />;
}

const ICONS: Record<string, JiggiconComponent> = {
  spawn: Rocket,
  swarms: Network,
  "hosted-agents": Bot,
  budgets: Gauge,
  governance: ShieldCheckmark,
  automation: Clock,
  // Use cases.
  research: Search,
  content: DocumentText,
  data: Database,
  engineering: Code,
  simulations: PeopleTeam,
  operations: ArrowTrending,
};
