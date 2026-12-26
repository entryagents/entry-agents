# Durable model-step loss: evidence, immediate hardening, next gates

## Observed incident (26 December 2026)

The first real review-v2 canary (#605, exact security-only head e7516298) had one consumed automatic-review admission and one run. Five model/tool iterations finished in 17,365 ms of recorded step time. The sixth durable runAgentStep began at 15:56:22.373 UTC without a recorded result; the review failed at 16:01:08.840 UTC, with 305,416 ms duration, $0.001016 recorded cost, no findings and no GitHub review. The release remained unmerged.

The deployed SDK 5.13.2 spec9 step executor creates its exhausted-retry error when the event log contains a start but no outcome and the next attempt exceeds the configured retry budget. This proves a lost outcome, not why it was lost. The exact flow invocation reported the exhausted retry and "Stopped"; queried function-invocation and system log filters yielded no cause. The missing body outcome might be process death, function timeout, memory exhaustion, a hung provider/tool/database operation, or an acknowledgement failure. An explicit metadata-only Workflow CLI event-list request scoped to the exact failed step authenticated to the intended Vercel project, but returned an EAI_AGAIN transport error before any event records. It did not require a new login. The five earlier recorded steps do not establish what the sixth did. Do not turn this timing into a claim of a five-minute provider/platform timeout. The [SDK 5.13.2 release notes](https://github.com/vercel/workflow/releases/tag/workflow%405.13.2) already include a fix for old hook wakes exhausting an inline step’s retries. 5.13.1 also addressed expired-lock inline retry behavior. Those changes show why the SDK version and real event history matter, not that either prior defect caused this incident.

## Reproduced false-stop classification

The exact SDK diagnostic contains the words "was stopped" as one hypothetical explanation. Entry’s generic classifier used that substring to classify the failed run as an intentional stop, generating the observed Vercel "Stopped." message and excluding it from repeat-failure categorization. Running the deployed classifier with the exact diagnostic reproduced `aborted / Stopped.`. The new narrowly scoped distinct lost-outcome category recognizes the started-but-no-result diagnostic before generic stop text, shows a safe actionable interruption notice, preserves actual cancellation classification, and explicitly rejects automatic replay even if serialization removes the original FatalError class. This proves why the incident *looked like a stop*, not why its invocation disappeared.

## Reproduced separate source defect

The old cancellation monitor's delay registers an abort listener on every timed sleep, including when the timeout succeeds, and never removes that listener until the shared signal aborts. It also starts the deadline timer on every fast poll and leaves it running even after the poll returns. Extracting the exact old function and running 50 zero-duration sleeps retained 50 abort listeners on a live signal. This is a demonstrable resource leak and unnecessary timer churn, **not proven to have caused the incident**.

The new deadline helper clears timers and listeners on success, failure, timeout and shutdown; prevents starting a new polling operation when stopped; retains dispatch of a verified cancellation’s exact-run fenced billing-lease release independently of shutdown; and observes late failures without claiming cancellation or definitive settlement. Existing stream-flush bounds retain their wait semantics. Existing model/tool replay safety stays unchanged (runAgentStep.maxRetries = 0).

Slow-step phase diagnostics now emit only fixed metadata after preflight begins: workflow run, logical step/attempt, elapsed duration, phase and phase age. They distinguish preflight, agent preparation, provider opening, stream/tool progress, checkpoint drain, stream flush, metadata, persistence and cleanup. Fast steps don't log; slow steps get one line per 30 seconds, no DB writes or model calls. A phase is a hint, not proof a particular external operation settled. The initial import/catalog setup precedes this tracker; a process dying before preflight or a frozen event loop may not log anything.

## Next design gates (not wired, no automatic replay)

1. Correlate exact production step ID, request/invocation ID, deployed version, function deadline and termination code. Separate inline flow execution from queued step invocation. Read actual Vercel logs/SDK policy; SDK default inline window varies with the reported runtime deadline. Don't set global runtime knobs based on an unverified timeout assumption.
2. Distinguish pre-call admission, provider request sent, first token, tool receipt, latest fenced checkpoint, model usage/debit receipt, cleanup and SDK outcome acknowledgement. Add a start/finish diagnostic before early imports and at tool-call boundaries when needed, with bounded metadata only, no arguments, outputs, credentials or customer messages.
3. Establish actual per-operation deadlines suitable for long coding turns and preserve semantics. A timeout on an external mutation is **ambiguous**, not permission for a new execution. Provider/DB calls must respect real cancellation where supported; use an operation ledger for unknown outcomes, not Promise.race as evidence of cancellation. Avoid racing checkpoint writes: an in-flight old same-run snapshot may overwrite a newer final snapshot if it is not fenced by revision.
4. Split expensive model calls and tool execution into smaller durable boundaries where the SDK and existing streaming contract permit it. Use stable logical operation IDs, atomic ownership fencing, provider-supported idempotency, and terminal receipts for each external effect and ledger debit. Treat outcome loss after any side effect as unresolved until reconciled. Resume from a proven completed checkpoint; never regenerate an already executed tool call or charge the same provider invocation twice.
5. Local fault harness: freeze provider before/after first token; stall checkpoint and debit separately; throw in tool before/after committing; lose execution acknowledgement; crash before/after durable receipt; race stale worker against successor; cross a real cancellation; verify preserved partial output and exact tool IDs. Test no retry after ambiguous mutation, dedupe by billing reference, and truthful terminal status. For DB faults use an isolated fixture, not production. For live canary use one ordinary approved review only after new source has passed independent review and deploy gates.

The patch in this branch addresses the reproducible timer/listener defect and improves future diagnosis, but does not prove or claim that the sixth-step loss is fixed.

### Transport cancellation finding (2026-12-26)

Two production review failures lost the outcome of an agent step after the
corresponding time window contained a Workflow `/flow` invocation returning
HTTP 499. For #605, the invocation ran 51.054 seconds; for #607, 81.925
seconds. The terminal recovery invocations returned HTTP 200. Neither
initial invocation reported a platform timeout code; the trace lookup had no
matching root span. The timing strongly suggests transport interruption, but
run-ID correlation for both initial invocations and the exact reason the
caller disconnected are still unconfirmed.

Workflow SDK v5 can execute steps inline in the durable flow handler.
Vercel's request cancellation documentation states that opt-in cancellation
can terminate a matching function when its caller disconnects, even if the
handler does not observe `Request.signal`. The prior config opted the
internal Workflow transport into that behavior. Make it explicitly
non-cancellable by transport disconnect, retaining maximum duration and
leaving chat request/stream cancellation scoped to their existing API
routes. Explicit user stop remains the authenticated stop route, which
persists cancellation and calls `run.cancel()` with ownership checks.

This is a configuration safety fix, not proof that every 499 was caused by
this setting. Do not enable automatic replay of non-idempotent model/tool
steps. Verify subsequent natural runs and inspect correlated runtime logs
before declaring the incident resolved.
