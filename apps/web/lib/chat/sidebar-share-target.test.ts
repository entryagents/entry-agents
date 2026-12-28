import { expect, test } from "bun:test";
import { resolveSidebarShareChatId } from "./sidebar-share-target";

test("sidebar share targets the actual confirmed active chat, not the newest child", () => {
  const row = { id: "session-a", latestChatId: "latest" };
  const older = { sessionId: "session-a", chatId: "older" };
  expect(resolveSidebarShareChatId(row, older)).toBe("older");
  expect(resolveSidebarShareChatId(row, null)).toBe("latest");
  expect(
    resolveSidebarShareChatId(row, { sessionId: "session-b", chatId: "other" }),
  ).toBe("latest");
  expect(resolveSidebarShareChatId(row, "unresolved")).toBeNull();
  expect(
    resolveSidebarShareChatId({ ...row, latestChatId: null }, null),
  ).toBeNull();
});
