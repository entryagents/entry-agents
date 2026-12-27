# UI architecture Stage A: source coverage gate

This is the first reversible slice of the approved [Entry UI Architecture](https://chatgpt.com/space/page_994f9c4bc6ac8191814c4c339c9615b5). It changes no product layout, styles, tokens, business logic, account state, or deployment settings. The visual baseline remains Entry's existing compact Sable UI. Future clients will reuse the design contracts, but the two existing desktop implementations and desktop backend are legacy and **excluded** from new-client visual parity. The recorded source-root labels are historical, not an assertion that those paths still exist. Client retirement is a separate change; retained legacy desktop API/backend compatibility is outside visual certification. No desktop files are changed here.

## Design acceptance

Follow [the existing workspace principles](ui-design-principles.md): keep the work visible, compact, intentional, accessible and responsive. Preserve honest saved/running/reconnecting/failed/read-only/permission/limit and payment states. Reuse the canonical conversation engine and presentation across interactive, review and automation work; avoid duplicate shells or inferred authority. Use semantic tokens and contextual size variants only when the existing default appearance is unchanged; do not globally enlarge controls. Real, deterministic local component tests precede visual updates. Fixtures must use fabricated data, with no model inference, sandbox credits, live checkout or customer conversation access. Inventory is not evidence of a passing browser or authenticated workflow.

## Registry contract

[ui-coverage-registry.json](ui-coverage-registry.json) is generated from the actual web source tree by `apps/web/scripts/ui-coverage.ts`, checked in for review and exercised by `apps/web/scripts/ui-coverage.test.ts` through the existing isolated CI runner.

- Every actual `page.tsx`, `layout.tsx`, `loading.tsx`, `error.tsx` and `not-found.tsx` (and alternate supported route extensions if introduced) under `apps/web/app` appears exactly once in the core route inventory, including root and bracketed dynamic routes. Every other non-test TSX source under `app` and `components` appears exactly once in the core component inventory, including the shared home component. These are source-file lists, not a claim that each file exports only one component.
- Groups map files to an owning feature area and presentation/state profile, with a required scenario list. Group scenario lists are **requirements**; some scenarios apply only to particular controls in a family. Boundary and shell profiles explicitly cover loading, error, missing route, focus, layout and offline states. UI categories are derived from real files: static dialog hosts (filename, detected JSX tags and literal dialog role), tool renderers, rail panes and actual rail tab IDs, and shared shells. These may overlap core entries.
- The static modal inventory detects source hosts and common JSX tags, not all dynamically constructed dialog instances. A file can host more than one dialog. The complete component-file inventory ensures new TSX files still require review, even when a modal uses an unconventional wrapper or runtime composition. Review actual modal branches while creating each fixture.
- Initially all verification states are deliberately `inventory-only` with `fixturePath: null`. Previous local visual reviews were selective and their harnesses are not committed here. No inferred verification credit is assigned. A later fixture implementation must explicitly record its path, tested states and exact evidence, and revise the registry/test contract so the claim can be independently checked; do not manually change a status to “verified.”
- No runtime code imports this registry. The script reads only local web source. The test fails on missing/extra source files or required scenarios, changed category membership and invented visual claims. New routes must be explicitly classified rather than silently accepted. A source refresh is not a visual approval.

## Entry points

From repository root:

```sh
pnpm --dir apps/web ui:coverage:generate
pnpm --dir apps/web ui:coverage:check
bun test apps/web/scripts/ui-coverage.test.ts
```

Review the generated diff before committing. The generator formats its output using the existing project formatter. The normal `pnpm test:isolated` command discovers the test automatically. Do not run a database migration or launch a paid model to validate this gate.

## Opt-in browser component evidence

The [real component fixture harness](../apps/web/scripts/ui-fixtures/README.md) now covers the compact composer and model-selector context, historical workspace/version picker, PR review hub and automation hub. These are partial component-level DOM, geometry and interaction contracts, with fabricated data, explicit local browser setup and optional screenshots. They do not certify every registered route or shell, authenticated production behavior, server authorization, or all accessibility states. The source registry deliberately retains its inventory-only contract until an explicit independently checked per-state evidence schema is introduced.

## Next stages

Add repeatable real-component fixtures per route family, including light/dark, 320/375/768/1440, a 390px desktop split, short landscape, keyboard/touch/IME, reduced motion, long titles and paths, stale/offline/denied/error/pending/empty cases. Each fixture must prove the actual required interactions and report the states it exercises. Record measured geometry, overflow and focus before applying density or semantic token changes. Before claiming coverage, retain exact rendered evidence and independent review. Preserve the existing architecture, UI identity and billing/runtime behavior until the applicable stage is independently proven.
