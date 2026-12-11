import {
  buildAgentBrowserCommand,
  normalizeAgentBrowserUrl,
  parseFrameOutput,
} from "./agent-browser-commands";
import { expect, test } from "bun:test";
import { formatPickedForChat, parsePreviewMessage } from "./bridge-messages";
import { classifyEmbedding, injectBridge } from "./inject-bridge";

const headers = (h: Record<string, string>) => ({
  get: (k: string) => h[k.toLowerCase()] ?? null,
});

test("parsePreviewMessage accepts valid channel messages only", () => {
  expect(
    parsePreviewMessage({
      channel: "entry-preview",
      type: "error",
      text: "x",
      at: 1,
    }),
  ).not.toBeNull();
  expect(parsePreviewMessage({ type: "error", text: "x", at: 1 })).toBeNull();
  expect(
    parsePreviewMessage({ channel: "entry-preview", type: "nope" }),
  ).toBeNull();
  expect(parsePreviewMessage("hi")).toBeNull();
});

test("injectBridge adds base and script after head", () => {
  const out = injectBridge(
    "<html><head><title>t</title></head></html>",
    "https://a.dev/x",
  );
  expect(out.indexOf("<base")).toBeLessThan(out.indexOf("<title>"));
  expect(out).toContain("__entryPreviewBridge");
  expect(injectBridge("<p>hi</p>", "https://a.dev").startsWith("<base")).toBe(
    true,
  );
});

test("classifyEmbedding detects blockers and errors", () => {
  expect(
    classifyEmbedding(200, headers({ "x-frame-options": "DENY" })).embeddable,
  ).toBe(false);
  expect(
    classifyEmbedding(
      200,
      headers({ "content-security-policy": "frame-ancestors 'self'" }),
    ).embeddable,
  ).toBe(false);
  expect(classifyEmbedding(502, headers({})).reason).toContain("502");
  expect(classifyEmbedding(200, headers({})).embeddable).toBe(true);
});

test("formatPickedForChat includes selector and html", () => {
  const text = formatPickedForChat(
    {
      type: "picked",
      selector: "#a",
      tag: "div",
      text: "hi",
      html: "<div id=a>hi</div>",
      rect: { w: 1, h: 2 },
      style: { color: "red", background: "blue", font: "12px x" },
    },
    "http://x",
  );
  expect(text).toContain("Selector: #a");
  expect(text).toContain("<div id=a>");
});

test("normalizeAgentBrowserUrl accepts web urls only", () => {
  expect(normalizeAgentBrowserUrl("example.com")).toBe("https://example.com/");
  expect(normalizeAgentBrowserUrl("file:///x")).toBeNull();
  expect(normalizeAgentBrowserUrl("a b")).toBeNull();
});

test("buildAgentBrowserCommand quotes input and rounds coordinates", () => {
  expect(buildAgentBrowserCommand({ op: "type", text: "it's" })).toContain(
    `'it'"'"'s'`,
  );
  expect(buildAgentBrowserCommand({ op: "click", x: 10.4, y: 5.6 })).toContain(
    "mouse move 10 6",
  );
  expect(buildAgentBrowserCommand({ op: "open", url: "ftp://x" })).toBeNull();
});

test("parseFrameOutput splits image and url", () => {
  const img = "A".repeat(120);
  expect(parseFrameOutput(`${img}\nhttps://x.dev/\n`)).toEqual({
    image: img,
    url: "https://x.dev/",
  });
  expect(parseFrameOutput("error")).toBeNull();
});
