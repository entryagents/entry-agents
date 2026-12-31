import { describe, expect, test } from "bun:test";
import { returnToChatFromCapacityStop } from "./workspace-capacity-return";

describe("return from workspace capacity stop", () => {
  test.each([
    { isDesktopLayout: false, expanded: false },
    { isDesktopLayout: false, expanded: true },
    { isDesktopLayout: true, expanded: true },
  ])("closes the overlay before focusing: %p", (layout) => {
    const events: string[] = [];
    returnToChatFromCapacityStop({
      ...layout,
      closeWorkspace: () => events.push("close"),
      focusComposer: () => events.push("focus"),
    });
    expect(events).toEqual(["close", "focus"]);
  });

  test("preserves a visible desktop split while focusing chat", () => {
    const events: string[] = [];
    returnToChatFromCapacityStop({
      isDesktopLayout: true,
      expanded: false,
      closeWorkspace: () => events.push("close"),
      focusComposer: () => events.push("focus"),
    });
    expect(events).toEqual(["focus"]);
  });
});
