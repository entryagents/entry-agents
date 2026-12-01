"use client";

import { Loader2, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { lookupAdminUsers } from "@/lib/admin/actions";
import { getPlanDefinition } from "@/lib/billing/plans";
import type { AdminUserLookupRow } from "@/lib/db/admin-directory";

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

  function jumpToUser(userId: string) {
    setOpen(false);
    setQuery("");
    setResults([]);
    router.push(`/settings/admin/users/${userId}`);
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
          if (e.key === "Enter" && results.length > 0 && results[0]) {
            e.preventDefault();
            jumpToUser(results[0].id);
          }
        }}
        placeholder="Jump to user…"
        aria-label="Jump to user"
        className="h-8 w-full rounded-lg border border-border/80 bg-background pr-12 pl-8 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <kbd className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
        ⌘K
      </kbd>

      {open && query.trim().length >= 2 && (
        <div className="absolute right-0 z-50 mt-1.5 w-full min-w-[260px] overflow-hidden rounded-lg border border-border bg-popover shadow-md">
          {loading ? (
            <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} />
              Searching users
            </div>
          ) : results.length === 0 ? (
            <div className="px-3 py-3 text-xs text-muted-foreground">
              No matching users
            </div>
          ) : (
            <ul className="divide-y divide-border/60">
              {results.map((u) => (
                <li key={u.id}>
                  <button
                    type="button"
                    onClick={() => jumpToUser(u.id)}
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
    </div>
  );
}
