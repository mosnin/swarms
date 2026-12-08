"use client";

import { useEffect, useRef, useState } from "react";
import { useInView } from "motion/react";

import { LiveNumber } from "@/components/number-flow/LiveNumber";

/**
 * A number that rolls up from 0 to `value` once it scrolls into view. The roll
 * is NumberFlow's (the one number primitive, LiveNumber), so reduced motion
 * shows the value without the roll. `decimals` / `prefix` / `suffix` let the
 * same primitive render "16", "$0.02", "20%", etc.
 */
export function Counter({
  value,
  prefix = "",
  suffix = "",
  decimals = 0,
  className,
}: {
  value: number;
  prefix?: string;
  suffix?: string;
  decimals?: number;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, { once: true, margin: "-10% 0px -10% 0px" });
  const [shown, setShown] = useState(0);

  useEffect(() => {
    if (inView) setShown(value);
  }, [inView, value]);

  return (
    <span ref={ref} className={className}>
      <LiveNumber
        value={shown}
        prefix={prefix}
        format={{ minimumFractionDigits: decimals, maximumFractionDigits: decimals }}
      />
      {/* Plain text, not part of the rolling number, so " min" can still wrap
          in a narrow column the way it did before. */}
      {suffix}
    </span>
  );
}
