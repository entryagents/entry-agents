# Admin Boxd cost telemetry

Server-only configuration (never NEXT_PUBLIC_):

- ENTRY_BOXD_BILLING_ORG_ID: exact immutable ID of the authenticated Boxd key's default organization. Verify via orgs.list() that this ID is default and the credential is an admin. An unrelated organization is not queried.
- ENTRY_HOSTING_BOXD_MACHINE_ID: exact immutable ID of the Entry hosting VM. Verify this against provider metadata before deployment. Never use a machine name. This machine is excluded from workspace attribution and protected from workspace attachment (including legacy alias and create collision), guest commands, stop/pause hooks, admin, direct, bulk, and verified deletion paths.

If either value is absent, provider cost telemetry is unavailable rather than inferred. Entry's recorded USD overflow credit debits are separate and may still be available.

The admin view reads the current UTC calendar month through the report timestamp from provider orgs.usage. It displays provider-reported currency, rates, vCPU-hours, resident RAM GiB-hours, written disk GiB-hours, and estimated costs at current rates. Deleted machines remain included. The provider's completeness flag is metering completeness only, not an invoice. The posted usage-charge ledger is paged separately; it can be partial or unavailable and is not added to the overlapping estimate. Topups, grants and other ledger changes are excluded.

Current persisted exact Boxd machine references support workspace attribution; deleted machines without retained references and references shared across owners remain unattributed. Hosting is always separate. Process-local five-minute cache and single-flight requests avoid repeated retrieval of the large organization history. No historical raw machine IDs or provider owner fields are sent to the browser; live machine cost lookup is capped at 200. This view does not enable deletion or modify provider configuration.
