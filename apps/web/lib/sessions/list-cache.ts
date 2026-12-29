import { FetchError } from "@/lib/swr";

const ACTIVE_ENDPOINT = "/api/sessions?status=active";
const ALL_ENDPOINT = "/api/sessions";

export function sessionListCacheKey(
  viewerId: string | null | undefined,
  includeArchived = false,
) {
  return viewerId
    ? ([includeArchived ? ALL_ENDPOINT : ACTIVE_ENDPOINT, viewerId] as const)
    : null;
}

export function sessionListCacheMatcher(viewerId: string | null | undefined) {
  return (key: unknown): boolean =>
    Boolean(
      viewerId &&
      Array.isArray(key) &&
      key.length === 2 &&
      (key[0] === ACTIVE_ENDPOINT || key[0] === ALL_ENDPOINT) &&
      key[1] === viewerId,
    );
}

export class SessionListIdentityError extends Error {
  constructor() {
    super("Account changed. Refresh the session list.");
    this.name = "SessionListIdentityError";
  }
}

export function requireSessionListIdentity<T extends { userId?: string }>(
  data: T,
  viewerId: string,
): T {
  if (!viewerId || data.userId !== viewerId)
    throw new SessionListIdentityError();
  return data;
}

export function isSessionListAuthorityError(error: unknown): boolean {
  return (
    error instanceof SessionListIdentityError ||
    (error instanceof FetchError &&
      (error.status === 401 || error.status === 403))
  );
}
