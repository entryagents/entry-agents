import { expect, test } from "bun:test";
import {
  canPollPreview,
  chunkBrowserText,
  createPreviewCommandLane,
  createBrowserTouchTracker,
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

const touchPoint = (identifier: number, clientX: number, clientY: number) => ({
  identifier,
  clientX,
  clientY,
});

test("a normal single-finger tap remains clickable", () => {
  const tracker = createBrowserTouchTracker();
  tracker.start([touchPoint(1, 20, 40)], 100);
  expect(tracker.end(0, [touchPoint(1, 21, 42)], 120)).toBeNull();
  expect(tracker.shouldSuppressClick(121)).toBe(false);
});

test("one vertical swipe creates one bounded remote scroll and suppresses its synthetic click", () => {
  const tracker = createBrowserTouchTracker();
  tracker.start([touchPoint(1, 20, 200)], 100);
  tracker.move([touchPoint(1, 21, 150)], 120);
  expect(tracker.end(0, [touchPoint(1, 20, 100)], 140)).toEqual({
    clientX: 20,
    clientY: 100,
    dy: 240,
  });
  expect(tracker.shouldSuppressClick(141)).toBe(true);
  expect(tracker.shouldSuppressClick(641)).toBe(false);
  expect(tracker.end(0, [touchPoint(1, 20, 100)], 650)).toBeNull();
});

test("multitouch and touch cancel cannot issue remote scroll or click", () => {
  const tracker = createBrowserTouchTracker();
  tracker.start([touchPoint(1, 20, 200)], 100);
  tracker.start([touchPoint(1, 20, 200), touchPoint(2, 80, 200)], 110);
  tracker.move([touchPoint(1, 20, 100), touchPoint(2, 80, 260)], 120);
  expect(tracker.end(1, [touchPoint(1, 20, 100)], 130)).toBeNull();
  expect(tracker.end(0, [touchPoint(2, 80, 260)], 140)).toBeNull();
  expect(tracker.shouldSuppressClick(150)).toBe(true);
  tracker.start([touchPoint(3, 30, 30)], 160);
  tracker.cancel(170);
  expect(tracker.end(0, [touchPoint(3, 30, 5)], 180)).toBeNull();
  expect(tracker.shouldSuppressClick(181)).toBe(true);
  tracker.start([touchPoint(4, 30, 30)], 190);
  expect(tracker.end(0, [touchPoint(4, 30, 31)], 200)).toBeNull();
  expect(tracker.shouldSuppressClick(201)).toBe(false);
});

test("horizontal movement, mismatched IDs and short drags never send an accidental scroll or click", () => {
  const tracker = createBrowserTouchTracker();
  tracker.start([touchPoint(1, 20, 40)], 100);
  expect(tracker.end(0, [touchPoint(1, 80, 60)], 110)).toBeNull();
  expect(tracker.shouldSuppressClick(111)).toBe(true);
  tracker.start([touchPoint(2, 20, 40)], 120);
  expect(tracker.end(0, [touchPoint(3, 20, 10)], 130)).toBeNull();
  expect(tracker.shouldSuppressClick(131)).toBe(true);
  tracker.start([touchPoint(4, 20, 40)], 140);
  expect(tracker.end(0, [touchPoint(4, 20, 27)], 150)).toBeNull();
  expect(tracker.shouldSuppressClick(151)).toBe(true);
});

test("fast large swipe remains within server scroll limits", () => {
  const tracker = createBrowserTouchTracker();
  tracker.start([touchPoint(1, 10, 1200)], 0);
  expect(tracker.end(0, [touchPoint(1, 10, 0)], 10)?.dy).toBe(1600);
});
