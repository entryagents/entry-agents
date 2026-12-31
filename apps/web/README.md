# Entry Agents web runtime

Entry Agents is the web editor and agent workspace for entry-agents.dev. The editor can start from a blank Workspace, uploaded files, or an optional GitHub repository. The public runtime uses Entry Gateway for model routing and boxd for private Workspaces.

## Environment

Required for the editor and agent runtime:

| Variable | Purpose |
|---|---|
| `POSTGRES_URL` | Session, chat, usage, and billing data. |
| `BETTER_AUTH_SECRET` | Session signing and encryption. |
| `BETTER_AUTH_URL` | Canonical auth origin. |
| `NEXT_PUBLIC_SITE_URL` | Canonical public URL and metadata. |
| `GATEWAY_BASE_URL` | Entry Gateway base URL. |
| `GATEWAY_API_KEY` | Entry Gateway authentication. |
| `BOXD_API_KEY` or `BOXD_TOKEN` | boxd Workspace authentication. |

`BOXD_BASE_URL` is optional and only needed for a non-default boxd cluster. `PARALLEL_API_KEY` enables the agent web-search tool but is not needed for file editing, shell commands, or normal web fetches. Sign-in provider variables are needed for the enabled OAuth buttons. GitHub App variables are optional until a user connects a repository or uses Git delivery features. See `.env.example` for the complete inventory.

There is no separate sandbox or Workspace charge in the product pricing model. Credits are used for model usage through Entry Gateway.

### Optional dynamic web search

Deployment administrators can set `WEB_SEARCH_POLICY=dynamic` and a server-side
`EXA_API_KEY` to opt public search queries into Exa. The default remains Parallel
Fast ($1/1,000 requests at the published list rate). Dynamic selects Exa Lite
($4/1,000) for technical sources and Exa Auto ($7/1,000) for comparison/research,
with fresher and general lookups staying on Parallel. These are routing
heuristics, not benchmark results. Fixed `exa-lite` and `exa-auto` are also
supported. Set `WEB_SEARCH_MAX_COST_MICRO_USD` explicitly: `5000` allows Lite
plus Parallel fallback, `8000` permits Auto plus Parallel; omitted/invalid
values use `1000`, and `0` disables paid calls. The hard per-call ceiling is
`8000` ($0.008 at published prices), including every attempted request.
Fallback occurs at most once to the other provider for transient failures or
empty results, sharing a single 15-second deadline. Search is never fanned out.
No cross-user query/result cache is maintained. This cap is an estimate per
tool call, not a monthly budget, billing guarantee, or verified grant balance;
configure provider-side credit/spend limits before activation. Never send
secrets or private repository content in public search queries. Known runtime
secrets and high-confidence literal credential forms are blocked before sending
requests, and credential-shaped provider result fields are omitted/redacted.
This is a safety net, not comprehensive detection of private data. Provider
responses are streamed with a 256,000-byte decoded body limit before JSON parsing.

