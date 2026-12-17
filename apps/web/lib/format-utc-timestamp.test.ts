import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  formatDeterministicClock,
  formatDeterministicTimestamp,
} from "./format-utc-timestamp";
import { formatRelativeTime } from "./format-relative-time";

const SAMPLE_ISO_TIMESTAMPS = [
  "2026-12-09T23:30:00.000Z", // crosses day boundary in Africa/Lagos (+1), Asia/Tokyo (+9)
  "2026-12-10T00:15:00.000Z", // crosses day boundary in America/Los_Angeles (-8)
  "2026-12-17T11:22:21.000Z", // exact production #418 timestamp
  "2026-06-15T18:45:00.000Z", // DST active
  "2026-01-01T00:05:00.000Z", // crosses year boundary in negative UTC offsets
];

describe("Hydration-safe deterministic timestamp formatting", () => {
  test("produces identical timestamp, clock, and >7d relative strings across UTC, Africa/Lagos, America/Los_Angeles, and Asia/Tokyo", () => {
    const script = `
      import { formatDeterministicClock, formatDeterministicTimestamp } from ${JSON.stringify(path.resolve(import.meta.dir, "format-utc-timestamp.ts"))};
      import { formatRelativeTime } from ${JSON.stringify(path.resolve(import.meta.dir, "format-relative-time.ts"))};
      const samples = ${JSON.stringify(SAMPLE_ISO_TIMESTAMPS)};
      const fixedNow = Date.parse("2026-12-25T12:00:00.000Z");
      const out = samples.map((iso) => ({
        ts: formatDeterministicTimestamp(iso),
        full: formatDeterministicTimestamp(iso, { includeYear: true }),
        clock: formatDeterministicClock(iso),
        rel: formatRelativeTime(iso, { suffix: false, nowMs: fixedNow }),
      }));
      console.log(JSON.stringify(out));
    `;

    const runInTz = (tz: string) => {
      const proc = Bun.spawnSync(["bun", "-e", script], {
        env: { ...process.env, TZ: tz },
      });
      expect(proc.exitCode).toBe(0);
      return JSON.parse(proc.stdout.toString("utf8"));
    };

    const utc = runInTz("UTC");
    for (const tz of [
      "Africa/Lagos",
      "America/Los_Angeles",
      "Asia/Tokyo",
      "Pacific/Auckland",
    ]) {
      expect(runInTz(tz)).toEqual(utc);
    }
  });

  test("handles invalid dates gracefully without throwing", () => {
    expect(formatDeterministicTimestamp("not-a-date")).toBe("");
    expect(formatDeterministicClock(Number.NaN)).toBe("");
  });

  test("chat-sidebar, inbox-sidebar, diff views, and workspace tabs avoid unguarded locale date/Date.now() hydration drift", () => {
    const webRoot = path.resolve(import.meta.dir, "..");
    const chatSidebar = fs.readFileSync(
      path.join(
        webRoot,
        "app/sessions/[sessionId]/chats/[chatId]/chat-sidebar.tsx",
      ),
      "utf8",
    );
    const inboxSidebar = fs.readFileSync(
      path.join(webRoot, "components/inbox-sidebar.tsx"),
      "utf8",
    );
    const diffTab = fs.readFileSync(
      path.join(
        webRoot,
        "app/sessions/[sessionId]/chats/[chatId]/diff-tab-view.tsx",
      ),
      "utf8",
    );
    const diffViewer = fs.readFileSync(
      path.join(
        webRoot,
        "app/sessions/[sessionId]/chats/[chatId]/diff-viewer.tsx",
      ),
      "utf8",
    );
    const agentDetail = fs.readFileSync(
      path.join(
        webRoot,
        "app/sessions/[sessionId]/chats/[chatId]/workspace/workspace-agent-detail.tsx",
      ),
      "utf8",
    );
    const deployTab = fs.readFileSync(
      path.join(
        webRoot,
        "app/sessions/[sessionId]/chats/[chatId]/workspace/workspace-deploy-tab.tsx",
      ),
      "utf8",
    );

    expect(chatSidebar).toContain("suppressHydrationWarning");
    expect(inboxSidebar).toContain("suppressHydrationWarning");
    expect(diffTab).toContain("formatDeterministicTimestamp");
    expect(diffViewer).toContain("formatDeterministicTimestamp");
    expect(agentDetail).toContain("formatDeterministicClock");
    expect(deployTab).toContain("formatDeterministicTimestamp");
    expect(deployTab).not.toContain("useState(() => Date.now())");
  });
});
