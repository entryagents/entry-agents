export type RailTabId =
  | "review"
  | "files"
  | "preview"
  | "terminal"
  | "deploy"
  | "tasks"
  | "context"
  | "agents";

export interface RailTabDef {
  id: RailTabId;
  label: string;
  more?: boolean;
}

/**
 * Side panel tabs in shortcut order (Alt+1 to Alt+8), ported 1:1 from
 * Sable's `src/features/rail/tabs.ts`. The header shows the primary tabs
 * (as many as fit); the rest, and any that do not fit, live in the More menu.
 */
export const RAIL_TABS: readonly RailTabDef[] = [
  { id: "review", label: "Changes" },
  { id: "files", label: "Files" },
  { id: "preview", label: "Browser" },
  { id: "terminal", label: "Terminal" },
  { id: "deploy", label: "Deploy" },
  { id: "tasks", label: "Tasks", more: true },
  { id: "context", label: "Context", more: true },
  { id: "agents", label: "Agents", more: true },
];

export function isBuiltinRailTab(value: string): value is RailTabId {
  return RAIL_TABS.some((t) => t.id === value);
}

/** The tab's shortcut, `Alt+N`. */
export function railTabShortcut(id: RailTabId): string {
  const idx = RAIL_TABS.findIndex((t) => t.id === id);
  return idx >= 0 ? `Alt+${idx + 1}` : "";
}

/** The tab for Alt+n (1-based), if there is one. */
export function railTabAt(n: number): RailTabId | undefined {
  return RAIL_TABS[n - 1]?.id;
}

export const RAIL_TAB_GAP = 2;

/** Conservative fit calculation: the overflow trigger always remains visible,
 * even when the selected overflow tab carries a four-character count. */
export function calculateRailTabLayout(
  availableWidth: number,
  compactMobile: boolean,
  primaryHasCount: readonly boolean[],
  longestLabelWidth: number,
): { fit: number; labels: boolean } {
  const tabSize = compactMobile ? 32 : 28;
  const countRoom = 30;
  const caretRoom = 14;
  let used = tabSize + caretRoom + countRoom + RAIL_TAB_GAP;
  let fit = 0;
  for (const hasCount of primaryHasCount) {
    const next = tabSize + RAIL_TAB_GAP + (hasCount ? countRoom : 0);
    if (used + next > availableWidth) break;
    used += next;
    fit++;
  }
  return { fit, labels: availableWidth >= used + longestLabelWidth + 9 };
}
