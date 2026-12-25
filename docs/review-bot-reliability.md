# Review bot reliability and budget

## Publication contract

Agent chat narration, reasoning, tool calls/results, quota errors, and progress-only responses stay in Entry. Public review posts require an explicit terminal structured review. Custom mentions use a distinct reply schema, not a transcript fallback. A malformed output must fail without posting or claiming success. Review the actual desired head SHA and reject stale heads. Repo write and app installation permission must both be verified. Keep a per-run posting marker, acquire leases, reconcile ambiguous responses, and confirm publication before marking a review complete.

## Next stage: faster reviews without sacrificing correctness

1. Record authorized webhook delivery ID and event metadata in a durable inbox before acknowledging. Return 2xx promptly. Deduplicate redeliveries by delivery ID.
2. Coalesce automatic synchronize events by repository/PR after a 60–120s quiet period. Uniquely key a standard job by installation, repository, PR and head SHA. Key explicit mentions separately by comment ID. Recheck the active head before inference; mark superseded pending jobs instead of paying for them. Do not cancel a running external side effect blindly.
3. Choose one authorized configured payer and reserve budget atomically before a review runs. Reject ambiguous/conflicting configurations. Apply rate and concurrency limits; failed runs must not retry unboundedly.
4. Collect deterministic changed files, previous review state, current checks and repository constraints. Compare the previous reviewed SHA to current head; fall back to full PR diff when history diverges or comparison is incomplete. Only start a sandbox for explicitly enabled checks against a pinned, isolated commit with scoped permissions. Never execute untrusted repository code with credentials or broad access.
5. Use a gateway-compatible structured final-result contract; validate in the server. If supported and budget permits, allow a bounded schema repair without re-running tool work. No inferred approval from empty text or tool errors.
6. Add durable publication outbox states: ready, attempted, unknown, confirmed, failed. Persist normalized payload and hash, run marker and attempt metadata; reconcile unknown results before any second post. Separate review generation from post delivery and avoid automatically claiming earlier findings were fixed simply because they did not recur.
7. Track distinct reviewed PR heads, generated/posted/failed states, latency, cache reads/misses, model and sandbox cost, repeat/superseded requests, unconfirmed delivery, and false-positive feedback.

## Rollout

Test webhook redelivery, two simultaneous config owners, head updates during review, malformed/partial output, progress-only responses, provider quota errors, stale and ambiguous POST results (including response lost after success), lease expiry, comment-vs-review routing, and authorized/unauthorized app installations using mocked GitHub and model adapters. Confirm the bot publishes exactly the validated content to a disposable private PR with a capped canary. Never test against real customer PRs without appropriate authorization.

Sources:
- https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks
- https://docs.github.com/en/rest/commits/commits?apiVersion=2022-11-28#compare-two-commits
- https://docs.github.com/en/rest/pulls/reviews?apiVersion=2022-11-28
- https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data
