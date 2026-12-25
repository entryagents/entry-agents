import { expect, test } from "bun:test";
import {
  canPollPreview,
  chunkBrowserText,
  createPreviewCommandLane,
  mapContainedViewportPoint,
  safeExternalPreviewUrl,
} from "./browser-view-state";

test("only polls when preview and document are visible with no in-flight work", () => {
  const available = {
    active: true,
    visible: true,
    pendingActions: 0,
    frameInFlight: false,
  };
  expect(canPollPreview(available)).toBe(true);
  expect(canPollPreview({ ...available, active: false })).toBe(false);
  expect(canPollPreview({ ...available, visible: false })).toBe(false);
  expect(canPollPreview({ ...available, pendingActions: 1 })).toBe(false);
  expect(canPollPreview({ ...available, frameInFlight: true })).toBe(false);
});

test("maps portrait screenshot inside landscape box, ignores horizontal letterbox", () => {
  const rect = { left: 20, top: 10, width: 800, height: 400 };
  const intrinsic = { width: 390, height: 844 };
  expect(mapContainedViewportPoint(rect, intrinsic, 420, 210)).toEqual({
    x: 195,
    y: 422,
  });
  expect(mapContainedViewportPoint(rect, intrinsic, 40, 210)).toBeNull();
  expect(mapContainedViewportPoint(rect, intrinsic, 815, 210)).toBeNull();
});

test("maps landscape screenshot inside portrait viewport, ignores vertical letterbox", () => {
  const rect = { left: 10, top: 20, width: 360, height: 700 };
  const intrinsic = { width: 1280, height: 800 };
  expect(mapContainedViewportPoint(rect, intrinsic, 190, 370)).toEqual({
    x: 640,
    y: 400,
  });
  expect(mapContainedViewportPoint(rect, intrinsic, 190, 30)).toBeNull();
  expect(mapContainedViewportPoint(rect, intrinsic, 190, 710)).toBeNull();
});
test("invalid geometry does not dispatch remote click", () => {
  expect(
    mapContainedViewportPoint(
      { left: 0, top: 0, width: 0, height: 1 },
      { width: 1280, height: 800 },
      0,
      0,
    ),
  ).toBeNull();
});

test("commands wait for in-flight polling and retain input order after failure", async () => {
  const lane = createPreviewCommandLane();
  const order: string[] = [];
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = lane.run(async () => {
    order.push("frame start");
    await gate;
    order.push("frame end");
  });
  const second = lane
    .run(async () => {
      order.push("click");
      throw new Error("remote error");
    })
    .catch(() => undefined);
  const third = lane.run(async () => {
    order.push("type");
    return true;
  });
  await Promise.resolve();
  expect(order).toEqual(["frame start"]);
  release?.();
  await first;
  await second;
  expect(await third).toBe(true);
  expect(order).toEqual(["frame start", "frame end", "click", "type"]);
});
test("chunks composed text without splitting surrogate pairs or exceeding API limit", () => {
  const input = "a".repeat(499) + "😀" + "日本語".repeat(200);
  const chunks = chunkBrowserText(input);
  expect(chunks.join("")).toBe(input);
  expect(chunks[0]?.length).toBe(499);
  expect(chunks[1]?.startsWith("😀")).toBe(true);
  expect(chunks.every((chunk) => chunk.length > 0 && chunk.length <= 500)).toBe(
    true,
  );
});

test("external preview navigation allows only absolute credential-free HTTP(S) URLs", () => {
  expect(safeExternalPreviewUrl("https://preview.example.com/path?q=1")).toBe(
    "https://preview.example.com/path?q=1",
  );
  expect(safeExternalPreviewUrl("http://localhost:3000/")).toBe(
    "http://localhost:3000/",
  );
  for (const raw of [
    `${"java"}script:alert(1)`,
    "data:text/html,hello",
    "file:///etc/passwd",
    "chrome://settings",
    "about:blank",
    "//example.com",
    "https://name:secret@example.com",
    "https://",
    null,
  ])
    expect(safeExternalPreviewUrl(raw)).toBeNull();
});
