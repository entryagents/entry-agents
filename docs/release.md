# Releases

Entry Agent is currently released as a web application. There is no standalone CLI release pipeline.

## Self-hosted web release artifacts

Build and serve are separate responsibilities. Use a disposable Linux builder
and keep the always-on application host unchanged until a verified artifact is
ready. A successful GitHub CI run for the exact commit is a separate gate, not
a substitute for the real production compiler.

### Build contract

A release controller must resolve the immutable 40-character GitHub main SHA,
verify successful required checks on that SHA, and reserve exactly one build
attempt. The controller's own trusted copy of
[`build-release-artifact.sh`](../ops/selfhost/build-release-artifact.sh) and
[`verify-release-artifact.py`](../ops/selfhost/verify-release-artifact.py)
must be installed together in the builder. The script expects Node 24.24.0,
Corepack 0.37.0, GNU coreutils/tar, Git, Bash and Python 3.11 or newer. Provision
these from checksum-verified sources. The following is an example for an
isolated builder, not the production host:

```sh
bash ops/selfhost/build-release-artifact.sh "$EXPECTED_MAIN_SHA" \
  /path/to/public-config.json /path/to/new/artifact-directory
```

The JSON file contains exactly these public build-time settings (supply the
actual deployment's values):

```json
{
  "NEXT_PUBLIC_APP_URL": "https://your-entry.example",
  "NEXT_PUBLIC_SITE_URL": "https://your-entry.example",
  "NEXT_PUBLIC_ENTRY_BOT_PROTECTION": "selfhost-rate",
  "NEXT_PUBLIC_GITHUB_APP_SLUG": "",
  "NEXT_PUBLIC_GITHUB_CLIENT_ID": "",
  "NEXT_PUBLIC_GITHUB_OAUTH_CLIENT_ID": "",
  "NEXT_PUBLIC_VERCEL_APP_CLIENT_ID": "",
  "NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL": ""
}
```

The script verifies source HEAD, runs the frozen package manager install and
webpack build without schema migration commands or production credentials, and
seals the artifact only after source, build and deployment identities match.
No artifact is promoted just because it has a valid checksum. The receipt is
an integrity record, not an authenticated provenance assertion.

### Provider adapter and promotion boundary

Daytona is an optional build provider; it need not replace Boxd or any other
application host. Resource reservations, permissions and available images are
account-specific. In particular, sandbox-visible `nproc` and `free` may
reflect host resources, not the sandbox allocation. Use provider-reported
reservation information. A build should reserve memory independently from CPU
and set a hard wall-clock lifetime (not solely an idle or stopped-time delete
interval). See [Daytona sandbox lifecycle](https://www.daytona.io/docs/sandboxes)
and [resource allocation](https://www.daytona.io/docs/en/sandboxes/).

Controller responsibilities (outside this repository's build scripts):

1. Accept GitHub push webhooks through a verified integration. Re-read the
   authoritative main SHA, independently check required CI results, and record
   one durable idempotent build intent. Duplicate delivery does not start an
   additional machine. If main advances while a build runs, retain the
   immutable artifact but never promote the superseded intent.
2. Allocate exactly one isolated ephemeral builder, with a unique attempt
   identity, bounded command timeouts, hard lifetime, and no production
   credentials. Record its provider ID and poll the actual process exit status.
   Build, transfer, cancellation, and failure are distinct states. A timeout
   or lost acknowledgement must be reconciled to the recorded provider ID,
   not retried as a new machine.
3. Transfer the artifact and receipt to the trusted release host using a
   private authenticated channel. Treat short-lived file URLs as credentials,
   and never log or publish them. Recompute the hash using the digest independently
   recorded by the controller before transfer. Atomically seal the received
   artifact in a controller-owned non-writable directory before hashing or
   validation, then run the trusted verifier before extraction:

   ```sh
   python3 ops/selfhost/verify-release-artifact.py artifact.tar.gz \
     --sha "$EXPECTED_MAIN_SHA" --digest "$EXPECTED_ARTIFACT_SHA256"
   ```

   The verifier rejects mismatches, unsafe archive members and excessive sizes
   without extracting anything. Extract the same sealed bytes to a new
   release path with a bounded, unprivileged extractor; do not overwrite the
   previous release. Verify native runtime compatibility on the serving OS.
   No password, database connection string or runtime environment is included
   in this transfer. Retain both revisions' immutable public assets, including
   fonts and licenses.
4. Delete the exact temporary builder after verified durable transfer, or on
   terminal failure. Poll until provider confirms that exact resource is
   gone; an accepted deletion request may not itself prove destruction.
   Retain the hard lifetime safety backstop and a reconciliation record.
5. Auto-promotion must be a separate reviewed, durable host operation.
   Re-read exact main and CI, verify the signed controller intent and artifact
   receipt, plan any required migrations with explicit authorization,
   close new workflow admission, ensure old workers have quiesced, retain
   pending durable workflow state, switch the versioned service, and check
   public live SHA and health. Keep the previous release and rollback path.
   Never clear outstanding user workspace or workflow claims just to make
   an admission check pass. A failed check leaves the old release serving, or
   rolls back the candidate. Liveness alone does not prove workflow readiness.

This repository does not currently contain the deployment host's Aeroplane
release controller or its credentials. The scripts establish a reusable build
and transfer contract; they do not configure webhooks, provider permissions, or
activate automatic production promotion. Run local verifier fixtures with:

```sh
python3 ops/selfhost/verify-release-artifact-test.py
bash ops/selfhost/build-release-artifact-test.sh
```
