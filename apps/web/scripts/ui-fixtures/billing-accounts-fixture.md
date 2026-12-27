# Billing, connected accounts, pricing, upgrade, and callback fixture

From the web workspace:

```sh
BUN=bun node scripts/ui-fixtures/billing-accounts-run.mjs
```

The existing Chromium driver accepts `UI_FIXTURE_CHROME` and `UI_FIXTURE_CHROME_NO_SANDBOX`. `--output=/tmp/billing-report` writes screenshots and measurements; `--input=/tmp/billing-build` reuses a bundle from `bun scripts/ui-fixtures/billing-accounts-build.mjs /tmp/billing-build`. `--baseline` captures the old surfaces without enforcing the repaired state contract.

Renders the actual SettingsShell with Billing and Accounts, public PlansCatalog, UpgradeLimitModal and BillingCallback, using fabricated auth, billing, provider connections and sessions, real SWR hooks / CSS, simulated Next contexts. All requests are local responses; all mutation methods and external origins are blocked. No checkout, payment, OAuth, sign-out, external linking, real account or production call is initiated. The callback only reads a fabricated existing checkout reference. Plan details derive from the real catalog; mocked response values are not customer data.

Baseline 37 cases at 320/375px light and 1440px dark: ready main surfaces, active/zero-credit/free/error/loading/stale billing, valid/invalid/free top-up links, connected/empty/expired/error/loading/stale accounts, upgrade reasons (window/free/balance/heavy), pricing auth failure, and payment verification states (pending/uncredited/failed/error/credited). The normal picker and modal duration controls were keyboard-tested without purchasing. No baseline document/main/dialog overflow. Pricing error correctly disabled paid CTAs but the Retry target measured 20px. The actual in-chat top-up destination `?topup=500` failed to open the existing picker. On failed provider GET, both Google and Vercel presented Connect as if disconnected; stale refresh retained Reconnect and Disconnect; stale session refresh exposed Revoke other sessions while hiding the list.

The repaired contract opens and reveals the existing picker only for a supported canonical deep-link amount and verified paid plan, never selects an amount or initiates payment; invalid and Free cases stay closed. Account failures show one shared provider status/retry, with management restored only after verified data; stale session list cannot expose revoke actions. Pricing error Retry uses a compact 32px target. The final 39-case matrix also covers valid top-up links at desktop and 375px. All cases passed, with no document/main/dialog overflow or browser errors; keyboard Retry restored account controls, duration selection and Escape worked, and every observed fetch was GET. Payment confirmation remains the original verified-ledger contract; no prices, limits, checkout API or economics changed. The source registry is inventory only; this is not a claim of live authenticated or provider integration testing.
