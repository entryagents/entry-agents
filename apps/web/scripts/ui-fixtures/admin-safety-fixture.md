# Admin recovery safety regression

From the web workspace, `BUN=bun node scripts/ui-fixtures/admin-safety-run.mjs` renders the actual SettingsShell, AdminLayout and Chats & agents recovery tab with a synthetic administrator, real React controls and CSS, and fixture-only read responses. The local driver blocks external origins and the fetch adapter throws on every mutation. `--baseline` records the pre-fix UI without requiring disabled actions; `--output=/tmp/admin-safety-report` writes screenshots and measurements. The actual sandbox/reconcile actions are **never clicked**, even in the fixture.

Old UI exposed enabled “Purge all Boxd sandboxes” and “Reconcile stale runs to idle” at 320/375/1440px, despite the former endpoint already returning 409, and the latter having no staleness constraint. The exact historical route was exercised only with synthetic in-memory DB rows and actual Drizzle predicate compilation. It returned 200 and applied these predicates:

- `("chats"."active_stream_id" is not null or "chats"."status" in ($1, $2, $3, $4))` (queued, running, sleeping, resuming),
- `"sessions"."status" = $1` (running),
- `"users"."active_billing_run_id" is not null`.

A healthy running chat with active stream, fresh queued/sleeping/resuming chats, a fresh running session, and live billing ownership were reset even though the fixture timestamp was less than a second old. This is demonstrated capability, **not evidence that anyone invoked the endpoint in production**. No real DB or provider was contacted. The route regression expects authenticated admin and authorized audit-secret callers to receive 409 with no writes, and unauthorized callers to retain 401. The existing route authorization is unchanged. Blanket operations stay disabled until an individual, ownership- and lifecycle-evidence-based recovery path exists.

The repaired UI explains both restrictions without exposing dead/dangerous commands; links go to the existing sandbox cost and workflow telemetry views. Tests cover the three widths, keyboard tab selection, denied administrator access (404 and no admin API fetch), and GET-only calls. This is not a certification of other admin actions or a new recovery engine.

The follow-up also covers the actual Danger Zone route (`--danger-only`), which previously offered the same blanket reconciliation and an unsupported DELETE to the sandbox endpoint. Both are replaced with consistent policy text and read-only links. All three widths retain the existing GitHub and Vercel token confirmation dialogs; the fixture opens and cancels each by keyboard but never confirms. Denied access stays 404 with no admin request.
