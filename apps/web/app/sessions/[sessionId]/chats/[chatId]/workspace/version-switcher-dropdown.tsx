"use client";

import { History } from "lucide-react";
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
}: {
  versions: readonly VersionSwitcherItem[];
  selectedVersionNumber: number | null;
  totalFilesCount: number;
  onSelect: (version: number | null) => void;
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
    <div className="flex min-h-10 shrink-0 items-center border-b border-border/60 bg-background px-3 py-1">
      <Select
        value={value}
        onValueChange={(next) =>
          onSelect(next === ALL_CHANGES ? null : Number(next))
        }
      >
        <SelectTrigger
          aria-label={`Select changes version: ${activeLabel}, ${fileCountLabel(count)}`}
          className="version-select-trigger h-8 max-w-full gap-2 rounded-lg border-border/80 bg-card px-2.5 text-xs font-medium"
          size="sm"
        >
          <History
            className="size-3.5 shrink-0"
            strokeWidth={1.6}
            aria-hidden="true"
          />
          <SelectValue>
            <span className="min-w-0 truncate">{activeLabel}</span>
            <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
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
          <SelectItem value={ALL_CHANGES} className="min-h-9 text-xs">
            <span>All changes</span>
            <span className="text-muted-foreground tabular-nums">
              · {fileCountLabel(totalFilesCount)}
            </span>
          </SelectItem>
          {[...versions].toReversed().map((version) => (
            <SelectItem
              key={version.versionNumber}
              value={String(version.versionNumber)}
              className="min-h-9 text-xs"
            >
              <span>Version {version.versionNumber}</span>
              <span className="text-muted-foreground tabular-nums">
                · {fileCountLabel(version.files.size)}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
