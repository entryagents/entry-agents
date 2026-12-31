-- Disposable fixture rollback only. Never run against an activated registry.
BEGIN;
DROP SCHEMA entry_personal_vm_draft CASCADE;
COMMIT;
