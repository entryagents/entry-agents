import { createRoot } from "react-dom/client";
import { AdminImageModelSection } from "@/app/settings/admin/admin-image-model-section";
import { ModelSelectorImageView } from "@/components/model-selector-image-view";
import { safeImageModelPolicy } from "@/lib/media/image-model-policy";
import { SWRConfig } from "swr";

const params = new URLSearchParams(location.search);
const state = params.get("state") ?? "ready";
const screen = params.get("screen") ?? "admin";
const models = [
  {
    id: "gpt-image-flare",
    name: "GPT Image 2.6 Flare",
    provider: "openai",
    costMicros: 19920,
    sizes: ["1536x1024"],
    defaultSize: "1536x1024",
    quality: "low",
  },
  {
    id: "gpt-image-sunburst",
    name: "GPT Image 2.6 Sunburst",
    provider: "openai",
    costMicros: 24720,
    sizes: ["1024x1024", "1536x1024", "1024x1536"],
    defaultSize: "1024x1024",
    quality: "low",
    quoteVersion: "a".repeat(64),
    tariffs: [
      { size: "1024x1024", quality: "low", costMicros: 24720 },
      { size: "1536x1024", quality: "low", costMicros: 19920 },
      { size: "1024x1536", quality: "high", costMicros: 107000 },
    ],
  },
];
const policy = safeImageModelPolicy(models[0]!.id);
policy.enabled = true;
policy.enabledModelIds = models.map((m) => m.id);
policy.tiers.sprint = {
  enabled: true,
  allowedModelIds: [models[0]!.id],
  defaultModelId: null,
};
policy.tiers.builder = {
  enabled: true,
  allowedModelIds: models.map((m) => m.id),
  defaultModelId: models[1]!.id,
};
if (state === "stale") {
  policy.enabledModelIds.push("removed-model");
  policy.defaultModelId = "removed-model";
}
const admin = {
  revision: 1,
  policy,
  runtimeEnabled: false,
  models: state === "outage" ? [] : models,
  catalogAvailable: state !== "outage",
};
const user = {
  tier: "builder",
  configured: state !== "denied",
  eligibleModels: state === "denied" || state === "outage" ? [] : models,
  defaultModelId:
    state === "denied" || state === "outage" ? null : models[1]!.id,
  preferredModelId: state === "stale" ? "removed-model" : null,
  resolvedModelId: state === "ready" ? models[1]!.id : null,
  selection: state === "stale" ? "unavailable" : "default",
  reason: state === "denied" ? "tier-disabled" : null,
  runtimeEnabled: state === "active",
  catalogAvailable: state !== "outage",
};
const calls: Array<Record<string, unknown>> = [];
Object.assign(window, {
  fixtureImageAdmin: admin,
  fixtureImageUser: user,
  fixtureImageCalls: calls,
});
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url !== "/api/settings/image-models")
      throw new Error("Fixture blocked network");
    if (init?.method === "PATCH") {
      const modelId = JSON.parse(String(init.body)).modelId;
      calls.push({ method: "PATCH", modelId });
      if (
        modelId !== null &&
        (!user.runtimeEnabled ||
          !user.eligibleModels.some((model) => model.id === modelId))
      )
        return Response.json({ error: "Unavailable" }, { status: 403 });
      user.preferredModelId = modelId;
      user.resolvedModelId = modelId ?? user.defaultModelId;
      user.selection = modelId ? "selected" : "default";
      return Response.json({ modelId });
    }
    return Response.json(user);
  },
  { preconnect: () => {} },
);
if (params.get("theme") === "dark")
  document.documentElement.classList.add("dark");
createRoot(document.querySelector("#root")!).render(
  <SWRConfig value={{ shouldRetryOnError: false, revalidateOnFocus: false }}>
    <main className="mx-auto min-w-0 max-w-xl p-3">
      {screen === "admin" ? (
        <AdminImageModelSection />
      ) : (
        <div className="w-full max-w-72 rounded-xl border">
          <ModelSelectorImageView
            onBack={() => calls.push({ method: "BACK" })}
          />
        </div>
      )}
    </main>
  </SWRConfig>,
);
