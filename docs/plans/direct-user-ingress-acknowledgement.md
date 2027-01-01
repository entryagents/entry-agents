# Acknowledge the saved direct user body before launching

A global message ID collision previously returned no inserted row. Direct
chat ingress treated that as a successful persistence acknowledgement,
including an ID in another chat, a different role, or a different body in
the same chat. The workflow could still select its policy from the incoming
message while durable history contained a different request.

## Boundary

For a direct POST ending with a user message, the acknowledgement now locks
the authenticated owner/session row in SHARE mode before the exact chat
row in UPDATE mode, following the existing session→chat lock order. An
archive/ownership update either commits first (and is refused) or waits
through the acknowledgement commit. It inserts the row
or reads only the same ID within that chat. It accepts only a canonical
matching model-parts body and matching row/envelope identity. The confirmed
message and queued lifecycle status commit together. A conflict leaves
both unchanged and returns 409; a write or readback failure returns 503,
without launching inference or falling back to another user insert.
An already completed turn and an already active run still use their
existing idempotency/reconnect guards.

New direct inserts store a SHA-256 receipt of canonical ordered original
user parts, ID and role in the server-written metadata column. The original
prompt is not duplicated in the receipt. This permits an exact retry even
when the existing database sanitizer intentionally omits large binary
fields. A different attachment with the same sanitized placeholder does
not match. Older metadata-free rows can only attest exact retained,
lossless parts; a nested client-supplied receipt cannot certify lossy data.
Object key order is not significant, array order and field values are.
Text parts must survive database sanitization exactly, and user rows
cannot declare an assistant compaction notice, including a reserved key
created only by PostgreSQL-safe Unicode normalization. Both the raw and
sanitized metadata are checked before any acknowledgement. Ordinary valid attachment
parts remain supported.

Only ancillary activity/title failures after body acknowledgement can
still take the original durable persistence fallback. If that fallback
sees an existing ID it must independently confirm the scoped body instead
of blindly proceeding. Assistant/tool-result continuations retain their
existing path. This change does not authenticate arbitrary historical
client-supplied messages or replace the workflow's separate stream claim
and old-release pinning protocol.

No schema migration, provider calls or additional model usage is required.

## Validation

The route fixture uses synthetic acknowledgements for conflict,
uncertainty, exact retry and post-confirmed fallback paths. The actual
disposable PostgreSQL transaction fixture checks the exact owner/chat
scope, matching/rejected body, queued status, role/envelope mismatch,
receipt/attachment consistency, legacy rows, and concurrent same-ID
contenders using the real Drizzle helper. A real concurrent archive is
paused in both lock orders to prove serial acknowledgement or refusal,
not an archive commit followed by a queued write. The normal workflow fallback
tests preserve valid retries and reject a different or absent row.

## Queued user body materialization

A queue item is a new independent user turn, not the predecessor's
compaction continuation. Before removing the selected queue head, the
existing dequeue transaction locks its owning session, locks the chat,
and confirms the exact server-owned message row. Previous code only
checked the message ID/chat/role, so a conflicting retained body could
silently consume a different queued user command.

New materializations record a separate SHA-256 queue receipt binding the
owner, session, chat, message body, selected model and reasoning effort.
The check compares retained parts and the receipt; an edited command
cannot match a differently materialized receipt. A historical
receipt-free row can confirm only the exact retained lossless body, not
the provenance or settings of an old dispatch. A known direct receipt is
not a queue receipt. Queue removal must return an acknowledgement even
outside the shadow cohort; otherwise the whole transaction rolls back.

This receipt is **not** a permission to start a Workflow run. It does not
prove a materialization attempt was claimed, the predecessor was fenced,
a new release is currently serving or an ambiguous SDK start failed.
The current legacy dequeue/start/claim and launch-failure restore path is
unchanged. Do not enable the dormant ingress foundation or reuse a
predecessor release pin for a new queued turn on the basis of this patch.
A future controller must durably bind the exact queue receipt and current
release under its existing admission authority, reconcile unknown starts
without redispatch, and preserve retained predecessor release routing for
continuations only. Queue payload bytes are not duplicated in the
receipt; no migration or additional inference call is needed.
