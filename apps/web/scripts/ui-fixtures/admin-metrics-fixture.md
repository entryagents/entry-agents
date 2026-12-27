# Admin metrics and route-state fixture

Run from the web workspace, with an isolated temporary directory if desired:

```sh
BUN=bun node scripts/ui-fixtures/admin-metrics-run.mjs
```

The existing Chromium driver accepts `UI_FIXTURE_CHROME` and `UI_FIXTURE_CHROME_NO_SANDBOX`; `--output=/tmp/admin-metrics-report` writes local screenshots and measurements, `--baseline` records before-fix state, `--chats-only` restricts to Chats, and `--input=/tmp/admin-build` reuses the bundle from `bun scripts/ui-fixtures/admin-metrics-build.mjs /tmp/admin-build`.

Renders actual admin layout, overview (Live & models section), Chats, Workflows, SandboxCostsClient, model controls and GatewayDashboard with explicit fabricated telemetry/auth/catalog and local read-only fetches. Server admin action reads are fixture stubs; every write is blocked and no mutation controls are clicked. Next client navigation/provider context is mocked; the SandboxCostsClient is rendered without its separate server wrapper (admin client gate remains real). No real user data, private account, provider, webhook, paid call or production request. This is not blanket verification of all admin subpanels.

31 baseline cases: six ready surfaces at 320/375px light and 1440px dark, six initial failures at 320px, Chats loading, empty, partial, stale, failed changed filter, out-of-order filter response, and denied access. Old Chats showed 0 active/0 workflow runs plus No chats match this filter when initial chat GET was loading or failed, displayed stale rows and CSV export without a stale label, left all-query rows under a failed Failed filter, and let a delayed Active response overwrite a newer Failed selection. After repair independent keyed read-only SWR requests distinguish unavailable capacity from successful chat data, known zero from unknown, stale same-filter from fresh, and preserve only exact-query rows. Old filter results cannot overwrite or export as the current result. Changing chat filters does not refetch sandbox capacity; keyboard Retry restores the correct data. Manual refresh still revalidates both, and no automatic retry/focus/reconnect polling was introduced.

The broader baseline recorded no main/document overflow but shared admin navigation lacked aria-current and often opened with its selected route clipped (five of six tested routes at both mobile widths; Gateway at 1440). Additional separately identified states: Gateway initial failure displays zero counters/spend, model settings label null fallback as Default/None even when loads failed, overview error header says Live telemetry, and failed SandboxPolicyControls can remain in Loading. These are outside the scoped Chats patch; do not treat source inventory as visual certification. The admin safety tests for disabled bulk operations and archive protection remain a separate fixture.
