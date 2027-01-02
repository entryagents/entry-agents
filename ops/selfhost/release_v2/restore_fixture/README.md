# Combined application/Workflow restore rehearsal

Run only on a disposable Linux x64 development machine. This conformance
fixture uses Node 24, PostgreSQL 17.12 (the pinned embedded binary package),
Workflow 5.13.2 and Postgres World 5.9.0. It creates a unique private local
PostgreSQL cluster with a randomly selected loopback port and generated
SCRAM password. It never accepts an external DB URL, clones production
data, calls a provider, activates a release or changes ingress.

Install pinned test dependencies with lifecycle scripts disabled. The binary
package requires its documented relative symlinks; verify every manifest path
stays inside its native tree before running that package's hydration script:

```sh
npm ci --ignore-scripts --no-audit --no-fund
cd node_modules/@embedded-postgres/linux-x64
node --input-type=module -e 'import fs from "node:fs";const links=JSON.parse(fs.readFileSync("native/pg-symlinks.json"));if(!links.every(e=>[e.source,e.target].every(p=>typeof p==="string"&&p.startsWith("native/")&&!p.split("/").includes(".."))))process.exit(1)'
node scripts/hydrate-symlinks.js
cd ../../..
sh run-fixture.sh
```

The fixture proves:

- The real pinned Postgres World schema applies all 39 migrations.
- A clean matched application/World checkpoint validates two exact bound runs.
- A later checkpoint retains an old-release-pinned continuation and a real
  SDK start whose queue commit succeeds before its acknowledgement is lost.
- Matched copies reconcile the synthetic unknown application receipt exactly
  once; a second check adds no runs or dispatches. Four actual World run
  records and two queue jobs per deployment remain, with the continuation
  pinned to its predecessor. No real workflow/model executes.
- An earlier World copy paired with the later app copy refuses readiness
  without changing the app. Even a deliberately copied matching checkpoint
  token cannot make the missing run bindings pass.
- The existing exact retained-run observation adapter is used; fallback
  HTTP calls and verifier-triggered dispatches are both zero.

The application receipt and checkpoint tables are synthetic acceptance
fixtures. The exact run ID is retained by the test transport; Entry's
actual cross-store receipt/authority still needs to persist and authenticate
that binding. A production provider's backup/PITR recoverability, distributed
admission fence, application schema, real worker execution and atomic
controller reopen remain unverified. Neither this result nor its
`ready-for-reopen` label is production release permission. Admission stays
closed throughout the test. This test is deliberately not part of the
normal app build or a production migration command.
