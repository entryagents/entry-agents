import { sanitizeInternalRedirect } from "../redirect-safety";

const defaultCallback = "/chats";

export function resolveLoginDestination(next: string | string[] | undefined) {
  const rawNext = Array.isArray(next) ? next[0] : next;
  const callbackUrl = sanitizeInternalRedirect(rawNext, defaultCallback);
  return {
    callbackUrl,
    // An explicit destination (even empty or invalid) is not the ordinary
    // public entry flow. Preserve its existing redirect/fallback behavior.
    onboardNewUser: next === undefined && callbackUrl === defaultCallback,
  };
}

export function buildSocialSignInPayload(
  provider: "vercel" | "github" | "google",
  callbackURL: string,
  onboardNewUser = false,
) {
  return {
    provider,
    callbackURL,
    // Better Auth chooses this only after its server creates a new user.
    // Existing accounts and every non-default destination continue normally.
    ...(onboardNewUser && callbackURL === defaultCallback
      ? { newUserCallbackURL: "/get-started?next=%2Fchats" }
      : {}),
  };
}
