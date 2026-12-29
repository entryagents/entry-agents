# Self-host authenticated ingress

The self-host runtime uses an exact-origin check, live authenticated session, and atomic request limits in a private local PostgreSQL database. It is not human verification. Keep sign-in abuse controls, edge throttling and existing billing/concurrency limits in place.

- Create a dedicated database and independent restricted login, both named `entry_ingress`. The login must not own the database, schema or table, belong to other roles, or have elevated privileges. Do not reuse the application or Workflow database.
- Keep PostgreSQL bound to loopback. Use password authentication for the restricted login; create its password securely through the operator's secret manager, never in a committed SQL file.
- As the database administrator, revoke default public access, grant only CONNECT to the restricted login and apply [ingress-limit.sql](ingress-limit.sql). The role must not have CREATE, DELETE or ownership privileges.
- Configure the private environment variables from the [deployment guide](../../docs/DEPLOYMENT.md). Use a random 32-byte hex scope secret, a loopback database URL with the dedicated login, and the canonical public HTTPS auth origin. Keep the scope secret stable across releases.
- Run [ingress-limit-cleanup.sql](ingress-limit-cleanup.sql) periodically as a maintenance role with access only to the dedicated database. Never grant DELETE to the app.
- Build and validate the chosen release in isolation, verify authenticated requests and refusal cases, and only then promote it. A missing or invalid configuration/store must prevent self-host admissions. Vercel keeps its existing BotID mode.

During migration leave the old release and its dedicated replay database intact for rollback; do not reuse its secrets or switch runtime configuration independently of the matching build. After rollback is no longer needed, retire the old infrastructure through the normal operator process.
