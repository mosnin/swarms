"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";

import {
  Add,
  Bot,
  ChevronLeft,
  Clock,
  Dashboard,
  DataBarVertical,
  Dismiss,
  DocumentText,
  Folder,
  Key,
  List,
  Navigation,
  Network,
  Payment,
  People,
  PeopleTeam,
  PlugConnected,
  Shield,
  ShieldCheckmark,
  Star,
  Wallet,
} from "@/components/jiggicons";
import type { JiggiconComponent } from "jiggicons-react";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ */
/* Icons: Jiggicons at 18px in currentColor; solid marks the active row. */
/* ------------------------------------------------------------------ */
type IconProps = { className?: string; variant?: "outline" | "solid" };
const icon = (Glyph: JiggiconComponent) =>
  function NavIcon({ className, variant }: IconProps) {
    return <Glyph variant={variant} className={cn("h-[18px] w-[18px] shrink-0", className)} />;
  };

const Icons = {
  overview: icon(Dashboard),
  spawn: icon(Add),
  hostedAgents: icon(Bot),
  jobs: icon(List),
  swarms: icon(Network),
  approvals: icon(ShieldCheckmark),
  connectors: icon(PlugConnected),
  usage: icon(DataBarVertical),
  payments: icon(Payment),
  audit: icon(DocumentText),
  budgets: icon(Wallet),
  policies: icon(Shield),
  keys: icon(Key),
  members: icon(People),
  simulations: icon(PeopleTeam),
  schedules: icon(Clock),
  evaluations: icon(Star),
  artifacts: icon(Folder),
  plus: icon(Add),
  menu: icon(Navigation),
  close: icon(Dismiss),
  chevron: icon(ChevronLeft),
};

type NavItem = { href: string; label: string; icon: (p: IconProps) => React.ReactNode };
const GROUPS: { title: string; tree?: boolean; items: NavItem[] }[] = [
  {
    title: "Workspace",
    items: [
      { href: "/dashboard", label: "Overview", icon: Icons.overview },
      { href: "/agents", label: "Hosted agents", icon: Icons.hostedAgents },
      { href: "/jobs", label: "Agent runs", icon: Icons.jobs },
      { href: "/swarms", label: "Swarms", icon: Icons.swarms },
      { href: "/simulations", label: "Simulations", icon: Icons.simulations },
      { href: "/schedules", label: "Schedules", icon: Icons.schedules },
    ],
  },
  {
    title: "Operate",
    items: [
      { href: "/approvals", label: "Approvals", icon: Icons.approvals },
      { href: "/evaluations", label: "Evaluations", icon: Icons.evaluations },
      { href: "/artifacts", label: "Artifacts", icon: Icons.artifacts },
      { href: "/connectors", label: "Connectors", icon: Icons.connectors },
      { href: "/usage", label: "Usage & spend", icon: Icons.usage },
      { href: "/payments", label: "Payments", icon: Icons.payments },
      { href: "/audit", label: "Audit", icon: Icons.audit },
    ],
  },
  {
    title: "Settings",
    tree: true,
    items: [
      { href: "/settings/budgets", label: "Budgets", icon: Icons.budgets },
      { href: "/settings/policies", label: "Policies", icon: Icons.policies },
      { href: "/settings/api-keys", label: "API Keys", icon: Icons.keys },
      { href: "/settings/members", label: "Members", icon: Icons.members },
    ],
  },
];

const STORAGE_KEY = "swarms:sidebar:collapsed";

