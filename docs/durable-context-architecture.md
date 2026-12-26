# Durable agent context: architecture and migration

## Contract

A chat must never lose an acknowledged prompt or completed tool result, and routine workflow handoffs must not require an additional summarization request. A compacted model projection is not the conversation's source of truth. Keep the original events and the exact active task, preserve the provider prompt prefix where possible, and explicitly surface recovery rather than silently dropping history.

## Target state

- **Event journal:** Incrementally append user/assistant/tool-request/tool-result/steering/approval events, partitioned or indexed by chat and monotonically assigned sequence. Commit the user event before acknowledging it. Materialize the current UI message from events; retain the original journal for rewind and audit.
- **Model context generations:** Persist `chat_id, generation, covered_through_seq, model_id, provider_protocol, config_fingerprint, context_text, checksum, created_at`. Use Postgres text for the byte-preserved projection rather than JSONB reserialization. Use a transaction and compare-and-set pointer: retry of the same generation is idempotent; a stale worker cannot publish over a newer projection. Pass only the generation reference across workflow steps. The current bounded, fingerprint-validated handoff is the first migration step, not the full store.
- **Tool execution ledger:** Unique `(chat_id, tool_call_id)`; persist input reference, idempotency key, pending/succeeded/failed/unknown, output reference, and completion metadata. Replay stored results. If an external side effect has unknown outcome, reconcile with the external system before retry; providers without idempotency cannot promise exactly-once side effects.
- **Large outputs:** Keep full logs/artifacts in authorized durable storage with ownership checks and content hashes. Pass a small snippet plus a stable result ID to the model; offer bounded read-only retrieval. Never rerun a destructive command just to reconstruct output.
- **Compaction:** Compact only an entire completed event prefix. Never compact pending user prompts, tool/approval pairs, or the active task. Store typed memory: goal, constraints, completed work, decisions, files, tests/errors, next actions and source event IDs. Keep original journal untouched; build and validate the next model projection and atomically activate it.
- **Provider adapters:** Prefer native context compaction only when the configured model and actual protocol support it. OpenAI Responses opaque compaction items cannot be sent to unrelated chat-completions providers. Anthropic caching and compaction have their own rules. Maintain a provider-independent projection for gateway fallback, model changes and legacy chat APIs. Never replay hidden reasoning in a public response.
- **Budget policy:** Trigger shortening based on actual model context ceiling plus output/tool headroom and estimated marginal cost, not a universal small threshold for all models. Preserve stable system/tool schemas and exact prefix where supported; do not rewrite earlier context every tool step. Measure provider cache reads/misses, cost per resolved user turn, repeated tool work, and recovery frequency.

## Migration and test gate

1. Ship the checkpoint repair and bounded exact-projection handoff first behind normal review and staging. Verify compatible behavior when a handoff cannot be reused.
2. Add schema-only migration and shadow-write event journal + context generations; verify old and new projections, never change the production read pointer until shadow checks pass.
3. Switch a single isolated test account to journal-based context reads, then test tool-ledger replay and stale-worker fencing. Retain legacy read fallback and rollback switch.
4. Evaluate **at least 1,000 deterministic mocked scenarios**. Suggested distribution: 200 checkpoint bounds/old records (zero, missing, rewind); 200 crash/retry and tool-result replay; 200 streaming/steering/approval concurrency; 150 oversized result/cached-prefix stability; 150 provider switches/capabilities/malformed responses; 100 storage/DB failure and recovery. Include old client versions and tool-free turns. Pass all data-loss and duplicate-side-effect cases, and compare completion/cost/cache metrics for the remainder. This is a test plan, not a claim that those cases already passed.
5. Use a capped, isolated real-provider canary only after mock gates are green. Record completion, median/p95 latency, manual resumes per 100 turns, tool duplicate IDs, context size, actual cache hit/miss and net credits. Roll back on any data loss, erroneous tool replay, or a material reliability regression.

Official implementation references:
- AI SDK message persistence: https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-message-persistence
- AI SDK tools/prepareStep: https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling
- DeepSeek prefix cache: https://api-docs.deepseek.com/guides/kv_cache/
- OpenAI Responses compaction: https://developers.openai.com/api/docs/guides/compaction
- Anthropic prompt caching: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- R2 strong consistency and conditional object operations: https://developers.cloudflare.com/r2/reference/consistency/
