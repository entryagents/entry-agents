"use client";

import { History } from "lucide-react";
import type { ReactNode } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export interface VersionSwitcherItem {
  versionNumber: number;
  files: Set<string>;
}

const ALL_CHANGES = "all";

function fileCountLabel(count: number) {
  return count === 1 ? "1 file" : `${count} files`;
}

export function VersionSwitcherDropdown({
  versions,
  selectedVersionNumber,
  totalFilesCount,
  onSelect,
  statusSlot,
}: {
  versions: readonly VersionSwitcherItem[];
  selectedVersionNumber: number | null;
  totalFilesCount: number;
  onSelect: (version: number | null) => void;
  statusSlot?: ReactNode;
}) {
  const activeEntry = versions.find(
    (v) => v.versionNumber === selectedVersionNumber,
  );
  const value = activeEntry ? String(activeEntry.versionNumber) : ALL_CHANGES;
  const activeLabel = activeEntry
    ? `Version ${activeEntry.versionNumber}`
    : "All changes";
  const count = activeEntry?.files.size ?? totalFilesCount;

  return (
    <div className="version-select-bar flex min-h-8 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-2 py-0.5">
      <Select
        value={value}
        onValueChange={(next) =>
          onSelect(next === ALL_CHANGES ? null : Number(next))
        }
      >
        <SelectTrigger
          aria-label={`Select changes version: ${activeLabel}, ${fileCountLabel(count)}`}
          className={`version-select-trigger min-w-0 shrink-0 ${statusSlot ? "max-w-[60%]" : "max-w-full"} gap-1.5 rounded-md border-border/60 bg-transparent px-2 text-[11px] font-medium shadow-none`}
          size="sm"
        >
          <History
            className="size-3.5 shrink-0"
            strokeWidth={1.6}
            aria-hidden="true"
          />
          <SelectValue className="min-w-0">
            <span className="min-w-0 truncate">
              {activeEntry ? `v${activeEntry.versionNumber}` : "All changes"}
            </span>
            <span className="shrink-0 text-[11px] font-normal text-muted-foreground tabular-nums">
              · {fileCountLabel(count)}
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          position="popper"
          align="start"
          sideOffset={4}
          className="version-select-menu w-56 max-w-[calc(100vw-1.5rem)] rounded-xl p-1"
        >
          <SelectItem value={ALL_CHANGES} className="min-h-7 py-1 text-xs">
            <span>All changes</span>
            <span className="text-muted-foreground tabular-nums">
              · {fileCountLabel(totalFilesCount)}
            </span>
          </SelectItem>
          {[...versions].toReversed().map((version) => (
            <SelectItem
              key={version.versionNumber}
              value={String(version.versionNumber)}
              className="min-h-7 py-1 text-xs"
            >
              <span>Version {version.versionNumber}</span>
              <span className="text-muted-foreground tabular-nums">
                · {fileCountLabel(version.files.size)}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {statusSlot}
    </div>
  );
}
