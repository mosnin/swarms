import type { JiggiconComponent } from "jiggicons-react";

import {
  Bell,
  Book,
  Bot,
  Clock,
  Emoji,
  Laptop,
  Lock,
  Megaphone,
  Money,
  PuzzlePiece,
  Receipt,
  Rocket,
} from "@/components/jiggicons";

/**
 * Icons for features and use cases, keyed by site-map slug so the mega menu,
 * feature pages, and footers all pull the same Jiggicon. Every one is from the
 * free set, so a build without a licence key draws the real icon, never a box.
 */
export function FeatureIcon({ slug, className }: { slug: string; className?: string }) {
  const Glyph = ICONS[slug] ?? ICONS.spawn!;
  return <Glyph className={className ?? "h-5 w-5"} />;
}

const ICONS: Record<string, JiggiconComponent> = {
  spawn: Rocket,
  swarms: PuzzlePiece,
  "hosted-agents": Bot,
  budgets: Money,
  governance: Lock,
  automation: Clock,
  // Use cases.
  research: Book,
  content: Megaphone,
  data: Receipt,
  engineering: Laptop,
  simulations: Emoji,
  operations: Bell,
};
