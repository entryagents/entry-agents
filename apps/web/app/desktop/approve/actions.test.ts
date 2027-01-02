import { beforeEach, expect, mock, test } from "bun:test";

let session: unknown;
let mode: "valid" | "missing" | "expired" | "failure";
const statements: string[] = [];
const fixtureToken = "synthetic-session-token";
mock.module("next/headers", () => ({ headers: async () => new Headers() }));
mock.module("@/lib/auth/config", () => ({
  auth: { api: { getSession: async () => session } },
}));
mock.module("drizzle-orm", () => ({
  sql: (parts: TemplateStringsArray) => parts.join("?"),
}));
mock.module("@/lib/db/client", () => ({
  db: {
    execute: async (statement: string) => {
      statements.push(statement);
      if (mode === "failure")
        throw new Error(`synthetic DB failure ${fixtureToken}`);
      if (statement.includes("SELECT"))
        return mode === "missing"
          ? []
          : [
              {
                device_code: "fixture-device",
                status: "pending",
                expires_at: new Date(
                  Date.now() + (mode === "expired" ? -60000 : 60000),
                ),
              },
            ];
      return [];
    },
  },
}));
const { checkDeviceCode, approveDesktopDevice } = await import("./actions");
beforeEach(() => {
  statements.length = 0;
  session = {
    user: {
      id: "fixture-user",
      email: "fixture@example.invalid",
      name: "Fixture",
    },
    session: { token: fixtureToken },
  };
  mode = "valid";
});
test("valid existing code checks and approves without runtime DDL or reading token", async () => {
  expect(await checkDeviceCode("123456")).toEqual({ valid: true });
  expect(await approveDesktopDevice("123456")).toEqual({
    ok: true,
    user: {
      id: "fixture-user",
      email: "fixture@example.invalid",
      name: "Fixture",
    },
  });
  expect(statements).toHaveLength(3);
  expect(statements.every((s) => !/CREATE|ALTER|DROP/i.test(s))).toBe(true);
  expect(
    statements
      .filter((s) => s.includes("SELECT"))
      .every((s) => !s.includes("session_token")),
  ).toBe(true);
});
test("missing existing table fails closed, sanitizes errors, and next call can retry", async () => {
  mode = "failure";
  expect(await checkDeviceCode("123456")).toEqual({
    valid: false,
    error: "Could not verify code",
  });
  expect(await approveDesktopDevice("123456")).toEqual({
    ok: false,
    error: "Database update failed during approval.",
  });
  expect(statements.every((s) => !/CREATE|ALTER|DROP/i.test(s))).toBe(true);
  mode = "valid";
  expect((await approveDesktopDevice("123456")).ok).toBe(true);
});
test("expired or absent code yields no write", async () => {
  for (const state of ["expired", "missing"] as const) {
    mode = state;
    expect((await checkDeviceCode("123456")).valid).toBe(false);
    expect((await approveDesktopDevice("123456")).ok).toBe(false);
  }
  expect(statements.every((s) => s.includes("SELECT"))).toBe(true);
});
test("unauthenticated approval never queries database", async () => {
  session = null;
  expect((await approveDesktopDevice("123456")).ok).toBe(false);
  expect(statements).toHaveLength(0);
});