export function Sidebar() {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    try {
      setCollapsed(localStorage.getItem(STORAGE_KEY) === "1");
    } catch {
      /* ignore */
    }
  }, []);

  // Close the mobile drawer on navigation.
  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  const toggleCollapse = () =>
    setCollapsed((c) => {
      const next = !c;
      try {
        localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });

  const isActive = (href: string) =>
    pathname === href || (href !== "/dashboard" && pathname.startsWith(href + "/"));

  const railHidden = collapsed; // desktop icon-rail

  return (
    <>
      {/* Mobile top bar */}
      <div className="flex items-center gap-3 border-b bg-background px-4 py-2.5 lg:hidden">
        <button
          type="button"
          onClick={() => setMobileOpen(true)}
          aria-label="Open menu"
          className="grid h-9 w-9 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted active:scale-95"
        >
          <Icons.menu className="h-5 w-5" />
        </button>
        <Link href="/dashboard" className="flex items-center gap-2 font-semibold tracking-tight">
          <Brand />
          Swarms
        </Link>
      </div>

      {/* Mobile backdrop */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/40 backdrop-blur-sm lg:hidden"
          onClick={() => setMobileOpen(false)}
          aria-hidden
        />
      )}

      <aside
        data-collapsed={railHidden}
        className={cn(
          "flex shrink-0 flex-col bg-background",
          // Mobile: off-canvas drawer.
          "fixed inset-y-0 left-0 z-40 w-[264px] border-r shadow-xl transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
          mobileOpen ? "translate-x-0" : "-translate-x-full",
          // Desktop: in-flow, collapsible, no drawer shadow.
          "lg:static lg:z-auto lg:translate-x-0 lg:border-r-0 lg:shadow-none lg:transition-[width]",
          railHidden ? "lg:w-[68px]" : "lg:w-[248px]",
        )}
      >
        {/* Brand row */}
        <div className="flex h-14 items-center gap-2 px-3">
          <Link
            href="/dashboard"
            className="flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 font-semibold tracking-tight"
          >
            <Brand />
            <span
              className={cn(
                "truncate text-[15px] transition-[opacity] duration-200",
                railHidden && "lg:pointer-events-none lg:opacity-0",
              )}
            >
              Swarms
            </span>
          </Link>
          <button
            type="button"
            onClick={() => setMobileOpen(false)}
            aria-label="Close menu"
            className="ml-auto grid h-8 w-8 place-items-center rounded-lg text-muted-foreground hover:bg-muted lg:hidden"
          >
            <Icons.close className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={toggleCollapse}
            aria-label={railHidden ? "Expand sidebar" : "Collapse sidebar"}
            className={cn(
              "ml-auto hidden h-8 w-8 place-items-center rounded-lg text-muted-foreground transition-all hover:bg-muted active:scale-90 lg:grid",
              railHidden && "lg:absolute lg:left-1/2 lg:top-14 lg:-translate-x-1/2",
            )}
          >
            <Icons.chevron
              className={cn(
                "h-4 w-4 transition-transform duration-200",
                railHidden && "rotate-180",
              )}
            />
          </button>
        </div>

        {/* Primary action */}
        <div className="px-3 pb-1 pt-1">
          <Link
            href="/spawn"
            className={cn(
              "flex h-9 items-center justify-center gap-1.5 rounded-lg border bg-background text-sm font-medium shadow-sm transition-all hover:bg-muted active:scale-[0.98]",
              railHidden && "lg:px-0",
            )}
          >
            <Icons.plus className="h-4 w-4" />
            <span className={cn(railHidden && "lg:hidden")}>Spawn agent</span>
          </Link>
        </div>

        {/* Navigation */}
        <nav className="flex-1 overflow-y-auto overflow-x-hidden px-2.5 py-2">
          {GROUPS.map((group, gi) => (
            <div key={group.title} className={cn(gi > 0 && "mt-4")}>
              <div className="h-5 px-2">
                <span
                  className={cn(
                    "text-[11px] font-medium uppercase tracking-wider text-muted-foreground/70 transition-opacity duration-150",
                    railHidden && "lg:opacity-0",
                  )}
                >
                  {group.title}
                </span>
              </div>

              <ul
                className={cn(
                  "mt-0.5 space-y-0.5",
                  group.tree && !railHidden && "lg:relative lg:ml-3 lg:border-l lg:pl-2",
                )}
              >
                {group.items.map((item) => {
                  const active = mounted && isActive(item.href);
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        title={railHidden ? item.label : undefined}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "group relative flex items-center gap-3 rounded-lg px-2 py-[7px] text-sm transition-colors duration-150",
                          railHidden && "lg:justify-center",
                          active
                            ? "bg-muted font-medium text-foreground"
                            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                        )}
                      >
                        <span className="transition-transform duration-150 group-hover:scale-110 motion-reduce:transition-none">
                          {item.icon({
                            className: cn(
                              "h-[17px] w-[17px]",
                              active ? "text-foreground" : "text-muted-foreground",
                            ),
                            variant: active ? "solid" : "outline",
                          })}
                        </span>
                        <span className={cn("truncate", railHidden && "lg:hidden")}>
                          {item.label}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>
      </aside>
    </>
  );
}

/** The swarm brand mark (dispersing-hexagons icon). */
function Brand() {
  return (
    <Image
      src="/logo-mark.png"
      alt=""
      width={512}
      height={512}
      className="-my-1 h-8 w-8 shrink-0"
      priority
    />
  );
}
