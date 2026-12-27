import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentProps } from "react";
import { SidebarProvider } from "@/components/ui/sidebar";
import { SessionRow } from "./session-row";

const title =
  "Very long session title that needs to truncate rather than push other controls off the sidebar";
const date = new Date("2026-12-26T00:00:00Z");
const noop = () => {};
const session: ComponentProps<typeof SessionRow>["session"] = {
  id: "fixture",
  projectId: null,
  kind: "interactive",
  title,
  status: "completed",
  repoOwner: "example",
  repoName: "example",
  branch: "main",
  createdAt: date,
  lastActivityAt: date,
  latestChatId: "fixture-chat",
  prNumber: null,
  prStatus: null,
  linesAdded: null,
  linesRemoved: null,
  hasUnread: true,
  hasStreaming: false,
};
const props = {
  session,
  isActive: false,
  isPending: false,
  onSessionClick: noop,
  onSessionPrefetch: noop,
  onArchiveSession: noop,
  onUnarchiveSession: noop,
};
describe("shared session row presentation", () => {
  test("long title retains unread status and a separately named, keyboard-accessible action", () => {
    const html = renderToStaticMarkup(
      <SidebarProvider>
        <SessionRow {...props} />
      </SidebarProvider>,
    );
    expect(html).toContain(title);
    expect(html).toContain('aria-label="Unread activity"');
    expect(html).toContain(`aria-label="Actions for ${title}"`);
    expect(html).toContain("side-row-open");
    expect(html).toContain("side-row-action");
    expect(html).not.toContain("bg-gradient-to-l");
  });
  test("active and streaming row exposes selection and busy status", () => {
    const html = renderToStaticMarkup(
      <SidebarProvider>
        <SessionRow
          {...props}
          isActive
          session={{ ...session, hasStreaming: true }}
        />
      </SidebarProvider>,
    );
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-busy="true"');
  });
});
