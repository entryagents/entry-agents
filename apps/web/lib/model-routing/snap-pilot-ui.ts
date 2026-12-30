/** Local SWR-only account key; no fetcher or endpoint. A confirmed
 * revocation stays authoritative in this tab until a new explicit consent
 * is acknowledged for that same account, even if a remote catalog is stale. */
export function snapPilotRevocationKey(accountId?: string | null) {
  return accountId
    ? (["entry:local:snap-pilot-revocation", accountId] as const)
    : null;
}

/** A stale model catalog must never expose another account's private pilot
 * or override the platform Auto switch. The server remains authoritative. */
export function canShowSnapPilotAutoPreview(input: {
  interactive: boolean;
  globalAutoEnabled: boolean;
  accountId?: string | null;
  previewAccountId?: string | null;
  admin: boolean;
  loading?: boolean;
  failed?: boolean;
}): boolean {
  return (
    input.interactive &&
    !input.globalAutoEnabled &&
    input.admin &&
    !input.loading &&
    !input.failed &&
    Boolean(input.accountId) &&
    input.previewAccountId === input.accountId
  );
}

/** An SSR catalog contains language models, never a private pilot receipt.
 * Don't heal a saved Auto before fresh catalog/auth state arrives. Once
 * resolved, only the authenticated interactive owner with exact preview
 * capability may retain it; revoked/off/unrelated contexts heal normally. */
export function shouldDeferAutoModelHealing(input: {
  modelId?: string | null;
  catalogResolving: boolean;
  catalogFailed?: boolean;
  authLoading: boolean;
  authFailed?: boolean;
  interactive: boolean;
  admin: boolean;
  accountId?: string | null;
  sessionOwnerId?: string | null;
  previewAccountId?: string | null;
}): boolean {
  if (input.modelId !== "auto") return false;
  if (input.catalogFailed || input.authFailed) return false;
  if (input.catalogResolving || input.authLoading) return true;
  return (
    input.interactive &&
    input.admin &&
    Boolean(input.accountId) &&
    input.accountId === input.sessionOwnerId &&
    input.accountId === input.previewAccountId
  );
}
