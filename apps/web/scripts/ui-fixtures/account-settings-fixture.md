# Profile, preferences, models, and usage fixture

From the web workspace, run:

```sh
BUN=bun node scripts/ui-fixtures/account-settings-run.mjs
```

The existing Chromium driver accepts `UI_FIXTURE_CHROME` and `UI_FIXTURE_CHROME_NO_SANDBOX`. `--output=/tmp/account-report` writes measurements and screenshots; `--input=/tmp/account-build` reuses a locally built bundle from `bun scripts/ui-fixtures/account-settings-build.mjs /tmp/account-build`. `--baseline` measures the old UI without the new regression assertions.

Real SettingsShell and four page components run with fabricated auth/usage/catalog/preferences, actual SWR hooks and CSS, simulated Next router and theme context. No real account, server writes, paid inference or external origins. The only permitted mutation is a locally simulated threshold-only PATCH; a delayed failure and recovery are injected and the confirmed result is retained in the fixture's session storage to test a new GET after reload. Actual API route tests separately validate the nested threshold response and boundary validation with mocked database/auth.

27 cases: 12 ready (320/375px light and 1440px dark per page), four each loading/error/empty at 320px, one threshold save-error/recovery, and two stale-revalidation failure/recovery cases. The old baseline showed a saved 73% as 95% and rendered an enabled slider on loading/error with a 6px target. Preferences error left seven enabled switches and one combobox. The repaired pages gate unknown prefs, allow keyboard retry, show the real saved value, and use explicit Save for edited threshold only (28px range target). Keyboard range change and Reset produce zero PATCH until Save. A delayed failure and fast second Enter produce one PATCH; retry confirms one matching PATCH; reload fetches the confirmed value without new writes. A background GET failure after typing an unsaved 72% previously restored 73% after retry, losing the draft. The follow-up fixture preserves 72% through the failed refresh, closes the actual open model popover, blocks all visible edit controls, and permits zero PATCH until explicit Save. After an accepted 72% update, a later authoritative 84% GET no longer displays the old Saved acknowledgement. The actual Models loading state no longer overflows at 320px. All final scenarios have no browser errors or document/main overflow. Ready Preferences retains its existing seven switches and combobox.

This is a targeted preferences reliability fixture, not blanket account or billing coverage: profile's failed usage request currently displays false zero and remains a separately identified defect; Usage correctly distinguishes real zero from unavailable and preserves large token counts. Real auth, theme changes, third-party linking, model availability gates, and server persistence are not simulated end-to-end. The checked source registry remains inventory-only.
