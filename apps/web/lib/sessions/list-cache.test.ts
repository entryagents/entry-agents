import { expect, test } from "bun:test";
import { FetchError } from "@/lib/swr";
import {
  isSessionListAuthorityError,
  requireSessionListIdentity,
  sessionListCacheKey,
  sessionListCacheMatcher,
} from "./list-cache";

test("list keys separate exact viewer and active/all view, match only that viewer's session list", () => {
  const active = sessionListCacheKey("viewer-a");
  const all = sessionListCacheKey("viewer-a", true);
  expect(active).not.toEqual(all);
  expect(active).not.toEqual(sessionListCacheKey("viewer-b"));
  expect(sessionListCacheKey(null)).toBeNull();
  const matches = sessionListCacheMatcher("viewer-a");
  expect(matches(active)).toBe(true);
  expect(matches(all)).toBe(true);
  expect(matches(sessionListCacheKey("viewer-b"))).toBe(false);
  expect(matches(["/api/sessions/session-0/chats", "viewer-a"])).toBe(false);
  expect(matches(["/api/billing/me", "viewer-a"])).toBe(false);
  expect(matches("/api/sessions")).toBe(false);
  expect(sessionListCacheMatcher(null)(active)).toBe(false);
});
test("only exact server identity receipt accepted; auth/mismatch hide cached authority", () => {
  expect(
    requireSessionListIdentity(
      { userId: "viewer-a", sessions: [] },
      "viewer-a",
    ),
  ).toEqual({ userId: "viewer-a", sessions: [] });
  for (const data of [{ userId: "viewer-b" }, {}]) {
    try {
      requireSessionListIdentity(data, "viewer-a");
      throw new Error("Expected rejection");
    } catch (error) {
      expect(isSessionListAuthorityError(error)).toBe(true);
    }
  }
  expect(
    isSessionListAuthorityError(new FetchError("Not authenticated", 401)),
  ).toBe(true);
  expect(isSessionListAuthorityError(new FetchError("Forbidden", 403))).toBe(
    true,
  );
  expect(isSessionListAuthorityError(new FetchError("Unavailable", 503))).toBe(
    false,
  );
});
