"use client";

import { Menu, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { isImeComposing } from "@/lib/ime-keyboard";
import { Button } from "@/components/ui/button";
import { UserAvatarDropdown } from "@/components/user-avatar-dropdown";
import { useSession } from "@/hooks/use-session";
import { Logo } from "./logo";

const NAV_LINKS = [
  { href: "/guide", label: "Guide" },
  { href: "/compare", label: "Compare" },
  { href: "/model", label: "Models" },
  { href: "/pricing", label: "Pricing" },
] as const;

export function LandingNav({
  showSignIn = true,
}: {
  readonly showSignIn?: boolean;
}) {
  const pathname = usePathname();
  const [scrolled, setScrolled] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const { isAuthenticated, loading } = useSession();
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  const signInHref =
    pathname && pathname !== "/" && pathname !== "/login"
      ? `/login?next=${encodeURIComponent(pathname)}`
      : "/login";

  useEffect(() => {
    const handle = () => setScrolled(window.scrollY > 16);
    handle();
    window.addEventListener("scroll", handle, { passive: true });
    return () => window.removeEventListener("scroll", handle);
  }, []);

  return (
    <nav
      aria-label="Primary navigation"
      onKeyDown={(event) => {
        if (
          !mobileMenuOpen ||
          event.defaultPrevented ||
          event.key !== "Escape" ||
          isImeComposing(event.nativeEvent)
        )
          return;
        event.preventDefault();
        setMobileMenuOpen(false);
        menuButtonRef.current?.focus();
      }}
      className={`fixed left-0 right-0 top-0 z-50 border-b transition-[border-color,background-color] duration-150 ${
        scrolled || mobileMenuOpen
          ? "border-(--l-border) bg-(--l-bg)/90 backdrop-blur-md"
          : "border-transparent bg-transparent"
      }`}
    >
      <div className="mx-auto flex h-14 max-w-[1280px] items-center justify-between px-4 sm:h-16 sm:px-6 lg:px-10">
        <div className="flex items-center gap-8">
          <Link
            href="/"
            className="inline-flex items-center text-(--l-fg) transition-opacity duration-150 hover:opacity-85"
          >
            <Logo className="h-5" />
          </Link>

          <div className="hidden items-center gap-6 text-sm text-(--l-fg-2) md:flex">
            {NAV_LINKS.map((link) => {
              const active = pathname === link.href;
              return (
                <Link
                  key={link.href}
                  href={link.href}
                  aria-current={active ? "page" : undefined}
                  className={`transition-colors duration-150 ${
                    active ? "font-medium text-(--l-fg)" : "hover:text-(--l-fg)"
                  }`}
                >
                  {link.label}
                </Link>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {!loading && isAuthenticated ? (
            <>
              <Button asChild size="sm" variant="ghost">
                <Link href="/chats">Open Entry</Link>
              </Button>
              <UserAvatarDropdown />
            </>
          ) : (
            showSignIn && (
              <Link
                href={signInHref}
                className="inline-flex h-8 items-center rounded-lg border border-(--l-border) bg-(--l-surface)/80 px-3 text-xs font-medium text-(--l-fg) backdrop-blur-sm transition-[border-color,background-color,transform] duration-150 hover:border-(--l-fg-4) hover:bg-(--l-surface) active:scale-[0.98]"
              >
                Sign in
              </Link>
            )
          )}

          <button
            type="button"
            aria-label={mobileMenuOpen ? "Close menu" : "Open menu"}
            ref={menuButtonRef}
            aria-expanded={mobileMenuOpen}
            aria-controls={mobileMenuOpen ? "landing-mobile-menu" : undefined}
            onClick={() => setMobileMenuOpen((prev) => !prev)}
            className="inline-flex size-8 cursor-pointer items-center justify-center rounded-lg border border-(--l-border) bg-(--l-surface)/80 text-(--l-fg-2) backdrop-blur-sm transition-colors hover:text-(--l-fg) md:hidden"
          >
            {mobileMenuOpen ? (
              <X className="size-4" strokeWidth={1.5} />
            ) : (
              <Menu className="size-4" strokeWidth={1.5} />
            )}
          </button>
        </div>
      </div>

      {mobileMenuOpen && (
        <div
          id="landing-mobile-menu"
          className="border-t border-(--l-border) bg-(--l-bg) px-4 py-3 md:hidden"
        >
          <div className="flex flex-col gap-1">
            {NAV_LINKS.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                aria-current={pathname === link.href ? "page" : undefined}
                onClick={() => setMobileMenuOpen(false)}
                className="rounded-lg px-3 py-2 text-sm text-(--l-fg-2) transition-colors hover:bg-(--l-surface-3) hover:text-(--l-fg)"
              >
                {link.label}
              </Link>
            ))}
            {showSignIn && !loading && !isAuthenticated && (
              <Link
                href={signInHref}
                onClick={() => setMobileMenuOpen(false)}
                className="mt-1 inline-flex h-9 items-center justify-center rounded-lg bg-(--l-btn-bg) px-4 text-sm font-medium text-(--l-btn-fg)"
              >
                Sign in to Entry
              </Link>
            )}
          </div>
        </div>
      )}
    </nav>
  );
}
