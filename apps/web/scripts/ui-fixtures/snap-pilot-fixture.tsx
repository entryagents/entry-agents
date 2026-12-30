import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { SWRConfig, useSWRConfig } from "swr";
import { useModelOptions } from "@/hooks/use-model-options";
import { SnapTrainingPreference } from "@/components/snap-training-preference";
import { SnapShadowPreference } from "@/components/snap-shadow-preference";
import { ModelSelectorCompact } from "@/components/model-selector-compact";

const state = new URLSearchParams(location.search).get("state") ?? "ready";
const owner = state !== "other" && state !== "normal";
const accountId = owner ? "pilot-owner" : "unrelated-account";
let authAccountId = accountId;
const admin = state !== "normal";
const available =
  owner && admin && state !== "off" && state !== "revokable-off";
const globalAuto = state === "global";
const revokeRace = state === "revoke-stale" || state === "revoke-failed";
let consent = state === "managed" || state === "revokable-off" || revokeRace;
let revoked = false;
let trainingConsent = state === "revokable-off";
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
            user: { id: authAccountId, username: "fixture" },
            isAdmin: admin,
          });
    if (path === "/api/models" && method === "GET") {
      // A stale response begins after the acknowledged revocation (not merely
      // an earlier request discarded by SWR's ordinary mutation timestamp).
      if (revokeRace && revoked && !consent) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        Object.assign(window, { fixtureRevocationCatalogSettled: true });
        if (state === "revoke-failed")
          return Response.json({ error: "Unavailable" }, { status: 503 });
      }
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
        state === "auth-error" ||
        (state === "revoke-stale" && revoked && !consent)
          ? { snapPilotPreviewAccountId: "pilot-owner" }
          : {}),
      });
    }
    if (path === "/api/settings/snap-training" && method === "GET") {
      if (!available && !trainingConsent)
        return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json({
        accountId,
        revision: "atlas-own-native-decisions-v1",
        enabled: trainingConsent,
        available,
      });
    }
    if (path === "/api/settings/snap-training" && method === "PATCH") {
      if (
        !owner ||
        !admin ||
        Object.keys(body ?? {}).length !== 1 ||
        !(
          body.trainingConsent === "disabled" ||
          (available &&
            body.trainingConsent === "atlas-own-native-decisions-v1")
        )
      )
        throw new Error("Unexpected fixture training consent mutation");
      trainingConsent =
        body.trainingConsent === "atlas-own-native-decisions-v1";
      return Response.json({
        accountId,
        revision: "atlas-own-native-decisions-v1",
        enabled: trainingConsent,
      });
    }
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
      if (!consent) revoked = true;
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
  const { snapPilotPreviewAccountId } = useModelOptions();
  const { mutate } = useSWRConfig();
  Object.assign(window, {
    fixtureSwitchAccount: async (id: string) => {
      authAccountId = id;
      await mutate("/api/auth/info");
    },
  });

  return (
    <main className="mx-auto max-w-xl space-y-4 p-3">
      <SnapShadowPreference />
      <SnapTrainingPreference />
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
      <output hidden data-fixture-preview="">
        {snapPilotPreviewAccountId ?? "none"}
      </output>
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
