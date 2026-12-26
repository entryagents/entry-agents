# Verified Boxd workspace cleanup: rollout safety gate

Do not enable destructive cleanup in shared/production environments yet. The default is fail-closed. The operator-only variable `ENTRY_ENABLE_VERIFIED_BOXD_DELETE=isolated-canary` plus the exact `ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID` is for that single isolated test VM with no other writers. No interactive terminal, dev-server, git or SSH session may use it. Existing active chat/provisioning/command records are checked and their shared physical machine rows are claimed before backup and rechecked before deletion. Direct terminal, Git branch creation, connect-repo, and dev-server requests now acquire a shared-machine row-locked operation marker before connecting. This is not yet comprehensive: agent/tool admission, other direct Git/files routes, SSH and background process quiescence still need coverage, and a process can write after the archive is built.

## Backup and deletion behavior

- Full workspace tarball, including hidden files and build directories, with no file exclusions. The compressed archive must fit the plan limit. If it doesn't fit or the tar/readback/HEAD checks fail, retain the physical VM and its handle. User can remove files they no longer need, or support can increase the backup limit. Never delete the VM to enforce the limit.
- A new R2 object is written, checked by streamed SHA-256 readback and HEAD byte count, then persisted with hash and size before delete. Only confirmed provider absence permits clearing the machine ID; retries without a current verified archive retain the handle.
- Provider auto-destroy is disabled when creating new VMs; normal auto-suspend and auto-hibernate settings stay enabled. Existing provider timers must be inspected and disabled separately (installed SDK exposes no setter for auto-destroy). No bulk cleanup of existing machines or name-only legacy state. An already absent machine without a verified archive cannot be safely rebuilt; retain the record for explicit recovery.
- Verified R2 archives are excluded from automated snapshot expiry and cap deletion until a replacement retention policy with safe last-copy guarantees is implemented. This incurs R2 storage cost; orphaned and superseded objects need a separate safe garbage-collection design.
- A verified backup restore downloads, checksum-validates, validates tar contents and extracts before making a new workspace available. Preserve archive pointer on failure, never treat an R2 failure as successful empty restore.

## Launch gate

Before enabling in a shared environment, extend the machine-scoped atomic admission to remaining mutable commands, Git/files routes, provisioning/reconnect and provider-side SSH; quiesce background writers for the archive/delete window. Exercise race tests and verify end-to-end upload, delete, restore and provider billing with an isolated test VM. Until then do not promise loss-free deletion; default-disabled behavior is deliberate.
