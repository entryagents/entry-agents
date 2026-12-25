import { describe, expect, test } from "bun:test";
import {
  normalizeVercelReadyState,
  normalizeVercelUrl,
  parseVercelBuildEvents,
  sanitizeVercelProjectName,
} from "./deploy-utils";

describe("Vercel 1-click deploy helpers", () => {
  test("sanitizes arbitrary project names into valid Vercel slugs", () => {
    expect(sanitizeVercelProjectName("My Cool App!!")).toBe("my-cool-app");
    expect(sanitizeVercelProjectName("  Entry_Agents / Landing ")).toBe(
      "entry-agents-landing",
    );
    expect(sanitizeVercelProjectName("///")).toBe("entry-app");
    expect(sanitizeVercelProjectName("a".repeat(62) + "-tail")).toBe(
      "a".repeat(62),
    );
    expect(sanitizeVercelProjectName("a".repeat(100))).toHaveLength(63);
  });

  test("normalizes Vercel readyState values with QUEUED fallback", () => {
    expect(normalizeVercelReadyState("building")).toBe("BUILDING");
    expect(normalizeVercelReadyState("READY")).toBe("READY");
    expect(normalizeVercelReadyState("ERROR")).toBe("ERROR");
    expect(normalizeVercelReadyState("unknown-state")).toBe("QUEUED");
  });

  test("normalizes Vercel deployment URLs", () => {
    expect(normalizeVercelUrl("my-app-abc.vercel.app")).toBe(
      "https://my-app-abc.vercel.app",
    );
    expect(normalizeVercelUrl("https://entry-agents.dev")).toBe(
      "https://entry-agents.dev",
    );
    expect(normalizeVercelUrl("")).toBeNull();
  });

  test("parses build event lines cleanly", () => {
    const lines = parseVercelBuildEvents([
      {
        id: "1",
        created: 1000,
        type: "stdout",
        payload: { text: "Running build\n" },
      },
      { id: "2", created: 2000, type: "stderr", text: "   " },
      {
        id: "3",
        created: 3000,
        type: "stderr",
        text: "Type error in page.tsx",
      },
    ]);
    expect(lines).toEqual([
      { id: "1", created: 1000, type: "stdout", text: "Running build" },
      {
        id: "3",
        created: 3000,
        type: "stderr",
        text: "Type error in page.tsx",
      },
    ]);
  });
});
