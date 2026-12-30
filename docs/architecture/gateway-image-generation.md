# Gateway image generation: staged integration

Image and language catalogs are distinct. Image entries require an explicit
image-only discriminator, the openai-images protocol and valid integer-microUSD
retail tariffs. A price matrix advertises exact size × quality tuples with a
version and explicit default tuple; the headline price is that default, not
necessarily the cheapest. Older fixed-price routes remain supported. Retail
tariffs are not proof of upstream charges and are never inferred from token rates.

## Configuration and capability

Settings → Admin → Models → Image generation controls the global allowlist,
default model, and Free, Sprint, Builder and Scale availability/defaults.
Policies begin disabled; unknown or malformed policy data denies access.
An inherited tier default is valid only when the globally enabled current
catalog model is also allowed for that tier. Admins remain subject to the
global switch and enabled live model catalog. Restrictive changes and clearing
stale preferences remain possible during catalog outages; expansion requires
a live eligible model.

The chat's language model selector contains only its text-model, context and
usage controls. Settings → Models exposes a separate Image model preference
only while gateway generation is active and the current catalog and account
allow an image model. While paused or unavailable, the field stays hidden and
no saved personal preference is changed. Choosing a model saves a user-owned
image preference without changing the language model; clearing it explicitly
uses the plan default. A stale or disallowed personal model never silently
switches to an admin default or another paid provider. Only a user without a personal
choice inherits an eligible tier default. Free plan access requires explicit
policy plus the existing Free capacity and credit gates. Agent tools may specify
a supported quality, and every requested size/quality is quoted exactly before
dispatch, with no automatic quality fallback.

The direct image command contract is staged offline: immutable owner/chat/
message/command identity, prompt, selected model, size/quality and quote version;
no language inference or sandbox. No clickable direct send is exposed until
durable command admission, shared budget holds and delivery recovery are ready.

The migration is **not active**. The runtime has a hard false shared-reservation
prerequisite; setting ENTRY_GATEWAY_IMAGE_GENERATION_ENABLED=true alone cannot
activate paid gateway images. Existing explicitly configured legacy direct
image service remains available only when gateway migration is not requested,
no personal gateway model was saved, and no explicit quality was requested.
Admin staging configuration does not itself shut down legacy generation.
Gateway requests never fall back to legacy/direct inference.
Customer-facing tool failures are fixed generic messages; historical failed
image output has a sanitized outbound model projection, with original stored
messages left intact.

## One effect / one receipt / one owned asset

1. Before dispatch, check exact personal model or eligible tier default, supported size/quality,
   concrete tier access and balance/window/turn budgets.
2. Claim the stable hashed owner/session/chat/run/message/tool-call identity
   with owner-row locking. An unresolved operation on the same message cannot
   be silently reissued through another tool-call ID. Unresolved claims retain
   holds across messages and time. Do not auto-release an unknown result.
3. Single authenticated gateway POST uses the exact selected size, quality, quote version and retail
   price cap and stable operation id. Validate receipt ID and header, operation,
   model, matrix tuple/version, count=1, exact microUSD tariff and bounded direct PNG bytes. Never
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
7. A lost acknowledgement retries database operations only. No paid charge before
   valid receipt + verified asset. A verified receipt without settled funds
   remains durable; resolving it never means regenerating blindly.
8. If generation fails, an exact, authenticated metadata-only
   `/v1/images/operation-status` lookup can prove the canonical provider
   refused eligibility before any provider dispatch. Only a matching
   operation, model, size, quality, quote version, original retail quote,
   gateway receipt and explicit zero images/zero cost qualifies. The exact
   managed gateway endpoint digest is pinned in the original shared
   hold and quote; changed gateway origin, unauthorized lookup, generic
   errors, timeout, uncertain outcomes and mismatches do not release credit.
   The zero journal and terminal refused attempt commit atomically, with no
   asset, paid usage row or result publication. An exact same-run replay
   can reconcile the original refusal without repeating generation. This
   is not a general refund, successful-image recovery, or a background
   reconciliation worker.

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
- New coordinated attempts persist the immutable matrix tuple, quote version
  and gateway endpoint digest (migration 0116) alongside the operation's
  existing model and tariff. Historical attempts have no such quote and
  cannot obtain a refusal release. Complete stable server-owned logical
  operation identity across workflow segments and lost successful delivery,
  plus a durable recovery scheduler for claims without replay. The existing
  refusal route does not attest a successful image or recover its bytes.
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
