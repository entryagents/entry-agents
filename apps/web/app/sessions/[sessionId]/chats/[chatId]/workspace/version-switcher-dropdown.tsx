"use client";

import { Check, ChevronDown, History } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface VersionSwitcherItem {
  versionNumber: number;
  files: Set<string>;
}

export function VersionSwitcherDropdown({
  versions,
  selectedVersionNumber,
  totalFilesCount,
  onSelect,
}: {
  versions: readonly VersionSwitcherItem[];
  selectedVersionNumber: number | null;
  totalFilesCount: number;
  onSelect: (version: number | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const activeEntry =
    selectedVersionNumber === null
      ? null
      : (versions.find((v) => v.versionNumber === selectedVersionNumber) ??
        null);

  const activeFileCount = activeEntry
    ? activeEntry.files.size
    : totalFilesCount;
  const fileCountLabel =
    activeFileCount === 1 ? "1 file" : `${activeFileCount} files`;

  return (
    <div
      ref={containerRef}
      className="relative flex h-10 shrink-0 items-center justify-between border-b border-border/60 bg-background px-3"
    >
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="inline-flex h-7 items-center gap-2 rounded-lg border border-border/80 bg-card px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted/60"
      >
        <History
          className="size-3.5 shrink-0 text-muted-foreground"
          strokeWidth={1.6}
          aria-hidden="true"
        />
        {activeEntry ? (
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <span
              className="size-1.5 rounded-full bg-emerald-500"
              aria-hidden="true"
            />
            <span>Version {activeEntry.versionNumber}</span>
          </span>
        ) : (
          <span>All changes</span>
        )}
        <span className="text-[11px] font-normal text-muted-foreground tabular-nums">
          · {fileCountLabel}
        </span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
            open && "rotate-180",
          )}
          strokeWidth={1.6}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <div
          role="listbox"
          aria-label="Select version"
          className="absolute left-3 top-[calc(100%-2px)] z-50 w-56 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-lg"
        >
          <button
            type="button"
            role="option"
            aria-selected={activeEntry === null}
            onClick={() => {
              onSelect(null);
              setOpen(false);
            }}
            className={cn(
              "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
              activeEntry === null
                ? "bg-muted font-medium text-foreground"
                : "text-foreground/85 hover:bg-muted/60",
            )}
          >
            <span className="flex items-center gap-2">
              <span>All changes</span>
              <span className="text-[11px] text-muted-foreground tabular-nums">
                {totalFilesCount}
              </span>
            </span>
            {activeEntry === null ? (
              <Check
                className="size-3.5 shrink-0 text-foreground"
                strokeWidth={1.8}
              />
            ) : null}
          </button>

          <div className="my-1 h-px bg-border/60" />

          <div className="max-h-56 overflow-y-auto">
            {[...versions].toReversed().map((ver) => {
              const isSelected =
                activeEntry?.versionNumber === ver.versionNumber;
              const count = ver.files.size;
              return (
                <button
                  key={ver.versionNumber}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => {
                    onSelect(ver.versionNumber);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                    isSelected
                      ? "bg-muted font-medium text-foreground"
                      : "text-foreground/85 hover:bg-muted/60",
                  )}
                >
                  <span className="flex items-center gap-2 tabular-nums">
                    <span
                      className="size-1.5 rounded-full bg-emerald-500"
                      aria-hidden="true"
                    />
                    <span>Version {ver.versionNumber}</span>
                    <span className="text-[11px] text-muted-foreground">
                      · {count === 1 ? "1 file" : `${count} files`}
                    </span>
                  </span>
                  {isSelected ? (
                    <Check
                      className="size-3.5 shrink-0 text-foreground"
                      strokeWidth={1.8}
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
