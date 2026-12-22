import { describe, expect, test } from "bun:test";
import path from "node:path";
import { formatRelativeTime } from "./format-relative-time";
import {
  formatDeterministicClock,
  formatDeterministicTimestamp,
} from "./format-utc-timestamp";

const SAMPLE_ISO_TIMESTAMPS = [
  "2026-12-09T23:30:00.000Z", // crosses day boundary in Africa/Lagos (+1), Asia/Tokyo (+9)
  "2026-12-10T00:15:00.000Z", // crosses day boundary in America/Los_Angeles (-8)
  "2026-12-17T11:22:21.000Z", // exact production #418 timestamp
  "2026-06-15T18:45:00.000Z", // DST active
  "2026-01-01T00:05:00.000Z", // crosses year boundary in negative UTC offsets
];

describe("Hydration-safe deterministic timestamp formatting", () => {
  test("produces identical timestamp, clock, and >7d relative strings across UTC, Africa/Lagos, America/Los_Angeles, Asia/Tokyo, and Pacific/Auckland", () => {
    const script = `
      import { formatDeterministicClock, formatDeterministicTimestamp } from ${JSON.stringify(path.resolve(import.meta.dir, "format-utc-timestamp.ts"))};
      import { formatRelativeTime } from ${JSON.stringify(path.resolve(import.meta.dir, "format-relative-time.ts"))};
      const samples = ${JSON.stringify(SAMPLE_ISO_TIMESTAMPS)};
      const fixedNow = Date.parse("2026-12-25T12:00:00.000Z");
      const out = samples.map((iso) => ({
        ts: formatDeterministicTimestamp(iso),
        full: formatDeterministicTimestamp(iso, { includeYear: true }),
        clock: formatDeterministicClock(iso),
        rel: formatRelativeTime(iso, { suffix: false, nowMs: fixedNow, timeZone: "UTC" }),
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

  test("date-only and short-offset strings stay valid", () => {
    expect(formatDeterministicTimestamp("2026-12-17")).toContain("Dec 17,");
    expect(formatDeterministicTimestamp("2026-12-17T08:05:09+05")).toBe(
      formatDeterministicTimestamp("2026-12-17T03:05:09Z"),
    );
  });

  test("handles invalid dates gracefully without throwing", () => {
    expect(formatDeterministicTimestamp("not-a-date")).toBe("");
    expect(formatDeterministicClock(Number.NaN)).toBe("");
    expect(formatRelativeTime("invalid-date")).toBe("");
  });

  test("formats short relative windows and >7d deterministic UTC dates consistently", () => {
    const now = Date.parse("2026-12-17T12:00:00.000Z");
    expect(formatRelativeTime("2026-12-17T11:59:45.000Z", { nowMs: now })).toBe(
      "now",
    );
    expect(formatRelativeTime("2026-12-17T11:55:00.000Z", { nowMs: now })).toBe(
      "5m ago",
    );
    expect(
      formatRelativeTime("2026-12-17T11:55:00.000Z", {
        suffix: false,
        nowMs: now,
      }),
    ).toBe("5m");
    // ISO strings carry their own offset, so the fallback day is the same in
    // every zone; UTC is passed explicitly for the server-rendered sidebar.
    expect(
      formatRelativeTime("2026-12-01T23:30:00.000Z", {
        nowMs: now,
        timeZone: "UTC",
      }),
    ).toBe("Dec 1");
    expect(formatDeterministicClock("2026-12-17T08:05:09.000Z")).toBe(
      "08:05 UTC",
    );
    expect(
      formatDeterministicTimestamp("2026-12-17T08:05:09.000Z", {
        includeYear: true,
      }),
    ).toBe("Dec 17, 2026, 8:05 AM UTC".replace(/\u202F/g, " "));
  });

  test("renders midnight as 00:xx, not 24:xx", () => {
    // en-US with hour12:false selects the h24 cycle, which prints "24:05".
    expect(formatDeterministicClock("2026-12-17T00:05:09.000Z")).toBe(
      "00:05 UTC",
    );
    expect(formatDeterministicClock("2026-12-17T00:00:00.000Z")).toBe(
      "00:00 UTC",
    );
  });

  test("parses timezone-less DB strings as UTC, matching SSR", () => {
    // Browsers would parse this as local time and shift the value.
    expect(formatDeterministicClock("2026-12-17 08:05:09")).toBe(
      formatDeterministicClock("2026-12-17T08:05:09.000Z"),
    );
    expect(formatDeterministicTimestamp("2026-12-17T08:05:09")).toBe(
      formatDeterministicTimestamp("2026-12-17T08:05:09Z"),
    );
  });
});
