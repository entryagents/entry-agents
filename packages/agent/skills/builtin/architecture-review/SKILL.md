---
name: architecture-review
description: Evaluate system design, concurrency, state transitions, database schemas, cost economics, and failure modes before building or refactoring complex features. Use when designing new subsystems, debugging race conditions, or reviewing scaling/cost trade-offs.
---

# Architecture Review

Think in invariants, failure modes, and unit economics before writing code.

## Checklist
1. **State & Invariants**: Identify the single source of truth for each piece of state. Eliminate dual sources of truth that can drift.
2. **Concurrency & Idempotency**: Ask what happens when two requests, webhooks, or retries arrive simultaneously. Use DB unique constraints, atomic transactions, and idempotency keys.
3. **Failure Modes & Recovery**: Trace partial failures (network timeout mid-step, crashed worker, expired external resource). Ensure every lock has a stale-reclaim path and every cleanup runs in `finally`.
4. **Cost & Resource Bounds**: Bound memory, disk, token context, and external API calls. Check idle costs (compute vs RAM vs disk) and retention/expiry windows.
5. **Modularity**: Keep each module focused on one responsibility; extract pure decision logic so it can be unit-tested across edge cases without mocking the world.
