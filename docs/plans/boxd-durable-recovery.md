# Entry Agents — durable sandbox allocation and recovery

**Goal:** no additional sandbox for a new chat until it needs one; no eviction of a running chat; exactly one capacity reservation per physical allocation; no loss of saved workspace; no blind provider retries or recurring cost from ghost VMs. This design distinguishes what Entry can prove from what requires a Boxd contract. It is a separate follow-up to the hardened #604 release.

## 1. Contract and verified constraints

- Entry currently pins `@boxd-sh/sdk@0.2.14`. The installed machine-create signature accepts name/org/config and image or snapshot inputs, but not an explicit create idempotency key, region selector, or labels. The SDK treats a timeout as an ambiguous side effect. A deterministic name is a useful lookup coordinate, not evidence by itself that a request completed.
- Current Boxd docs distinguish an accepted machine-create response from readiness, and names are unique within a region. Explicit region support exists in newer docs, but must not be assumed in the older SDK. Confirm account/org/region identity, same-name atomicity, operation settlement and recommended SDK version with Boxd.
- R2 is strongly consistent for committed writes. Its atomic conditional create (`If-None-Match: *`) can make each new archive key write-once while present. A negative read cannot settle an earlier in-flight write. A hash or generation number should never be inferred from an object name alone.
- Vercel workflows are durable, but an external side effect and a database transaction are not one atomic operation. A retried step must examine its persisted receipt before taking action.

