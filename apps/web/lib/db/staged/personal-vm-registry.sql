-- Dormant design fixture: deliberately outside the numbered migration journal.
-- Run only in a disposable PostgreSQL database. No live backfill or activation.
BEGIN;
CREATE SCHEMA entry_personal_vm_draft;
SET LOCAL search_path TO entry_personal_vm_draft, pg_catalog;
CREATE DOMAIN scoped_id AS text CHECK (VALUE ~ '^[A-Za-z0-9_-]{1,128}$');
CREATE DOMAIN sha256 AS text CHECK (VALUE ~ '^[a-f0-9]{64}$');
CREATE TABLE leases (
  owner_id scoped_id NOT NULL,
  lease_generation scoped_id NOT NULL,
  provider_account scoped_id NOT NULL,
  machine_id scoped_id NOT NULL,
  create_receipt_sha sha256 NOT NULL,
  state text NOT NULL CHECK (state IN ('active', 'retiring', 'uncertain', 'retired')),
  PRIMARY KEY (owner_id, lease_generation),
  UNIQUE (provider_account, machine_id)
);
CREATE UNIQUE INDEX one_unretired_lease_per_owner ON leases(owner_id) WHERE state <> 'retired';
CREATE TABLE workspaces (
  owner_id scoped_id NOT NULL,
  scope_kind text NOT NULL CHECK (scope_kind IN ('chat', 'project')),
  scope_id scoped_id NOT NULL,
  workspace_generation scoped_id NOT NULL,
  lease_generation scoped_id NOT NULL,
  state text NOT NULL CHECK (state IN ('new', 'saved', 'retired')),
  PRIMARY KEY (owner_id, scope_kind, scope_id, workspace_generation),
  UNIQUE (owner_id, scope_kind, scope_id, workspace_generation, lease_generation),
  FOREIGN KEY (owner_id, lease_generation) REFERENCES leases(owner_id, lease_generation)
);
-- Preserve historical generation identities while preventing independent
-- current heads for the same logical workspace on a single owner lease.
-- Replacement must retire the old generation before inserting the new one
-- inside one transaction; retired identities can never reactivate.
CREATE UNIQUE INDEX one_current_workspace_generation
  ON workspaces(owner_id, lease_generation, scope_kind, scope_id)
  WHERE state <> 'retired';
