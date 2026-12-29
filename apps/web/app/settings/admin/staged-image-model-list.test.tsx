import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StagedImageModelList } from "./staged-image-model-list";
import type { GatewayImageModel } from "@/lib/media/image-catalog";
const model = (id: string): GatewayImageModel => ({
  id,
  name: id,
  provider: "Gateway",
  costMicros: 25000,
  sizes: ["1536x1024"],
  defaultSize: "1536x1024",
});
test("staged catalog rows remain read-only and cannot duplicate operational models", () => {
  const html = renderToStaticMarkup(
    createElement(StagedImageModelList, {
      models: [model("staged"), model("operational")],
      liveIds: new Set(["operational"]),
    }),
  );
  expect(html).toContain("staged");
  expect(html).toContain("$0.025");
  expect(html).not.toContain("operational");
  expect(html).not.toContain("<button");
  expect(html).not.toContain("<input");
  expect(html).not.toContain("<select");
  expect(
    renderToStaticMarkup(
      createElement(StagedImageModelList, {
        models: [model("operational")],
        liveIds: new Set(["operational"]),
      }),
    ),
  ).toBe("");
});
