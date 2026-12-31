# Real component UI contracts (opt-in)

Run from the repository root after the normal frozen workspace install (Node 24, Bun, Chrome/Chromium already installed):

```sh
node apps/web/scripts/ui-fixtures/run.mjs
node apps/web/scripts/ui-fixtures/run.mjs --output=/tmp/entry-ui-report
```

Set `UI_FIXTURE_CHROME=/absolute/path/to/chromium` if the executable is not on PATH. `BUN=/absolute/path/to/bun` can select the local Bun executable. In an **isolated development container only**, `UI_FIXTURE_CHROME_NO_SANDBOX=1` is available when Chromium cannot launch with its OS sandbox. This is not recommended on a general-purpose machine. For a focused local rerun use `--match=workspace-mobile320-light-commit` (a substring of the case name); the result reports only the selected cases.

The harness does **not** install or download a browser, use a production account, call models, start sandboxes, or deploy. It bundles the actual shipped React components with Bun, compiles app globals with the existing Tailwind/PostCSS plugin, uses a disposable Chromium profile and loopback-only static fixture server, mocks the fabricated API responses, and replaces the specific Next server-action imports with fail-closed stubs. Browser requests outside the loopback fixture origin are blocked. No app credentials are needed. No new runtime/browser package or test server route is added.

## What is actually asserted

| Surface | Cases and contracts |
| --- | --- |
| ChatComposer | 320px/375px touch layouts and 390px desktop split, light/dark, idle/busy/stop/gated. Single-line card 84–90px, toolbar 38–44px, buttons ≥24px, no overflow/clipped badges, readable inert gated draft, long selected model accessible, near-limit 95% context in the real model selector, no duplicate mobile ring, desktop direct workspace-context action, keyboard Back and focus return, reported/unknown cache writes, awaiting usage, compaction allowed only when idle and available (pending/busy/compacting disabled), mock compact/queue/stop callbacks. |
| Compact language model selector | Actual composer selector at 320/375, desktop 390px split and full 1440, light/dark. One model list plus Context and View usage (two footer rows); no image control. Prior heights restored, Auto/effort and measured context retained; keyboard opens both usage/context and returns to the established focus target. Image preference is tested separately by image-model-policy-run.mjs. |
| Context model-switch provenance | Actual model selector switches A (1m, last measured 110k) to B (128k), shows estimate rather than claiming measured B usage, returns to A, receives B 51k and a later zero step, then switches to Auto with known and unknown routed catalog limits. 320/375px and 390px split, light/dark; desktop Context header opens actual workspace rail. Unknown receipt identity, explicit model without a verified context limit, and synthetic compaction estimate also exercised at 320px. No transport or model calls. |
| Historical workspace | Real File Summary **Review** button → shared GitPanel context → actual WorkspaceReviewTab, same widths/themes, recorded-only/mixed commit/loading. First file starts within 70–95px (baseline ~82px), version/status one compact bar, controls ≥24px, exact historical long path, truthful provenance, no Open action for deleted file, exact current file callback, keyboard All and v2 selection with focus restored. |
| Workspace rail and live tabs | Real WorkspacePanel, 320/375 mobile, 390 desktop split and 1440 desktop light/dark. Overflow navigation, nested file Mention, proper file tabs and close/focus, long file names, current diff Open action, terminal/browser native composing keys, terminal retained offline output, false browser ready state, long tasks, browser loading/stale frames and local mocked touch/command requests. No live sandbox or browser transport. |
| Live changes status | Real Review tab loading, failed, stale nonempty/empty, and verified clean states; 320px touch, 390px desktop split and 1440px light/dark. Retains offline diff and labels prior observations, no false clean result or remote-sync claim from a clean local diff. Historical version behavior separately covered above. |
| Version picker extreme | v1234 / 1,000 files at 320px with compact provenance; full selected version and count remain accessible and no overflow. |
| PR review hub | Real GitHubPrReviewsPanel, 320/375/390/768/1440, active and plan-denied; empty/error/stale at 320/1440. History visible before request/settings forms, standard `/chats/…` links, keyboard dialog open/close and focus return, manual PR fallback, scrollable settings with fixed footer, denied request disabled while disabling triggers and Stop remain functional through exact mocked APIs. |
| Automation hub | Real AutomationsHubClient, same width/state matrix. Schedule and history tabs, long title, compact actions with ≥24px effective targets, no horizontal overflow, create form within viewport and sticky footer, keyboard focus return, denied New disabled, safe Pause and Stop preserved while Resume disabled, standard `/chats/…` history links; mocked stale history retained and error distinguished from empty; concise headers, billing disclosures and model-spend target wording. |
| Chat transcript / message renderer | Real ChatMessageFeed + real Markdown renderer, tool headers, reasoning, Bash and Read, 320px touch and 390px split light/dark. Long prompts, identifiers, table/code and recorded error output stay readable. Keyboard/pointer workspace links and nested Read file controls preserve their own actions, native code Copy and assistant Copy, visible compact model usage and full accessible model label, keyboard usage popover focus return. Active, failed, read-only and fabricated pending/awaiting/reconnecting presentation cases; not a test of actual queue/stream transport. |
| Public entry, onboarding and new chat | Actual SignedOutHero, LoginShell, GetStartedFlow, SessionsIndexShell and InboxSidebar at 320/375 mobile and 1440 desktop light/dark, with existing public cloud images. USD/NGN hero pricing and hardware preserved; illustrative workflow claims labeled, cloud continuity plan/credit limits disclosed, optional GitHub step not repeated in the account step. Keyboard mobile-menu Escape/IME/focus, all sign-in choices readable (no OAuth), collapsed steps inert and long identity contained, GitHub branch authoritative default vs loading/error/no-match/retry, exact explicit/default payloads to mocked createSession, lazy empty sidebars and mobile Close/Escape focus restore. No real auth, GitHub, sandbox or model requests. |
| Sidebar feedback | Actual InboxSidebar profile menu → FeedbackDialog; 320×480, 320/375 mobile, 667×375 short landscape and 1440 desktop, light/dark. The mobile sheet remains mounted until the nested dialog closes; keyboard focuses profile after success/Escape then restores original sidebar trigger. Viewport-contained scrollable form, visible footer, seven accessible selected-state controls, one deliberately held mock request with no duplicate submission, no Escape/outside/shortcut dismissal, disabled fields and hidden Close; simulated failure retains draft and inline error, successful retry clears draft; normal Ctrl+B works outside modal. Separate short-viewport timeout and transport rejections retain draft and distinguish unconfirmed delivery; no automatic resend. No feedback submitted to Entry; no backend idempotency claim. |
| Session header title | Actual SessionHeader in the signed-in chat/workspace route inventory (session-header.tsx). Six mobile/split light/dark cases: native single-click and keyboard rename activation; composing Enter/Escape and keyCode 229 never commit/cancel the draft; explicit Enter saves once and restores title focus; Escape cancels with title focus; blur saves without stealing the next control’s focus. |
| Sidebar session row | Real SessionRow under SidebarProvider, same widths/themes, long title with live/unread/pending state; keyboard open + action menu + rename. Native composing Enter and keyCode 229 are simulated, no rename until ordinary Enter, exactly one mocked rename. |

