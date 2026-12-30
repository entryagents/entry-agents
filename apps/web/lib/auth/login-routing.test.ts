import { expect, test } from "bun:test";
import {
  buildSocialSignInPayload,
  resolveLoginDestination,
} from "./login-routing";

const providers = ["google", "github", "vercel"] as const;
const cases = [
  [undefined, "/chats", true],
  ["/chats", "/chats", false],
  ["/chats/demo", "/chats/demo", false],
  ["/pricing?plan=builder#passes", "/pricing?plan=builder#passes", false],
  ["/desktop/approve?state=fixture", "/desktop/approve?state=fixture", false],
  ["/get-started?step=github", "/get-started?step=github", false],
  ["https://outside.invalid/chats", "/chats", false],
  ["//outside.invalid/chats", "/chats", false],
  ["/\\outside.invalid", "/chats", false],
  ["", "/chats", false],
  [[], "/chats", false],
  [["/pricing", "/chats"], "/pricing", false],
] as const;

for (const [next, callbackURL, onboardNewUser] of cases) {
  test(`login destination ${JSON.stringify(next)} preserves callback and onboarding intent`, () => {
    const resolved = resolveLoginDestination(
      typeof next === "string" || next === undefined ? next : [...next],
    );
    expect(resolved).toEqual({ callbackUrl: callbackURL, onboardNewUser });
    for (const provider of providers) {
      expect(
        buildSocialSignInPayload(
          provider,
          resolved.callbackUrl,
          resolved.onboardNewUser,
        ),
      ).toEqual({
        provider,
        callbackURL,
        ...(onboardNewUser
          ? { newUserCallbackURL: "/get-started?next=%2Fchats" }
          : {}),
      });
    }
  });
}

test("shared sign-in default and mistaken opt-in preserve special destinations", () => {
  for (const provider of providers) {
    expect(buildSocialSignInPayload(provider, "/chats")).toEqual({
      provider,
      callbackURL: "/chats",
    });
    for (const callbackURL of ["/pricing", "/chats/demo", "/desktop/approve"]) {
      expect(buildSocialSignInPayload(provider, callbackURL, true)).toEqual({
        provider,
        callbackURL,
      });
    }
  }
});
