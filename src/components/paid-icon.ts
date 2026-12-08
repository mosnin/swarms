import { createElement, forwardRef } from "react";
import type { JiggiconComponent, JiggiconHandle, JiggiconProps } from "jiggicons-react";

/**
 * Whether the icon build drew this icon. A build without a Jiggicons licence
 * key emits paid icons as placeholders carrying `jiggiconsPlaceholder`
 * (scripts/sync-jiggicons.mjs), so this reads the generated output and never
 * the key itself.
 */
export function isDrawn(Icon: JiggiconComponent): boolean {
  return !(Icon as unknown as { jiggiconsPlaceholder?: true }).jiggiconsPlaceholder;
}

/**
 * A paid Jiggicon that is part of a template's design but carries no meaning
 * of its own (a dropdown chevron, a button arrow, a list check). Licensed
 * builds draw it; unlicensed builds render nothing rather than a placeholder
 * box. The icon is decorative either way, so it stays hidden from assistive
 * technology and its control keeps the same name and state.
 */
export const PaidIcon = forwardRef<JiggiconHandle, JiggiconProps & { icon: JiggiconComponent }>(
  function PaidIcon({ icon: Icon, ...props }, ref) {
    return isDrawn(Icon) ? createElement(Icon, { ref, "aria-hidden": true, ...props }) : null;
  },
);
