"use client";

import { ArrowUpRight, Loader2, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { lookupAdminUsers } from "@/lib/admin/actions";
import { getPlanDefinition } from "@/lib/billing/plans";
import type { AdminUserLookupRow } from "@/lib/db/admin-directory";

interface QuickRoute {
  label: string;
  hint: string;
  href: string;
  keywords: string;
}

const ADMIN_ROUTES: QuickRoute[] = [
  {
    label: "Overview",
    hint: "KPIs, signups & usage",
    href: "/settings/admin",
    keywords: "overview home dashboard kpi signups",
  },
  {
    label: "Live feed",
    hint: "Real-time platform activity",
    href: "/settings/admin?section=feed",
    keywords: "live feed stream events realtime",
  },
  {
    label: "Traffic & pages",
    hint: "RUM Web Vitals, online visitors & routes",
    href: "/settings/admin?section=traffic",
    keywords: "traffic pages rum vitals lcp cls ttfb online visitors",
  },
  {
    label: "Audience & geo",
    hint: "Countries, devices & cohorts",
    href: "/settings/admin?section=audience",
    keywords: "audience geo countries devices retention cohorts",
  },
  {
    label: "Errors & economics",
    hint: "Margins, MRR vs cost & error taxonomy",
    href: "/settings/admin?section=errors",
    keywords: "errors economics margin mrr cost revenue",
  },
  {
    label: "Auth, billing & ops",
    hint: "Security audit, IP clusters & auth",
    href: "/settings/admin?section=ops",
    keywords: "auth security audit ip sessions billing ops",
  },
  {
    label: "Systems & Postgres",
    hint: "Database storage, emails & webhooks",
    href: "/settings/admin?section=systems",
    keywords: "systems postgres database tables emails webhooks diagnostics",
  },
  {
    label: "Plugins & adoption",
    hint: "Feature opt-ins, compaction & repos",
    href: "/settings/admin?section=plugins",
    keywords: "plugins adoption compaction repos vercel teams",
  },
  {
    label: "Chats & runs",
    hint: "Conversations, sandboxes & transcripts",
    href: "/settings/admin/chats",
    keywords: "chats runs sandboxes transcripts workflows",
  },
  {
    label: "Subscriptions & ledger",
    hint: "Subscribers, credits & global ledger",
    href: "/settings/admin/subscriptions",
    keywords: "subscriptions billing credits ledger plans",
  },
  {
    label: "AI Gateway",
    hint: "Latency, cache hits & upstream health",
    href: "/settings/admin/gateway",
    keywords: "gateway latency cache upstream models routes",
  },
  {
    label: "Models & benchmarks",
    hint: "Catalog pricing, toggles & pass rates",
    href: "/settings/admin/models",
    keywords: "models benchmarks pricing catalog",
  },
  {
    label: "Feedback",
    hint: "User ratings & sentiment breakdown",
    href: "/settings/admin/feedback",
    keywords: "feedback sentiment ratings",
  },
];

export function AdminQuickJump() {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<AdminUserLookupRow[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        inputRef.current?.focus();
        setOpen(true);
      } else if (event.key === "Escape") {
        setOpen(false);
        inputRef.current?.blur();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const onClickOutside = (event: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setResults([]);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      lookupAdminUsers(trimmed)
        .then((rows) => {
          if (!cancelled) setResults(rows.slice(0, 6));
        })
        .catch(() => {
          if (!cancelled) setResults([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query]);

  const matchingRoutes = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ADMIN_ROUTES.slice(0, 6);
    return ADMIN_ROUTES.filter(
      (r) =>
        r.label.toLowerCase().includes(q) ||
        r.hint.toLowerCase().includes(q) ||
        r.keywords.includes(q),
    ).slice(0, 5);
  }, [query]);

  function jumpTo(href: string) {
    setOpen(false);
    setQuery("");
    setResults([]);
    router.push(href);
  }

  return (
    <div ref={containerRef} className="relative w-full sm:w-64">
      <Search
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
        strokeWidth={1.5}
      />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            if (results.length > 0 && results[0]) {
              e.preventDefault();
              jumpTo(`/settings/admin/users/${results[0].id}`);
            } else if (matchingRoutes.length > 0 && matchingRoutes[0]) {
              e.preventDefault();
              jumpTo(matchingRoutes[0].href);
            }
          }
        }}
        placeholder="Jump to user or page…"
        aria-label="Jump to user or admin page"
        className="h-8 w-full rounded-lg border border-border/80 bg-background pr-12 pl-8 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <kbd className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
        ⌘K
      </kbd>

      {open && (
        <div className="absolute right-0 z-50 mt-1.5 w-full min-w-[280px] overflow-hidden rounded-lg border border-border bg-popover shadow-md">
          {query.trim().length >= 2 && (
            <div className="border-b border-border/60">
              <div className="bg-muted/30 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
                Users
              </div>
              {loading ? (
                <div className="flex items-center gap-2 px-3 py-2.5 text-xs text-muted-foreground">
                  <Loader2
                    className="size-3.5 animate-spin"
                    strokeWidth={1.5}
                  />
                  Searching users
                </div>
              ) : results.length === 0 ? (
                <div className="px-3 py-2.5 text-xs text-muted-foreground">
                  No matching users
                </div>
              ) : (
                <ul className="divide-y divide-border/60">
                  {results.map((u) => (
                    <li key={u.id}>
                      <button
                        type="button"
                        onClick={() => jumpTo(`/settings/admin/users/${u.id}`)}
                        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors duration-150 hover:bg-muted/50"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-medium text-foreground">
                            {u.name ?? u.username}
                          </p>
                          <p className="truncate text-muted-foreground">
                            {u.email ?? `@${u.username}`}
                          </p>
                        </div>
                        <span className="shrink-0 rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {getPlanDefinition(u.plan).name}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {matchingRoutes.length > 0 && (
            <div>
              <div className="bg-muted/30 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
                Admin pages
              </div>
              <ul className="divide-y divide-border/60">
                {matchingRoutes.map((route) => (
                  <li key={route.href}>
                    <button
                      type="button"
                      onClick={() => jumpTo(route.href)}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors duration-150 hover:bg-muted/50"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium text-foreground">
                          {route.label}
                        </p>
                        <p className="truncate text-[11px] text-muted-foreground">
                          {route.hint}
                        </p>
                      </div>
                      <ArrowUpRight
                        className="size-3.5 shrink-0 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
