import { describe, expect, test } from "bun:test";
import {
  isAllowedIngressOrigin,
  resolveBotMode,
  resolveIngressConfig,
} from "./ingress-config";
import { botDeniedResponse } from "./ingress-denial";

const valid = {
  NODE_ENV: "production",
  ENTRY_WORKFLOW_BACKEND: "postgres",
  WORKFLOW_TARGET_WORLD: "@workflow/world-postgres",
  ENTRY_BOT_PROTECTION: "selfhost-rate",
  NEXT_PUBLIC_ENTRY_BOT_PROTECTION: "selfhost-rate",
  ENTRY_INGRESS_POSTGRES_URL:
    "postgres://entry_ingress:fixture@127.0.0.1:5432/entry_ingress",
  ENTRY_INGRESS_SCOPE_SECRET: "a".repeat(64),
  BETTER_AUTH_URL: "https://entry.example.com",
};
describe("self-host ingress config", () => {
  test("explicit mode and matching local configuration", () => {
    expect(resolveBotMode(valid)).toBe("selfhost-rate");
    expect(resolveIngressConfig(valid)?.origin).toBe(valid.BETTER_AUTH_URL);
    expect(resolveBotMode({ NODE_ENV: "production" })).toBe("invalid");
    expect(
      resolveBotMode({
        NODE_ENV: "production",
        VERCEL_DEPLOYMENT_ID: "deployment",
      }),
    ).toBe("vercel");
    for (const key of [
      "ENTRY_WORKFLOW_BACKEND",
      "WORKFLOW_TARGET_WORLD",
      "ENTRY_BOT_PROTECTION",
      "NEXT_PUBLIC_ENTRY_BOT_PROTECTION",
      "ENTRY_INGRESS_SCOPE_SECRET",
      "ENTRY_INGRESS_POSTGRES_URL",
      "BETTER_AUTH_URL",
    ] as const) {
      expect(resolveIngressConfig({ ...valid, [key]: undefined })).toBeNull();
    }
  });
  test("reject invalid database and origin values", () => {
    for (const url of [
      "postgres://entry_ingress:test@db.example.com:5432/entry_ingress",
      valid.ENTRY_INGRESS_POSTGRES_URL + "?sslmode=disable",
      "postgres://other:fixture@127.0.0.1:5432/entry_ingress",
    ]) {
      expect(
        resolveIngressConfig({ ...valid, ENTRY_INGRESS_POSTGRES_URL: url }),
      ).toBeNull();
    }
    for (const origin of [
      "http://entry.example.com",
      "https://entry.example.com/path",
      "https://localhost",
      "https://entry.example.com:444",
    ]) {
      expect(
        resolveIngressConfig({ ...valid, BETTER_AUTH_URL: origin }),
      ).toBeNull();
    }
    expect(
      resolveIngressConfig({ ...valid, ENTRY_INGRESS_SCOPE_SECRET: "short" }),
    ).toBeNull();
  });
  test("only canonical origin is allowed", () => {
    const cfg = resolveIngressConfig(valid)!;
    expect(
      isAllowedIngressOrigin(cfg, new Headers({ origin: cfg.origin })),
    ).toBe(true);
    expect(isAllowedIngressOrigin(cfg, new Headers())).toBe(false);
    expect(
      isAllowedIngressOrigin(
        cfg,
        new Headers({ origin: cfg.origin, "sec-fetch-site": "cross-site" }),
      ),
    ).toBe(false);
    expect(
      isAllowedIngressOrigin(
        cfg,
        new Headers({
          origin: "https://other.example.com",
          "x-forwarded-host": "entry.example.com",
        }),
      ),
    ).toBe(false);
  });
  test("rate denial and store failure are separate", () => {
    expect(botDeniedResponse({ isBot: false })).toBeNull();
    expect(botDeniedResponse({ isBot: true })?.status).toBe(403);
    expect(
      botDeniedResponse({ isBot: true, ingressStatus: 429 })?.headers.get(
        "retry-after",
      ),
    ).toBe("60");
    expect(botDeniedResponse({ isBot: true, ingressStatus: 503 })?.status).toBe(
      503,
    );
  });
});
