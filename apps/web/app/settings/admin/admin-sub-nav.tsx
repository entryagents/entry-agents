"use client";

import {
  Activity,
  Cpu,
  CreditCard,
  Gauge,
  ShieldAlert,
  TriangleAlert,
  Users,
  MessageSquare,
  Inbox,
  Server,
  Percent,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { useIdleRoutePrefetch } from "@/hooks/use-idle-route-prefetch";
import { cn } from "@/lib/utils";

const ADMIN_TABS = [
  {
    id: "overview",
    label: "Overview",
    href: "/settings/admin",
    icon: ShieldAlert,
  },
  {
    id: "deals",
    label: "Model deals",
    href: "/settings/admin/deals",
    icon: Percent,
  },
  {
    id: "sandboxes",
    label: "Sandboxes & costs",
    href: "/settings/admin/sandboxes",
    icon: Server,
  },
  {
    id: "workflows",
    label: "Workflows",
    href: "/settings/admin/workflows",
    icon: Activity,
  },
  {
    id: "automations",
    label: "Automations",
    href: "/settings/admin/automations",
    icon: Zap,
  },
  {
    id: "subscriptions",
    label: "Subscriptions",
    href: "/settings/admin/subscriptions",
    icon: CreditCard,
  },
  {
    id: "chats",
    label: "Chats & agents",
    href: "/settings/admin/chats",
    icon: MessageSquare,
  },
  {
    id: "feedback",
    label: "Feedback",
    href: "/settings/admin/feedback",
    icon: Inbox,
  },
  {
    id: "users",
    label: "Users",
    href: "/settings/admin/users",
    icon: Users,
  },
  {
    id: "models",
    label: "Models",
    href: "/settings/admin/models",
    icon: Cpu,
  },
  {
    id: "gateway",
    label: "Gateway",
    href: "/settings/admin/gateway",
    icon: Gauge,
  },
  {
    id: "danger",
    label: "Danger zone",
    href: "/settings/admin/danger",
    icon: TriangleAlert,
  },
] as const;

const ADMIN_TAB_HREFS = ADMIN_TABS.map((tab) => tab.href);

export function AdminSubNav() {
  const pathname = usePathname();
  const navRef = useRef<HTMLElement>(null);
  const prefetchRoute = useIdleRoutePrefetch(ADMIN_TAB_HREFS, { delayMs: 100 });

  // Bring the current route into the existing horizontal scroller, without
  // scrollIntoView (which can also move the page's vertical scroll container).
  useEffect(() => {
    const nav = navRef.current;
    const active = nav?.querySelector<HTMLAnchorElement>(
      'a[aria-current="page"]',
    );
    if (!nav || !active) return;
    const reveal = () => {
      const bounds = nav.getBoundingClientRect();
      const linkBounds = active.getBoundingClientRect();
      // Leave a few pixels for the border/focus outline and subpixel rounding.
      const innerLeft = bounds.left + nav.clientLeft;
      const left = innerLeft + 6;
      const right = innerLeft + nav.clientWidth - 6;
      if (linkBounds.left < left) nav.scrollLeft += linkBounds.left - left;
      else if (linkBounds.right > right)
        nav.scrollLeft += linkBounds.right - right;
    };
    reveal();
    const frame = requestAnimationFrame(reveal);
    const observer = new ResizeObserver(reveal);
    observer.observe(nav);
    observer.observe(active);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [pathname]);

  return (
    <nav
      ref={navRef}
      aria-label="Admin navigation"
      className="flex items-center gap-1 overflow-x-auto rounded-lg border border-border/80 bg-muted/20 p-1"
    >
      {ADMIN_TABS.map((tab) => {
        const isActive =
          tab.href === "/settings/admin"
            ? pathname === tab.href
            : pathname === tab.href || pathname.startsWith(`${tab.href}/`);
        return (
          <Link
            key={tab.id}
            href={tab.href}
            aria-current={isActive ? "page" : undefined}
            prefetch={false}
            onMouseEnter={() => prefetchRoute(tab.href)}
            onFocus={() => prefetchRoute(tab.href)}
            className={cn(
              "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors duration-150",
              isActive
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <tab.icon className="size-3.5" strokeWidth={1.5} />
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
