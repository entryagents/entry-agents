"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

type SettingsSectionTab = {
  href: string;
  label: string;
  count?: string | null;
};

/** Compact subnavigation for grouped settings pages. Counts are optional
 * evidence, not a fallback zero; all links stay visible and keyboard usable. */
export function SettingsSectionHeader({
  title,
  description,
  navigationLabel,
  tabs,
}: {
  readonly title: string;
  readonly description: string;
  readonly navigationLabel: string;
  readonly tabs: readonly SettingsSectionTab[];
}) {
  const pathname = usePathname();
  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
          {description}
        </p>
      </div>
      <nav
        aria-label={navigationLabel}
        className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/70"
      >
        {tabs.map((tab) => {
          const active =
            pathname === tab.href || pathname.startsWith(`${tab.href}/`);
          return (
            <Link
              key={tab.href}
              href={tab.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "inline-flex min-h-8 items-center gap-1 border-b-2 px-0.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                active
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <span>{tab.label}</span>
              {tab.count !== null && tab.count !== undefined ? (
                <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                  {tab.count}
                </span>
              ) : null}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
