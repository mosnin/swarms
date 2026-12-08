import Link from "next/link";

import {
  Add,
  CurrencyDollar,
  DocumentText,
  List,
  Play,
  ShieldCheckmark,
} from "@/components/jiggicons";
import { SearchTrigger } from "@/app/(dashboard)/_components/search-trigger";
import { SignInNotice } from "@/app/(dashboard)/_components/sign-in-notice";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { StatTile } from "@/components/ui/stat-tile";
import { format } from "@/lib/money";
import { tryCurrentContext } from "@/modules/identity/current";
import { getOrganization } from "@/modules/identity/service";
import { overviewMetrics } from "@/modules/dashboard/reads";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const ctx = await tryCurrentContext();
  if (!ctx) return <SignInNotice />;

  const [org, metrics] = await Promise.all([getOrganization(ctx), overviewMetrics(ctx)]);

  return (
    <div className="space-y-6">
      {/* Search — opens the command palette */}
      <SearchTrigger />

      {/* Heading */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Here&apos;s what&apos;s happening
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {org.name} <span className="text-muted-foreground/60">({org.slug})</span> · on-demand
            agent labor
          </p>
        </div>
        <Link href="/spawn">
          <Button>
            <Add className="h-4 w-4" />
            Spawn an agent
          </Button>
        </Link>
      </div>

      {/* Stat cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile
          tone="blue"
          icon=<List className="h-4 w-4" animate="none" />
          label="Agent runs"
          value={metrics.totalJobs}
          footer={`${metrics.succeededJobs} succeeded · ${metrics.failedJobs} failed`}
        />
        <StatTile
          tone="orange"
          icon=<Play className="h-4 w-4" animate="none" />
          label="Running now"
          value={metrics.queuedJobs}
          footer="queued + in flight"
        />
        <StatTile
          tone="green"
          icon=<CurrencyDollar className="h-4 w-4" animate="none" />
          label="GPU spend · month"
          value={format({ amountMinor: metrics.spendThisMonthMinor, currency: "USD" })}
          footer="current billing period"
        />
        <StatTile
          tone="violet"
          icon=<ShieldCheckmark className="h-4 w-4" animate="none" />
          label="Pending approvals"
          value={metrics.pendingApprovals}
          footer="awaiting review"
        />
      </div>

      {/* Recent activity */}
      <Card>
        <div className="flex items-center gap-2.5 border-b px-4 py-3">
          <span className="grid h-7 w-7 place-items-center rounded-lg bg-slate-700 text-white">
            <DocumentText className="h-4 w-4" animate="none" />
          </span>
          <h2 className="text-sm font-semibold">Recent activity</h2>
        </div>
        {metrics.recentAudit.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">
            No activity yet. Spawn your first agent to put it to work.
          </p>
        ) : (
          <ul className="divide-y">
            {metrics.recentAudit.map((e, i) => (
              <li key={i} className="flex items-center justify-between px-4 py-2.5 text-sm">
                <span className="font-mono text-xs">{e.action}</span>
                <span className="text-xs text-muted-foreground">
                  {e.resourceType} · {e.createdAt.toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
