import "server-only";
export type IngressIdentity = { userId: string; sessionId: string };
/** Re-read the exact authenticated session; do not use request-supplied IDs. */
export async function readIngressIdentity(
  headers: Headers,
): Promise<IngressIdentity | null> {
  try {
    const { auth } = await import("@/lib/auth/config");
    const session = await auth.api.getSession({
      headers,
      query: { disableCookieCache: true },
    });
    const sessionId = session?.session?.id;
    const userId = session?.user?.id;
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
