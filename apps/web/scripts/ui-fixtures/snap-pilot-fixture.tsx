import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { SWRConfig } from "swr";
import { SnapShadowPreference } from "@/components/snap-shadow-preference";
import { ModelSelectorCompact } from "@/components/model-selector-compact";

const state = new URLSearchParams(location.search).get("state") ?? "ready";
const owner = state !== "other" && state !== "normal";
const accountId = owner ? "pilot-owner" : "unrelated-account";
const admin = state !== "normal";
const available =
  owner && admin && state !== "off" && state !== "revokable-off";
const globalAuto = state === "global";
let consent = state === "managed" || state === "revokable-off";
const calls: Array<{ url: string; method: string; body?: unknown }> = [];
Object.assign(window, { fixtureCalls: calls });
window.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("?")[0]!;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: path, method, body });
    if (path === "/api/auth/info" && method === "GET")
      return state === "auth-error"
        ? Response.json({ error: "Unavailable" }, { status: 503 })
        : Response.json({
            user: { id: accountId, username: "fixture" },
            isAdmin: admin,
          });
    if (path === "/api/models" && method === "GET")
      return Response.json({
        models: [
          {
            id: "fixture/model",
            name: "Fixture model",
            modelType: "language",
            context_window: 100000,
          },
        ],
        autoModeEnabled: globalAuto,
        // Deliberate stale capability for unrelated accounts proves client identity binding.
        ...((available && consent && !globalAuto) ||
        state === "other" ||
        state === "normal" ||
        state === "auth-error"
          ? { snapPilotPreviewAccountId: "pilot-owner" }
          : {}),
      });
    if (path === "/api/settings/snap-shadow" && method === "GET") {
      if (!available && !consent)
        return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json({
        accountId,
        consentRevision: "coarse-state-shadow-v1",
        enabled: consent,
        available,
        previewAvailable: available && consent,
      });
    }
    if (path === "/api/settings/snap-shadow" && method === "PATCH") {
      if (
        !owner ||
        !admin ||
        Object.keys(body ?? {}).length !== 1 ||
        !(
          body.consent === "disabled" ||
          (available && body.consent === "coarse-state-shadow-v1")
        )
      )
        throw new Error("Unexpected fixture consent mutation");
      consent = body.consent === "coarse-state-shadow-v1";
      return Response.json({
        accountId,
        consentRevision: "coarse-state-shadow-v1",
        enabled: consent,
      });
    }
    throw new Error("Unexpected fixture request: " + method + " " + path);
  },
  { preconnect: () => {} },
);
function App() {
  const [value, setValue] = useState("fixture/model");
  return (
    <main className="mx-auto max-w-xl space-y-4 p-3">
      <SnapShadowPreference />
      <div className="flex h-11 items-center rounded-xl border border-border px-2">
        <ModelSelectorCompact
          value={value}
          modelOptions={[
            {
              id: "fixture/model",
              provider: "fixture",
              label: "Fixture model",
              shortLabel: "Fixture model",
              contextWindow: 100000,
            },
          ]}
          onChange={setValue}
          allowSnapPilotPreview={state !== "managed"}
        />
      </div>
      <output data-fixture-value="">{value}</output>
    </main>
  );
}
createRoot(document.querySelector("#root")!).render(
  <SWRConfig
    value={{
      provider: () => new Map(),
      dedupingInterval: 0,
      shouldRetryOnError: false,
      revalidateOnFocus: false,
    }}
  >
    <App />
  </SWRConfig>,
);