These are **quantitative browser DOM and interaction tests**, not pixel-diff screenshot goldens. Optional PNGs and JSON report aid inspection; they are not assertions. Fonts use system fallbacks instead of fetching hosted fonts, so the contract has small tolerances and visual screenshots aren't a production pixel match. The harness tests the real component boundaries and the actual File Summary review interaction, not a signed-in end-to-end Next deployment, a live stream, or a real GitHub commit request. Managed hub data and mutations are fabricated; the fixture proves client affordances and exact mock API paths, not server entitlement enforcement. Use `--match=review-width` or `--match=automation-width` to run only a managed hub, and `--match=transcript` or `--match=sidebar-row` for these chat interaction contracts. The registry stays inventory-only; this is partial component coverage, not certification of every route, shell, state or device. Normal Bun SSR/model/versioning tests remain separate and should continue running in CI. This opt-in browser command requires an existing local browser; it is not advertised as an automatic CI test.

When a geometry assertion fails, inspect the optional screenshot and compare against the approved baseline. Do not simply loosen the tolerance to conceal a layout regression.

## Negative control (the test must catch bad spacing)

```sh
node apps/web/scripts/ui-fixtures/run.mjs --match=composer-mobile320-light-idle --mutate=spacing
node apps/web/scripts/ui-fixtures/run.mjs --match=workspace-mobile320-light-recorded --mutate=spacing
```

Both commands should exit nonzero with a geometry failure. Only the disposable fixture document gets the injected stylesheet; production CSS is never edited. This distinguishes real layout detection from an inventory/snapshot that only records class names.

A future continuity fixture should simulate a server accepting a queued message, dropping the acknowledgement, then remounting/reloading the composer before retry. The current retry identity is held in a React ref; this harness does not claim to fix duplicate submission across reload and must not simulate automatic resend without a durable idempotency contract.

### File preview identity and retry

Run `node scripts/ui-fixtures/file-preview-run.mjs` from `apps/web` (using
the existing `BUN` and `UI_FIXTURE_CHROME` options if needed). The actual
main chat file tab and Sable Files rail are covered at 320, 375 and 1440 px.
A synthetic file switch holds the second GET, injects an empty-message 503
and a mismatched success receipt, then verifies explicit keyboard retry,
correct clipboard contents, denied clipboard behavior, no overflow, and
rail Escape navigation. All network requests are fixture-local; no
sandbox, provider, or production credentials are used.

### Passive terminal snapshot recovery

Run `node scripts/ui-fixtures/passive-recovery-run.mjs` from `apps/web`, with
`BUN` and `UI_FIXTURE_CHROME` if necessary. The actual recovery hook uses a
synthetic status endpoint and controlled local clock. It verifies deferred
status responses after chat, session, A→B→A and local run changes; a successful
terminal snapshot with an SDK that stays in error; and retry after HTTP failure,
guarded merge, network rejection, stale checkpoint, or newer live snapshot.
The fixture blocks mutations and uses only local synthetic data; no model or
production requests are made.

### Settings network-aware navigation

Run `node scripts/ui-fixtures/settings-prefetch-run.mjs` from `apps/web`
with the usual `BUN` and `UI_FIXTURE_CHROME` options. Actual SettingsShell
and AdminSubNav are mounted at 320px and 1440px. Synthetic connection
profiles exercise 2G, low downlink, high latency, Save-Data, offline, unknown,
and verified fast connectivity. Weak connections issue no speculative route
prefetch, actual user navigation still works, and a later verified intent
warms once. A held idle callback also checks a fast-to-2G transition before
dispatch. All observations are local router prefetch invocations, not a
measurement of production network bytes.

### Disconnected workspace diff requests

Run `node scripts/ui-fixtures/cached-diff-network-run.mjs` from `apps/web`.
The actual useSessionDiff hook and its SWR fetcher run in Chromium at desktop
and mobile sizes under simulated 300ms latency and limited throughput.
The fixture shortens SWR's retry interval for repeatable timing: an absent
cached diff makes one request, leaves its truthful 404 error available, and
can switch to a verified live diff when the sandbox connects. A transient
503 still retries successfully and an existing cached diff loads normally.
The `--baseline` flag is for an unpatched hook and expects duplicate 404
requests. All endpoints serve synthetic loopback data, not production records.
