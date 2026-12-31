# Dormant personal VM registry foundation

This is a disposable PostgreSQL design fixture, intentionally **outside** the
numbered Drizzle migration journal. No production schema or automatic
migration is added. The rollback SQL drops only the dedicated draft schema
in a freshly created test database; never execute it against user data.
The reader is uncalled outside the fixture and depends on the dormant
exact-scope restore registry bridge. It does not allocate or restore anything.

The schema separates physical lease identities, workspace generations, active
chat bindings, immutable archive pointers, independent verification receipts,
and canonical workspace heads with an immutable per-target publication ledger. Composite owner/scope/generation keys enforce
lineage and prevent a different owner's, chat's or project's checkpoint from
becoming the selected head. A head references only an exact verified receipt;
a receipt must match the archive's object key, size and digest. Head revisions
start at one, advance exactly once per different receipt, and cannot reuse a
previously published receipt within that target generation. The ledger enforces
both monotonic revision identity and non-reuse inside the transaction. Verification
receipt values are synthetic here, not attestations of actual R2 bytes.
Retained identities cannot be rewritten or deleted, including terminal lease
and workspace identities. The physical owner slot and active chat binding
are unique. A partial unique index also permits at most one non-retired
workspace generation per owner, lease and logical scope. Multiple project
chats may bind to that same root; they cannot independently acquire competing
current generations for one project. The old generation must be retired before
its successor is inserted, and cooperating writers must deactivate and replace
the affected exact chat bindings within the same transaction. Historical
retired generations and inactive bindings cannot reactivate. A private chat
scope must equal that chat's ID; explicit project scope is intentionally
separate, even when textual IDs overlap. The test fixture has no foreign keys
into Entry's live users/chats tables, does not authorize project membership
or plan entitlement, and does not define production database role privileges.

The DAO acquires exact lease, workspace then active chat binding SHARE locks
in that explicit sequence, reads only the exact canonical head, and returns
one projection for the dormant selector. A trigger forces all cooperating head
writes to acquire the target workspace's UPDATE lock, including first
insertion. The reader does not lock the head row: a concurrent UPDATE may
already hold that tuple while awaiting the workspace lock; MVCC returns the
previous committed head safely. The transaction retains locks only while the
caller keeps it open. There is no issued operation grant or provider-call
fence at transaction exit. Attached roots are intentionally not represented
until independent guest restoration receipts exist.

The isolated PostgreSQL fixture creates a new random-named database on an
explicit localhost test port and runs synthetic identities only. It proves
composite-key rejection, single live lease/active binding, exact archive and
verification constraints, actual writer lock edges for head replacement,
first insertion and lease retirement, competing generation creation (one
winner), concurrent bindings to the shared root, scope isolation, atomic
generation replacement/rollback and explicit schema rollback/reapply.

Before a real migration: integrate owner/chat/project authorization and
current plan, durable operation grants with common lock order across every
writer, trusted provider/guest evidence verification, a canonical writer CAS,
old-worker admission fencing, idempotent migration/backfill safeguards and
retirement transitions. Do not infer any of those authorities from existing
legacy session snapshot metadata. The staged SQL is not a deployable schema
migration, and a successful disposable test does not demonstrate production
R2 isolation, account data migration or runtime integration.
