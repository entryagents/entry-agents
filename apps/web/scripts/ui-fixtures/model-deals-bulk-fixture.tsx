import React from "react";
import { createRoot } from "react-dom/client";
import { ModelDealsAdminClient } from "../../app/settings/admin/deals/model-deals-admin-client";
import {
  getDefaultModelDealsConfig,
  type ModelDealEntry,
  type ModelDealsConfig,
} from "../../lib/billing/model-deals";

const query = new URLSearchParams(location.search);
if (query.get("theme") === "dark")
  document.documentElement.classList.add("dark");
const entry = (
  modelId: string,
  label: string,
  value: number,
): ModelDealEntry => ({
  modelId,
  label,
  category: "frontier",
  defaultRule: {
    enabled: true,
    stretchMultiplier: 1,
    creditValueMultiplier: value,
  },
  byPlan: {
    free: { enabled: false, stretchMultiplier: 1 },
    builder_monthly: {
      enabled: false,
      stretchMultiplier: 2,
      creditValueMultiplier: 0.75,
    },
  },
});
const config = {
  ...getDefaultModelDealsConfig(),
  deals: [
    entry("astra", "Astra", 0.5),
    entry("gemini", "Gemini", 3),
    entry("disabled", "Disabled", 1),
    entry("other", "Other", 2),
  ],
  enabledModelIds: ["astra", "gemini", "other"],
};
const calls: { method: string; body?: ModelDealsConfig }[] = [];
Object.assign(window, { fixtureCalls: calls });
window.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.origin);
    if (url.pathname !== "/api/admin/model-deals")
      throw new Error("Unexpected fixture request");
    const method = init?.method ?? "GET";
    if (method === "GET") {
      calls.push({ method });
      return Response.json(config);
    }
    if (method !== "PUT" || typeof init?.body !== "string")
      throw new Error("Unexpected fixture mutation");
    const body = JSON.parse(init.body) as ModelDealsConfig;
    calls.push({ method, body });
    if (query.get("stale") === "1")
      return Response.json(
        { error: "Refresh model credit settings before saving." },
        { status: 409 },
      );
    return Response.json({
      success: true,
      config: { ...body, updatedAt: new Date(1000).toISOString() },
    });
  },
  { preconnect: () => {} },
);

const root = document.querySelector("#root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <main className="min-h-dvh min-w-0 bg-background p-3 text-foreground sm:p-5">
    <ModelDealsAdminClient />
  </main>,
);
