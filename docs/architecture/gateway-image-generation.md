# Gateway image generation: staged integration

The language catalog and image catalog are distinct. Only a unique, image-only
`openai-images` catalog entry with an explicitly supported size, default size and
positive fixed integer-microUSD retail price can be selected as the platform
image default. If the gateway publishes a fixed quality, the admin sees it.
These prices are the **Entry retail tariff**, not proof of the upstream
provider's actual bill. No price is inferred from text-token rates.

## Configuration and capability

Settings → Admin → Models → Image generation selects or disables the default.
Selection is admin-only, rejects ineligible/ambiguous entries, and is never
used to resolve a language model. Disabling remains possible during a catalog
outage. A stale/missing model or unavailable storage does not authorize any
fallback provider.

The migration is **not active**. The runtime has a hard false shared-reservation
prerequisite; setting `ENTRY_GATEWAY_IMAGE_GENERATION_ENABLED=true` alone cannot
activate paid gateway images. Existing explicitly configured legacy direct
image service remains available when migration is not requested. Once migration
is requested, the runtime never falls back to legacy/direct inference.
Customer-facing tool failures are fixed generic messages; historical failed
image output has a sanitized outbound model projection, with original stored
messages left intact.

## One effect / one receipt / one owned asset

1. Before dispatch, check current default, eligible model, supported aspect size,
   concrete tier access and balance/window/turn budgets.
2. Claim the stable hashed owner/session/chat/run/message/tool-call identity
   with owner-row locking. An unresolved operation on the same message cannot
   be silently reissued through another tool-call ID. Unresolved claims retain
   holds across messages and time. Do not auto-release an unknown result.
3. Single authenticated gateway POST uses the exact configured size and retail
   price cap and stable operation id. Validate receipt ID and header, operation,
   model, count=1, exact microUSD tariff and bounded direct PNG bytes. Never
   follow provider URLs. No paid provider retry or fallback is authorized.
4. Persist verified gateway receipt independent of asset/ledger success.
5. Create an exact private R2 asset candidate keyed by owner hash, operation
   and SHA256. Persist the candidate before conditional create-once PUT.
   Require an authenticated bounded exact read-back of its bytes and digest;
   a failed PUT acknowledgement is not delivery evidence. No public Blob,
   data URL, or presigned URL is returned to the chat by the gateway path.
6. Mark the persisted private candidate verified, then atomically settle it
   with the same owner-locked credit lot accounting, exact microdollar carry,
   one unique billing reference and one attributed image usage event. The
   customer-facing tool result contains an authenticated app asset URL and
   the retail cost; local PNG bytes are passed only for an explicit workspace
   write and never in the UI tool output. The app read route checks exact
   owner, current chat/session, settled receipt, pointer identity, and repeats
   bounded digest verification. Response is private/no-store.
7. A lost acknowledgement retries database operations only. No charge before
   valid receipt + verified asset. A verified receipt without settled funds
   remains durable; resolving it never means regenerating blindly.

The image-only reservation protects competing image dispatches, but current
language/subagent/tool debit producers are not yet all participants in the
same pre-dispatch reserve/settle authority. A real disposable PostgreSQL test
proves a language debit can consume the funds held by an image claim. The
image settlement then refuses a negative non-admin account and preserves
verified provider receipt + verified artifact. This is **why the gate is hard
disabled**, not a solved global budget race.

Before activation:

- Integrate and validate the unified owner-scoped authorization and reserve/
  settle authority for every paid effect, including live plan/window checks
  under the relevant authority. Retain unknown outcomes without unproved
  refunds/releases or automatic regeneration. Complete explicit receipt
  recovery/settlement UI and cleanup lifecycle. A settled generation whose
  assistant checkpoint/delivery was lost must be recoverable from its
  durable owner-scoped asset/receipt before allowing a changed tool-call id
  to generate again in the same logical turn; a fresh id alone is not
  renewed user authorization.
- Verify the exact configured R2 bucket is private (including Workers/domain
  routes), the real storage/provider contracts and bounded runtime behavior.
  Existing workspace R2 credential scope is reused; no new bucket or secret
  is presumed. Define retention/deletion tied to chat/account lifecycle and
  reconciliation of orphaned staged assets. Shared-link image access is
  deliberately not enabled.
- Ensure gateway model configs pin actual safe provider size/quality and
  known retail tariffs. Upstream cost may include prompt tokens or other
  components; provider usage and customer retail accounting remain distinct.
- Run pinned CI, preview, and approved minimal end-to-end tests. Do not
  spend credits just to verify an unshipped foundation.