References: [Parallel search modes](https://docs.parallel.ai/search/modes),
[Exa search API](https://exa.ai/docs/reference/search),
[Exa pricing](https://exa.ai/pricing/).

### Unconfirmed Boxd allocation: safe support diagnosis

An unconfirmed allocation consumes capacity conservatively. An authenticated
Entry admin can use the **read-only** GET
`/api/admin/sandbox-admission-diagnosis?userId=<owner>&sessionId=<session>`
to inspect the exact reservation. The endpoint scopes the receipt to both
the owning user and session, checks Boxd by its persisted stable name, and
returns a redacted observation (not provider IDs, tokens, archive contents,
or other owners' records).

- `lookup-unavailable`: retry diagnosis later; the provider did not prove absence.
- `absent-at-lookup-only`: a point-in-time provider 404 is not proof that an
  earlier create request cannot still complete.
- `matching-provider-object-initialization-unverified`: the expected named
  machine and vCPU count exist; its workspace bootstrap and R2 restore have
  **not** been established as complete.
- `alias-conflict` / `identity-or-size-mismatch` / `receipt-incomplete`:
  retain the reservation and escalate for investigation.
- HTTP 409 `changed-during-lookup`: reread; do not act on stale observations.
- `waiting` or `no-receipt` for an exact owned session can include
  `overdueRetainedBoxdMachineCount`: account-wide distinct IDs with at least
  one overdue active reference and no recorded work or cleanup lease (null
  means unavailable). This is not a count of confirmed live/idle VMs and
  does not establish that those references caused a capacity refusal or
  can be removed. A missing/mismatched owner-session pair stays HTTP 404.

The endpoint does not wake, resize, allocate, release, publish or delete
anything. Do not delete the receipt based on age, a 404, a matching machine,
or a completed workflow alone. Existing receipts do not retain the original
dispatch workspace fingerprint or authoritative dispatch settlement proof.
A safe recovery requires proving dispatch settlement, exact receipt and
owner/workspace identity, and successful initialization/verified restore (or
a verified backup followed by confirmed deletion of that exact provider
object). Only then should a separately implemented, fenced recovery
transaction publish or release the receipt. Until that exists, support
diagnosis is not automatic recovery.

### Future allocation evidence (migration 0102)

New reservations retain a versioned dispatch receipt, not credentials or
presigned URLs. It records an immutable SHA-256 workspace digest (the
mutable provisioning run pointer is excluded and the originating run is
stored separately), expected lifecycle/runtime, archive pointer digest,
exact workspace scope, source-machine digest, SHA-256 and archive size when
known. A legacy reservation has no such evidence and remains quarantined.

The state machine is one-way:

1. `reserved`: no recorded create dispatch. A verified pre-dispatch release
   requires the exact current reservation token and this phase.
2. `dispatching`: a transaction checked current workspace/ownership and
   committed BEFORE the actual provider create. No second dispatch,
   time-based release, or publication without a candidate record.
3. `candidate-returned`: direct SDK create returned a machine ID and the
   receipt was written BEFORE any readiness, resize, bootstrap or archive
   restoration. Duplicate identical receipts are idempotent; an inconsistent
   candidate is refused. A lost lifecycle owner records the receipt but stops
   initialization. The original owner can publish only that exact candidate
   after successful setup with the existing fenced publication transaction.

The SDK can return a partial create response (zero resources and null org),
which is recorded as unknown rather than exact identity. Endpoint identity
is only recorded for explicit sanitized HTTPS configuration. Account identity
is digested, zone is observed via the pinned SDK, both bounded best-effort;
the pre-create default organization remains unverified. No new recovery
eligibility is inferred from these fields. A timed-out or name-colliding
create has no candidate receipt and is never reissued or adopted by name.

For a **future** recovery workflow, require definitive terminal origin run
and settled provider dispatch, exact recorded candidate ID/name, explicit
endpoint/region/account and verified organization, independently confirmed
resources and isolation, unchanged workspace digest/lifecycle/runtime, and
globally exclusive candidate identity/no alias. Acquire a new CAS recovery
owner under the same user/session/admission locks plus provider-identity
serialization. Existing candidate only (never create/resize); verify the
retained immutable archive's original owner/project/session/machine/SHA/size,
validate archive paths, restore into a separate staging directory so existing
files are retained, verify restored content, recheck ownership/identity, then
publish transactionally. Any ambiguity or failure retains the receipt.

For a dispatched request without a candidate ID (including timeout/late
create), a name-only match, the origin workflow ending, and a single 404 are
all insufficient. Require an authoritative provider request-settlement and
identity receipt or operator investigation; do not create another VM,
release capacity, or delete anything by inference. Migration 0102 does
not backfill unverifiable evidence; the admin diagnosis remains read-only.

Pinned SDK 0.2.14 exposes create(name, org, config), no idempotency key or
explicit region in that call; its retry policy expressly excludes timeouts
because the operation may have applied. See
https://docs.boxd.sh/reference/typescript-sdk and
https://docs.boxd.sh/use-cases/oss-integrations/rex for provider guidance on
timeouts and regional name uniqueness. Region routing is not inferred from
name uniqueness.

R2 recovery must also distinguish a confirmed immutable generation from
an ambiguous upload. Use unique generation/write IDs, conditional create-once
`If-None-Match: *` with immutable generation/SHA/byte-length metadata,
read back and verify the object, then CAS the database pointer from its
expected prior generation. Preserve the previous verified generation
through validation and publication. A negative HEAD/GET only describes the
object at that instant; it cannot settle a still-in-flight earlier PUT.
Stage extraction separately and validate every archive path and checksum
before changing the workspace pointer. This foundation does **not** change
the existing upload or restore paths. See
https://developers.cloudflare.com/r2/reference/consistency/ and
https://developers.cloudflare.com/r2/api/s3/conditional-operations/.

Native-snapshot creation in the admitted Boxd path is deliberately refused
before dispatch until the receipt can identify the native snapshot source
and ensure a single actual create. This prevents the legacy adapter's
snapshot-error-to-fresh-create fallback from spending twice after an
ambiguous timeout. The current app admission path uses retained R2 archives,
not native snapshot create. SDK 0.2.14 also exposes no create-time immutable
labels or idempotency key. Guest environment variables are mutable/exposed
and are not ownership proof. A future SDK's verified immutable intent
marker or an opaque per-intent name could strengthen positive identity,
but still would not settle a negative lookup while a request is in flight.

Admitted allocation connections use a separate cached SDK client with
`maxRetries: 0`. The pinned SDK defaults to two retries on connection
failures (although not on timeout), and an unavailable response must not
create another uncertain dispatch. Ordinary non-allocation connections keep
their existing retry policy. This bounds retries at the client boundary;
it does not establish server-side operation settlement.

A fresh durable admission never adopts an existing machine discovered by
name: it fails before provider start, wake, resize, or initialization. Every
new allocation publication requires the actual candidate-returned receipt
and exact machine ID/name. Reserved, legacy, and dispatch-only receipts
remain quarantined. Existing sessions with a persisted machine ID use
the separate reconnect path; do not retrofit a candidate receipt from a
name match. During rollout, account for older in-flight worker versions
which predate dispatch receipts; a new version cannot manufacture their
missing proof.
