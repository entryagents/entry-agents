import { expect, test } from "bun:test";
import { buildExtraBrowserCommand } from "./browser-extra-actions";

test("find builds a semantic locator command with name and fill text", () => {
  expect(
    buildExtraBrowserCommand({
      action: "find",
      findBy: "role",
      value: "button",
      findAction: "click",
      findName: "Submit",
    }),
  ).toEqual({
    ok: true,
    cmd: "agent-browser find role 'button' click --name 'Submit'",
  });
  expect(
    buildExtraBrowserCommand({
      action: "find",
      findBy: "label",
      value: "Email",
      findAction: "fill",
      target: "a@b.co",
    }),
  ).toEqual({
    ok: true,
    cmd: "agent-browser find label 'Email' fill 'a@b.co'",
  });
});

test("extra actions validate required inputs and escape quotes", () => {
  expect(buildExtraBrowserCommand({ action: "drag", target: "#a" }).ok).toBe(
    false,
  );
  expect(
    buildExtraBrowserCommand({ action: "set_color_scheme", value: "blue" }).ok,
  ).toBe(false);
  expect(
    buildExtraBrowserCommand({ action: "dblclick", target: "it's" }),
  ).toEqual({
    ok: true,
    cmd: "agent-browser dblclick 'it'\\''s'",
  });
  expect(buildExtraBrowserCommand({ action: "snapshot_delta" })).toEqual({
    ok: true,
    cmd: "agent-browser snapshot -i --delta",
  });
});
