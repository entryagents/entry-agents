# Grouped settings fixture

Run from the web workspace with the existing browser driver:

```sh
BUN=bun node scripts/ui-fixtures/settings-run.mjs
```

`UI_FIXTURE_CHROME` and `UI_FIXTURE_CHROME_NO_SANDBOX` follow the existing harness. `--output=/tmp/settings-report` writes local screenshots and measurements, and `--input=/tmp/settings-build` reuses a build from `bun scripts/ui-fixtures/settings-build.mjs /tmp/settings-build`. `--baseline` records measurements without requiring the new navigation contract.

This fixture renders the real settings shell, Connections, MCP, Secrets, Plugins and Skills components and their SWR hooks with a deterministic fabricated account and read-only API responses. Static serving is loopback-only; all mutation requests and external origins are blocked. Next client contexts and navigation are simulated; this is not an authenticated server integration test. Browser cases include 320/375px light and 1440px dark ready states (five pages each), and 320px loading, empty, failed and partial Skills/Secrets, plus denied Connections. Assertions cover exact active tab, 24px minimum control height, keyboard activation between grouped routes, known versus unknown counts, masked secret hint, denied plan affordance, Skills inspector keyboard open/close and copy action access, no main/document overflow, no browser errors, and GET-only calls.

On baseline `2755e466`, at 320px, the stack header measured 231px, nav 119px; at 375px 193px and 81px. The new stack header measures 168px on 320px Connections (148px on MCP/Secrets), nav 69px; 375px measures 112px/33px. Skills header at 320px shrinks 155px to 112px, and its card no longer causes main overflow. Plugins previously lacked reciprocal navigation. Counts no longer fetch a nonexistent plugin endpoint or treat a partial skill catalog as a total.

This deliberately does not certify the full settings domain: Profile, Preferences, Models, server auth/secret mutation, real third-party linking, and Skills body partial-failure messaging are outside this fixture. The checked source registry remains inventory-only, not a visual coverage claim.