CREATE TABLE chat_bindings (
  owner_id scoped_id NOT NULL,
  chat_id scoped_id NOT NULL,
  scope_kind text NOT NULL CHECK (scope_kind IN ('chat', 'project')),
  scope_id scoped_id NOT NULL,
  workspace_generation scoped_id NOT NULL,
  lease_generation scoped_id NOT NULL,
  active boolean NOT NULL,
  CHECK (scope_kind <> 'chat' OR scope_id = chat_id),
  PRIMARY KEY (owner_id, chat_id, lease_generation, workspace_generation),
  FOREIGN KEY (owner_id, scope_kind, scope_id, workspace_generation, lease_generation)
    REFERENCES workspaces(owner_id, scope_kind, scope_id, workspace_generation, lease_generation)
);
CREATE UNIQUE INDEX one_active_binding_per_chat ON chat_bindings(owner_id, chat_id) WHERE active;
CREATE TABLE archives (
  owner_id scoped_id NOT NULL,
  scope_kind text NOT NULL CHECK (scope_kind IN ('chat', 'project')),
  scope_id scoped_id NOT NULL,
  source_generation scoped_id NOT NULL,
  write_id scoped_id NOT NULL,
  object_key text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes > 0 AND bytes <= 9007199254740991),
  digest sha256 NOT NULL,
  PRIMARY KEY (owner_id, scope_kind, scope_id, source_generation, write_id),
  UNIQUE (owner_id, scope_kind, scope_id, source_generation, write_id, object_key, bytes, digest),
  UNIQUE (object_key),
  FOREIGN KEY (owner_id, scope_kind, scope_id, source_generation)
    REFERENCES workspaces(owner_id, scope_kind, scope_id, workspace_generation),
  CHECK (object_key = 'personal-vm/v1/owners/' || owner_id || '/' || scope_kind || '/' || scope_id || '/' || source_generation || '/' || write_id || '.tar.gz')
);
CREATE TABLE archive_verifications (
  owner_id scoped_id NOT NULL,
  scope_kind text NOT NULL,
  scope_id scoped_id NOT NULL,
  source_generation scoped_id NOT NULL,
  write_id scoped_id NOT NULL,
  object_key text NOT NULL,
  bytes bigint NOT NULL,
  digest sha256 NOT NULL,
  verification_receipt_sha sha256 NOT NULL,
  verified_at timestamptz NOT NULL,
  PRIMARY KEY (owner_id, scope_kind, scope_id, source_generation, write_id),
  FOREIGN KEY (owner_id, scope_kind, scope_id, source_generation, write_id, object_key, bytes, digest)
    REFERENCES archives(owner_id, scope_kind, scope_id, source_generation, write_id, object_key, bytes, digest)
);
CREATE TABLE workspace_heads (
  owner_id scoped_id NOT NULL,
  scope_kind text NOT NULL,
  scope_id scoped_id NOT NULL,
  workspace_generation scoped_id NOT NULL,
  lease_generation scoped_id NOT NULL,
  source_generation scoped_id NOT NULL,
  write_id scoped_id NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (owner_id, scope_kind, scope_id, workspace_generation, lease_generation),
  FOREIGN KEY (owner_id, scope_kind, scope_id, workspace_generation, lease_generation)
    REFERENCES workspaces(owner_id, scope_kind, scope_id, workspace_generation, lease_generation),
  FOREIGN KEY (owner_id, scope_kind, scope_id, source_generation, write_id)
    REFERENCES archive_verifications(owner_id, scope_kind, scope_id, source_generation, write_id)
);
-- An archive may become canonical only once in any target generation.
-- The head revision never resets and is preserved in immutable publication history.
CREATE TABLE checkpoint_publications (
  owner_id scoped_id NOT NULL,
  scope_kind text NOT NULL,
  scope_id scoped_id NOT NULL,
  workspace_generation scoped_id NOT NULL,
  lease_generation scoped_id NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  source_generation scoped_id NOT NULL,
  write_id scoped_id NOT NULL,
  PRIMARY KEY (owner_id, scope_kind, scope_id, workspace_generation, lease_generation, revision),
  UNIQUE (owner_id, scope_kind, scope_id, workspace_generation, lease_generation, source_generation, write_id),
  FOREIGN KEY (owner_id, scope_kind, scope_id, workspace_generation, lease_generation)
    REFERENCES workspaces(owner_id, scope_kind, scope_id, workspace_generation, lease_generation),
  FOREIGN KEY (owner_id, scope_kind, scope_id, source_generation, write_id)
    REFERENCES archive_verifications(owner_id, scope_kind, scope_id, source_generation, write_id)
);
-- Checkpoint and independently verified evidence cannot be overwritten/deleted.
CREATE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Immutable personal VM registry row' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER immutable_archives BEFORE UPDATE OR DELETE ON archives FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER immutable_verifications BEFORE UPDATE OR DELETE ON archive_verifications FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER immutable_publications BEFORE UPDATE OR DELETE ON checkpoint_publications FOR EACH ROW EXECUTE FUNCTION reject_change();
-- Only lifecycle flags may change, not the exact historical identity.
CREATE FUNCTION guard_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Personal VM identity retained' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(OLD) - TG_ARGV[0]) <> (to_jsonb(NEW) - TG_ARGV[0]) THEN
    RAISE EXCEPTION 'Personal VM identity immutable' USING ERRCODE='23514';
  END IF;
  IF TG_ARGV[0] = 'state' AND to_jsonb(OLD)->>'state' = 'retired' AND to_jsonb(NEW)->>'state' <> 'retired' THEN
    RAISE EXCEPTION 'Retired identity cannot reactivate' USING ERRCODE='23514';
  END IF;
  IF TG_ARGV[0] = 'active' AND to_jsonb(OLD)->>'active' = 'false' AND to_jsonb(NEW)->>'active' = 'true' THEN
    RAISE EXCEPTION 'Inactive chat binding cannot reactivate' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER immutable_lease BEFORE UPDATE OR DELETE ON leases FOR EACH ROW EXECUTE FUNCTION guard_identity('state');
CREATE TRIGGER immutable_workspace BEFORE UPDATE OR DELETE ON workspaces FOR EACH ROW EXECUTE FUNCTION guard_identity('state');
CREATE TRIGGER immutable_binding BEFORE UPDATE OR DELETE ON chat_bindings FOR EACH ROW EXECUTE FUNCTION guard_identity('active');
-- All canonical head writes acquire workspace UPDATE. A reader holding SHARE
-- on the workspace serializes even a first head insertion (no phantom head).
CREATE FUNCTION fence_head_write() RETURNS trigger LANGUAGE plpgsql SET search_path TO entry_personal_vm_draft, pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Personal VM head retained' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (to_jsonb(OLD) - 'source_generation' - 'write_id' - 'revision') <> (to_jsonb(NEW) - 'source_generation' - 'write_id' - 'revision') THEN
    RAISE EXCEPTION 'Personal VM head identity immutable' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM workspaces WHERE owner_id=NEW.owner_id AND scope_kind=NEW.scope_kind AND scope_id=NEW.scope_id AND workspace_generation=NEW.workspace_generation AND lease_generation=NEW.lease_generation FOR UPDATE;
  IF TG_OP = 'INSERT' AND NEW.revision <> 1 THEN
    RAISE EXCEPTION 'Checkpoint initial revision must be one' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.revision <> OLD.revision + 1 OR (NEW.source_generation, NEW.write_id) = (OLD.source_generation, OLD.write_id)) THEN
    RAISE EXCEPTION 'Checkpoint revision must advance to a different receipt' USING ERRCODE='23514';
  END IF;
  INSERT INTO checkpoint_publications VALUES (NEW.owner_id, NEW.scope_kind, NEW.scope_id, NEW.workspace_generation, NEW.lease_generation, NEW.revision, NEW.source_generation, NEW.write_id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER fenced_head BEFORE INSERT OR UPDATE OR DELETE ON workspace_heads FOR EACH ROW EXECUTE FUNCTION fence_head_write();
COMMIT;
