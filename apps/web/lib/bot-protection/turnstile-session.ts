import "server-only";
import type { TurnstileIdentity } from "./turnstile";

/** The existing route authentication remains authoritative. Here we bind
 * bot attestations to the exact Better Auth session, not a client-supplied ID. */
export async function readTurnstileIdentity(
  headers: Headers,
): Promise<TurnstileIdentity | null> {
  try {
    const { auth } = await import("@/lib/auth/config");
    const session = await auth.api.getSession({
      headers,
      query: { disableCookieCache: true },
    });
    const userId = session?.user?.id;
    const sessionId = session?.session?.id;
    if (
      !userId ||
      !sessionId ||
      session?.session?.userId !== userId ||
      userId.length > 256 ||
      sessionId.length > 256
    )
      return null;
    return { userId, sessionId };
  } catch {
    return null;
  }
}
