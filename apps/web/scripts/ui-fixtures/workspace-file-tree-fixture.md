# Workspace file-list status and keyboard paging fixture

From `apps/web`, run `node scripts/ui-fixtures/workspace-file-tree-run.mjs`,
using the standard `BUN` and `UI_FIXTURE_CHROME` overrides if needed.

This mounts the production WorkspaceFilesTab and useSessionFiles hook against
synthetic local file-list responses. The seven cases at 320, 375, and 1440 px
cover held GET, empty-message 503, malformed successful payload, confirmed empty
repository list, inactive workspace (no file requests), stale refresh and filter
recovery, and keyboard navigation across the 250-row page cap. Refresh is
single-flight and does not mount or create a sandbox. All requests stay in the
local mocked fixture.

The `--baseline` and `--baseline --keyboard` options isolate the two original
regressions for negative-control testing when these fixtures are applied to
the original source: failed list shown as empty and End targeting an unmounted
row.
