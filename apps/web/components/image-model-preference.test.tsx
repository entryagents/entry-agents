import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SWRConfig } from "swr";
import type { UserImageModelSettings } from "@/lib/media/image-user-access";
import { ImageModelPreference } from "./image-model-preference";

const model = {
  id: "fixture-image-a",
  name: "Fixture Image A",
  provider: "fixture",
  costMicros: 24720,
  sizes: ["1024x1024"],
  defaultSize: "1024x1024",
};

const settings: UserImageModelSettings = {
  tier: "builder",
  configured: true,
  eligibleModels: [model],
  defaultModelId: model.id,
  preferredModelId: model.id,
  resolvedModelId: model.id,
  selection: "selected",
  reason: null,
  runtimeEnabled: true,
  catalogAvailable: true,
};

function render(value?: UserImageModelSettings) {
  return renderToStaticMarkup(
    <SWRConfig
      value={{
        provider: () => new Map(),
        fallback: value
          ? {
              "/api/settings/image-models": value,
            }
          : {},
      }}
    >
      <ImageModelPreference />
    </SWRConfig>,
  );
}

test("paused or loading settings do not expose an image selector", () => {
  expect(render()).toBe("");
  expect(render({ ...settings, runtimeEnabled: false })).toBe("");
});

test("eligible explicit model keeps the normal compact selector", () => {
  const html = render(settings);
  expect(html).toContain("<select");
  expect(html).toContain('value="fixture-image-a" selected=""');
  expect(html).toContain("Fixture Image A");
  expect(html).not.toContain("Clear saved model");
});

test("withdrawn or unavailable choices retain explicit clear action, no replacement selector", () => {
  for (const update of [
    { catalogAvailable: false },
    { configured: false, reason: "tier-disabled" as const },
    { configured: true, reason: "no-models" as const },
  ]) {
    const html = render({
      ...settings,
      ...update,
      eligibleModels: [],
      defaultModelId: null,
      resolvedModelId: null,
      selection: "unavailable",
    });
    expect(html).toContain("Saved model unavailable");
    expect(html).toContain("Clear saved model");
    expect(html).toContain('type="button"');
    expect(html).not.toContain("<select");
  }
});

test("no saved preference and no eligible choices remains hidden", () => {
  expect(
    render({
      ...settings,
      preferredModelId: null,
      defaultModelId: null,
      resolvedModelId: null,
      selection: "unset",
      eligibleModels: [],
      reason: "no-models",
    }),
  ).toBe("");
});

test("stale preference with another eligible choice still requires explicit selection", () => {
  const html = render({
    ...settings,
    preferredModelId: "withdrawn",
    resolvedModelId: null,
    selection: "unavailable",
  });
  expect(html).toContain("<select");
  expect(html).toContain("Saved model unavailable");
  expect(html).toContain('value="withdrawn" disabled="" selected=""');
  expect(html).not.toContain("Clear saved model");
});
