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