References: [Boxd SDK](https://docs.boxd.sh/reference/typescript-sdk), [Boxd naming](https://docs.boxd.sh/use-cases/oss-integrations/rex), [R2 consistency](https://developers.cloudflare.com/r2/reference/consistency/), [R2 conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/), [Vercel Workflow](https://vercel.com/docs/workflows).

## 2. State machine

| State | Durable evidence | Allowed next action |
|---|---|---|
| Waiting | Owned user/session, queue sequence, requested vCPUs | Admit when capacity is free; cancel this waiting request only |
| Reserved, not dispatched | Owner token, immutable workspace digest, requested identity and origin run | Validate current ownership and set dispatch marker under lock; release only if no dispatch marker |
| Dispatching | Exact allocation intent and owner/run, expected identity, before-call marker | Exactly one provider create call. If outcome is ambiguous, stop; never automatically repeat from timeout |
| Candidate recorded | Exact returned machine ID, expected name, provider identity and capacity evidence | Confirm current identity; initialize/restore; do not expose workspace to agents yet |
| Restore verified | Exact immutable archive receipt, manifest/path checks, verified staging content | Fenced publish into session only when all current predicates still match |
| Published | Physical handle and initialized workspace atomically bound to the session | Capacity becomes the existing workspace's allocation, release only the admission reservation |
| Uncertain (no candidate ID) | Dispatch marker but no reliable create result | Keep reservation, read-only diagnosis and operator/provider reconciliation. No timer-based release or extra create |
| Uncertain (known candidate) | Exact machine receipt but incomplete initialize/restore | Recovery claim can attempt the same verified candidate after origin is terminal and no alias or newer owner; never allocate a replacement |
| Cleanup pending | Exact known owned machine, verified R2 snapshot and deletion intent | Delete the exact machine only after backup verified; release only after confirmed terminal deletion and fenced pointer transition |

A DB-row lock is not held across network IO. Each step durably commits its intent and transitions with compare-and-set (CAS), including exact user ID, session ID, current owner token, immutable digest and lifecycle version. Lost leases cannot authorize a late worker to publish, stop, delete, or launch. An expired unstarted queue lease is different from an uncertain dispatched allocation.

## 3. Durable receipt schema and ownership

Record the following in `sandbox_admissions`, or in a dedicated linked allocation-attempt record if retention/history demands it. New nullable fields are backward-compatible. Legacy reservations lacking this information remain fail-closed; do not invent or backfill evidence.

- Allocation ID, owner token, user/session, queue sequence, plan/vCPU entitlement, exact intended provider-machine name, origin provisioning workflow/run identity and dispatch phase.
- Immutable workspace digest: user/session/project, source repository/branch, expected lifecycle version/runtime identity, source snapshot generation and SHA-256/bytes when present. Exclude mutable heartbeat/run-pointer values from the digest; record the origin separately.
- Verified provider endpoint identity, account/org/zone/region when available (never tokens). Unknown or implicit provider identity is explicitly not eligible for automatic recovery. Don't silently switch regions or accounts.
- Provider candidate ID/name and response timestamp immediately after successful `create` returns. Save before readiness wait, resize, proxy setup, cloning, R2 restoration or any publication. Do not treat a pre-existing-name match or collision fallback as a new create receipt.
- Restoration proof: archive generation, expected checksum and bytes, verified source ownership and destination machine ID, restoration result. Only accepted for the same immutable intent.

Lock order: user entitlement → session → allocation receipt; use a consistent global physical-identity uniqueness/alias check when adopting a machine. `workspace` state must not become active before the immutable receipt and restoration proof commit in the same final transactional publication. Competing or uncertain sandboxes still count against capacity; active user jobs are never preempted to satisfy a new request.

## 4. Recovery workflow, not another create workflow

For a **known candidate**, the worker verifies original workflow is terminal and can no longer perform side effects, receipt token and immutable digest still match, exact provider account/region/org and machine ID/name are verified, vCPU/RAM/isolation match, no other session or reservation references the resource, no later workspace changes or active orders exist, and the source archive is exact. Claim a single recovery token. No `createIfMissing`, fallback create, implicit resize, unrelated machine wake or deletion. For a verified known owned candidate requiring a wake, resume only as part of the authenticated existing user's recovery request and count in plan capacity.

For an **unknown candidate**, query only read-only status providers can prove. A single missing-name/ID result, workflow termination, or elapsed time is not settlement. Ask Boxd for a client request key/operation ID and authoritative terminal status. If provider provides a single-idempotent create operation keyed by durable intent, re-dispatch only according to that contract for the same identity; retain ambiguity otherwise. A future stronger identity can include a nonsecret opaque one-creation identifier or provider label in a supported SDK; a guest env variable is mutable and not trusted ownership evidence. Do not solve a provider timeout by opting out of capacity accounting.

## 5. R2 restore and cleanup

Use immutable generations, not an overwrite of the single original backup key. User sees one current workspace pointer; behind it, verified archives may coexist until safe cleanup. Write a new unique generation with conditional create-once and a write ID; validate byte length and SHA-256 from the uploaded content including readback. CAS the current session pointer only after success. Old generation remains valid until replacement is committed and the retention/cleanup policy can safely delete it. Do not download or load private archive contents into logging.

When restoring: verify exact owner/project/session prefix, source-machine provenance and stored checksum/bytes from receipt, not only a user prefix. Download to a temporary staging area, check archive path safety (absolute paths, `..`, symlink/hardlink escapes, device files), checksum, manifest and byte limit. Extract only into empty staging; never run `rm -rf` or overwrite a possibly published workspace. Atomically switch or publish the verified staging directory only for the same unpublished known machine. On failure keep previous source and candidate, record a bounded structured reason, and allow a verified retry of restoring the same candidate, not another allocation. Git branch/user changes invalidate old intent. Snapshot retention never deletes the last verified generation used by a live or uncertain receipt.

For normal autosave, coalesce dirty changes and use bounded debounce/idle checkpoints (not every keystroke or tool call); immediately update the stable current pointer after verified archive and before destructive cleanup. Reuse unchanged archive checksum; cap archive size and keep clear recovery receipts. This maintains the user's goal of a current backup without repeated full archives on each small file edit.

## 6. Failure-injection release gates

| Scenario | Required outcome |
|---|---|
| Plain chat opens | No VM created; no paid sandbox consumption |
| Three full active slots, a fourth chat needs VM | Waiting FIFO status, all active chats continue |
| Crash before dispatch marker | Reservation can be cleaned without provider mutation |
| Crash after marker, before call | Ambiguous reservation held rather than making a speculative retry |
| Create timeout; machine appears later | No second create; only exact provider-settled evidence allows recovery |
| Create succeeds then worker crashes before visible state | ID receipt, if saved, anchors same-candidate recovery; no duplicate allocation |
| Candidate receipt insert fails | No bootstrap/restore/publish occurs after failed receipt write |
| Same name already taken | No unsafe adoption; verify source and origin instead |
| Stale run attempts publication | Owner/lifecycle CAS fails; no overwrite/stop of successor |
| Two recovery workers race | Exactly one claim/operation wins |
| Account, region, org or VM size changes | Reject automatic recovery |
| Snapshot changed, wrong project or checksum | Keep prior archive and current reservation; no extraction/publish |
| Malicious tar path or restore interrupted | Fail closed; no live workspace modification |
| R2 write timeout then negative HEAD | Do not declare write impossible; reconcile same immutable write intent |
| Delete API timeout | Retain machine identity/capacity until confirmed deletion after verified backup |
| Plan downgraded while waiting/uncertain | Re-evaluate waiting request safely; never evict active workspace or free uncertain receipt by time alone |

Measure: queued wait, reservation age, unknown vs known-candidate recovery count, time-to-confirmed publish, failed archive verification, orphan candidate count, provider calls and VM seconds per completed workspace, without raw chat or archive content. Bounded retry with jitter only for safe reads; timer checks metadata, does not wake or duplicate machines. Aim to resolve ambiguous operations by authoritative provider evidence, not a fixed TTL.

## 7. Rollout

1. Ship immutable allocation identity and candidate receipt foundation separately, with migration and local transaction/SDK failure-injection proof. Existing uncertain receipts stay safe. No production migration applied during design.
2. Get exact settlement/idempotency/region guidance from Boxd (email drafted to Michiel). Upgrade pinned SDK only after compatibility tests and confirmed contract; no blind version bump.
3. Add same-candidate recovery claims, staged R2 restore validation and operator tooling, including safe negative-lookup behavior. Test all cases without paid cloud calls first.
4. Run a tightly bounded provider canary only when authorized and required to prove the real contract; no user workspace involved. Validate create receipts, intentionally injected failure, same-candidate recovery, archive and exact cleanup. Do not publish automatic recovery until tests demonstrate no duplicate VMs or lost files.
