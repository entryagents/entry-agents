import { describe, expect, test } from "bun:test";
import { shouldApplyBuildMigrations } from "./migration-environment-policy";

describe("build migration environment guard", () => {
  test("preview does not automatically migrate a potentially shared database", () => {
    expect(shouldApplyBuildMigrations({ VERCEL_ENV: "preview" })).toBe(false);
    expect(
      shouldApplyBuildMigrations({
        VERCEL_ENV: "preview",
        ENTRY_ALLOW_PREVIEW_DB_MIGRATIONS: "false",
      }),
    ).toBe(false);
  });

  test("isolated preview migration is an explicit opt-in", () => {
    expect(
      shouldApplyBuildMigrations({
        VERCEL_ENV: "preview",
        ENTRY_ALLOW_PREVIEW_DB_MIGRATIONS: "true",
      }),
    ).toBe(true);
  });

  test("production and explicit local migration behavior are unchanged", () => {
    expect(shouldApplyBuildMigrations({ VERCEL_ENV: "production" })).toBe(true);
    expect(shouldApplyBuildMigrations({})).toBe(true);
  });
});
