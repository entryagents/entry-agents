# Workspace-free workflow invariant matrix

Run from the repository root after installing the normal development dependencies:

```sh
python3 scripts/workspace-free-invariants/run.py
```

The runner temporarily copies the actual `app/workflows/chat.test.ts` fixture and
injects the two checked-in snippets. It executes only the generated matrix in
Bun, then removes its own fixture. Existing tests and product source are not
modified. It will refuse to overwrite an existing generated test. Use an
isolated checkout when running other test processes simultaneously.

The Cartesian matrix covers eight workspace metadata hints, eight ordinary
text/research prompts, four plan/auto-Git policies, five terminal outcomes and two
historical image states (2,560 actual workflow invocations). It asserts exact
model entry and terminal behavior, zero provider calls, no workspace R2 I/O,
no workspace billing/admission/backup jobs, no auto-Git or lifecycle kick.
The model, SDK and database are mocked as in the existing workflow fixture; this
is not a live provider or production traffic test. Physical demand and admission
fences have their own native PostgreSQL fixtures.

Template anchors and the provider mock replacement are checked explicitly so
changes to the ordinary fixture cannot silently invalidate the provider guard.
