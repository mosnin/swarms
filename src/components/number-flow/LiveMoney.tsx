"use client";

import { LiveNumber } from "@/components/number-flow/LiveNumber";
import { displayAmount, type Money } from "@/lib/money";

/** A money amount that rolls to its new value while someone watches it (a run's cost ticking up). */
export function LiveMoney({ money, className }: { money: Money; className?: string }) {
  return (
    <LiveNumber
      value={displayAmount(money)}
      format={{ style: "currency", currency: money.currency }}
      locales="en-US"
      className={className}
    />
  );
}
