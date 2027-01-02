"""Owner-enrolled, read-only evidence for the release supervisor.

This module does not establish the writer fence, mint authorization, take a
backup, or perform a restore. The controller must hold its independently
verified exclusion throughout all observations and backup creation.
"""
from __future__ import annotations
import hashlib
import json
import os
import re
import stat
import subprocess
import time
from pathlib import Path
from release_supervisor import Intent, Refused

ROOT = Path("/etc/entry-release-v2")
BACKUP = Path("/var/lib/entry-release-v2")
HEX = re.compile(r"[0-9a-f]{64}\Z")
# No user content leaves PostgreSQL. Hashes preserve identity of waiting work.
APP = """
SELECT jsonb_build_object(
 'database',current_database(),'user',current_user,
 'oid',(SELECT oid::bigint FROM pg_database WHERE datname=current_database()),
 'active_chats',(SELECT count(*) FROM public.chats WHERE status IS NULL OR status NOT IN ('idle','completed','failed','cancelled') OR active_stream_id IS NOT NULL),
 'automation_runs',(SELECT count(*) FROM public.automation_runs WHERE status IS NULL OR status NOT IN ('succeeded','failed','cancelled','skipped_insufficient_credits')),
 'review_runs',(SELECT count(*) FROM public.pr_review_runs WHERE status IS NULL OR status NOT IN ('completed','failed','cancelled','skipped_insufficient_credits')),
 'review_claims',(SELECT count(*) FROM public.automatic_pr_review_requests WHERE state IS NULL OR state NOT IN ('pending','consumed','discarded')),
 'ingress_claims',(SELECT count(*) FROM public.chat_ingress_attempts WHERE status IS NULL OR status NOT IN ('cancelled','completed','failed')),
 'compaction_claims',(SELECT count(*) FROM public.chat_compaction_attempts WHERE status IS NULL OR status NOT IN ('published','stale','failed','cancelled')),
 'handoff_claims',(SELECT count(*) FROM public.chat_segment_handoff_intents WHERE state IS DISTINCT FROM 'bound'),
 'sandbox_claims',(SELECT count(*) FROM public.sandbox_admissions WHERE status IS NULL OR status <> 'waiting'),
 'image_claims',(SELECT count(*) FROM public.image_generation_attempts WHERE status IS NULL OR status NOT IN ('settled','refused')),
 'credit_claims',(SELECT count(*) FROM public.credit_operation_holds WHERE state IS NULL OR state NOT IN ('settled','blocked','cancelled')),
 'review_post_leases',(SELECT count(*) FROM public.review_post_leases WHERE expires_at > transaction_timestamp()),
 'billing_claims',(SELECT count(*) FROM public.users WHERE active_billing_run_id IS NOT NULL),
 'unresolved_occurrences',(SELECT count(*) FROM public.scheduled_automation_occurrences),
 'snap_claims',(SELECT count(*) FROM public.snap_runtime_dispatches WHERE status IS NULL OR status NOT IN ('settled','preflight_failed')),
 'saved_prompt_chats',(SELECT count(*) FROM public.chats WHERE queued_prompts IS NOT NULL AND queued_prompts <> '[]'::jsonb),
 'saved_prompt_digest',(SELECT encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(id,queued_prompts) ORDER BY id)::text,'[]'),'UTF8')),'hex') FROM public.chats WHERE queued_prompts IS NOT NULL AND queued_prompts <> '[]'::jsonb)
)
"""
WORLD = """
SELECT jsonb_build_object(
 'database',current_database(),'user',current_user,
 'oid',(SELECT oid::bigint FROM pg_database WHERE datname=current_database()),
 'active_runs',(SELECT count(*) FROM workflow.workflow_runs WHERE status IS NULL OR status::text NOT IN ('completed','failed','cancelled')),
 'jobs',(SELECT count(*) FROM graphile_worker._private_jobs),
 'delivery_leases',(SELECT count(*) FROM workflow.workflow_run_delivery_leases),
 'unresolved_hooks',(SELECT count(*) FROM workflow.workflow_hooks h LEFT JOIN workflow.workflow_runs r ON h.run_id=r.id WHERE r.id IS NULL OR r.status::text NOT IN ('completed','failed','cancelled')),
 'unresolved_admissions',(SELECT count(*) FROM workflow.workflow_start_hook_admissions a LEFT JOIN workflow.workflow_runs r ON a.run_id=r.id WHERE a.decision IS NULL OR a.decision NOT IN ('accepted','rejected') OR (a.decision='accepted' AND (r.id IS NULL OR r.status::text NOT IN ('completed','failed','cancelled'))) OR (a.decision='rejected' AND r.id IS NOT NULL AND r.status::text NOT IN ('completed','failed','cancelled')))
)
"""
# Exact physical rows (including legacy duplicates) and selected catalog
# objects are hashed in PostgreSQL; no SQL definitions or rows are returned.
SIZE = """
SELECT jsonb_build_object(
 'database',current_database(),'user',current_user,
 'oid',(SELECT oid::bigint FROM pg_database WHERE datname=current_database()),
 'bytes',pg_database_size(current_database())
)
"""
SESSIONS = """
SELECT jsonb_build_object(
 'database',current_database(),'user',current_user,
 'oid',(SELECT oid::bigint FROM pg_database WHERE datname=current_database()),
 'stats_visible',pg_has_role(current_user,'pg_read_all_stats','USAGE'),
 'other_client_sessions',(SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND (backend_type IS NULL OR backend_type='client backend'))
)
"""
SCHEMA = """
WITH j AS (
 SELECT count(*) n,
 coalesce(jsonb_agg(jsonb_build_array(id,hash,created_at) ORDER BY id),'[]'::jsonb) a
 FROM drizzle.__drizzle_migrations
), objects AS (
 SELECT jsonb_build_array('column',n.nspname,c.relname,a.attname,
 pg_catalog.format_type(a.atttypid,a.atttypmod),a.attnotnull,
 pg_catalog.pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated) v
 FROM pg_catalog.pg_attribute a
 JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
 WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m') AND a.attnum>0 AND NOT a.attisdropped
 UNION ALL
 SELECT jsonb_build_array('constraint',n.nspname,c.relname,k.conname,pg_catalog.pg_get_constraintdef(k.oid),k.convalidated)
 FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid=k.conrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
 UNION ALL
 SELECT jsonb_build_array('index',n.nspname,c.relname,pg_catalog.pg_get_indexdef(i.indexrelid),i.indisvalid,i.indisready)
 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid=i.indrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
)
SELECT jsonb_build_object('database',current_database(),'user',current_user,
 'oid',(SELECT oid::bigint FROM pg_database WHERE datname=current_database()),
 'rows',j.n,'journal_digest',encode(sha256(convert_to(j.a::text,'UTF8')),'hex'),
 'catalog_digest',(SELECT encode(sha256(convert_to(coalesce(jsonb_agg(v ORDER BY v::text)::text,'[]'),'UTF8')),'hex') FROM objects),
 'migration_0119',(SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at=1798812685195 AND hash='b6741f167ca31956a8c8b0971ef739dead893666edaa51ff1ddb019d3c489fbd'),
 'migration_0119_conflicts',(SELECT count(*) FROM drizzle.__drizzle_migrations WHERE (created_at=1798812685195 OR hash='b6741f167ca31956a8c8b0971ef739dead893666edaa51ff1ddb019d3c489fbd') AND (created_at IS DISTINCT FROM 1798812685195 OR hash IS DISTINCT FROM 'b6741f167ca31956a8c8b0971ef739dead893666edaa51ff1ddb019d3c489fbd'))
) FROM j
"""
def digest(v):
    return hashlib.sha256(json.dumps(v,sort_keys=True,separators=(',',':')).encode()).hexdigest()

def unique(pairs):
    out={}
    for k,v in pairs:
        if k in out:
            raise Refused("ambiguous evidence")
        out[k]=v
    return out

def parse(raw):
    try:
        return json.loads(raw,object_pairs_hook=unique)
    except (ValueError,UnicodeError,TypeError):
        raise Refused("invalid evidence") from None

def protected(path: Path, max_size=1024*1024, *, metadata_only=False):
    """Require an immutable-to-app root-owned path and all its ancestors."""
    try:
        for parent in path.parents:
            s=parent.lstat()
            if not stat.S_ISDIR(s.st_mode) or s.st_uid!=0 or s.st_mode & 0o022:
                raise Refused("unprotected evidence directory")
        with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW),"rb") as f:
            s=os.fstat(f.fileno())
            if not stat.S_ISREG(s.st_mode) or s.st_uid!=0 or s.st_mode & 0o077 or s.st_nlink!=1 or s.st_size>max_size:
                raise Refused("unprotected evidence file")
            if metadata_only:
                return None
            data=f.read(max_size+1)
            if len(data)>max_size:
                raise Refused("evidence file exceeds limit")
            return data
    except OSError:
        raise Refused("missing protected evidence") from None

def fields(v, keys):
    if type(v) is not dict or set(v)!=set(keys):
        raise Refused("invalid evidence fields")

def sha(v):
    return type(v) is str and HEX.fullmatch(v) is not None and v != "0"*64

class DatabaseEvidence:
    def __init__(self, config):
        fields(config,("app","world","pre","post","rollback_schema"))
        for role in ("app","world"):
            fields(config[role],("database","user","oid"))
            if not all(type(config[role][k]) is str and config[role][k] for k in ("database","user")) or type(config[role]["oid"]) is not int or config[role]["oid"]<=0:
                raise Refused("invalid registered database identity")
        for state,rows,migrated in (("pre",120,0),("post",121,1)):
            fields(config[state],("rows","journal_digest","catalog_digest","migration_0119","migration_0119_conflicts"))
            c=config[state]
            if c["rows"]!=rows or c["migration_0119"]!=migrated or c["migration_0119_conflicts"]!=0 or not sha(c["journal_digest"]) or not sha(c["catalog_digest"]):
                raise Refused("invalid registered schema fingerprint")
        if config["rollback_schema"] not in ("pre","post"):
            raise Refused("rollback compatibility not registered")
        self.config=config

    @classmethod
    def load(cls):
        protected(ROOT/"db-services.conf",metadata_only=True)
        return cls(parse(protected(ROOT/"db-evidence.json")))

    def _query(self,role,sql):
        if role not in ("app","world") or sql not in (APP,WORLD,SCHEMA,SESSIONS,SIZE):
            raise Refused("unregistered evidence query")
        env={"PATH":"/usr/bin:/bin","LANG":"C","PGSERVICEFILE":str(ROOT/"db-services.conf"),"PGCONNECT_TIMEOUT":"10","PGOPTIONS":"-c statement_timeout=10000 -c lock_timeout=3000 -c idle_in_transaction_session_timeout=15000 -c search_path=pg_catalog"}
        command="BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='10s'; "+sql+"; COMMIT;"
        try:
            p=subprocess.run(["/usr/bin/psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1","-d","service="+role],input=command.encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=env,timeout=20,check=True)
        except (OSError,subprocess.SubprocessError):
            raise Refused("database observation failed") from None
        if len(p.stdout)>16384:
            raise Refused("database evidence exceeds limit")
        v=parse(p.stdout)
        if type(v) is not dict or any(v.get(k)!=expected for k,expected in self.config[role].items()):
            raise Refused("database identity mismatch")
        return {k:x for k,x in v.items() if k not in self.config[role]}

    def disposition(self,intent:Intent,generation):
        intent.validate()
        app=self._query("app",APP); world=self._query("world",WORLD)
        saved=("saved_prompt_chats","saved_prompt_digest")
        expected_app={"active_chats","automation_runs","review_runs","review_claims","ingress_claims","compaction_claims","handoff_claims","sandbox_claims","image_claims","credit_claims","review_post_leases","billing_claims","unresolved_occurrences","snap_claims",*saved}
        expected_world={"active_runs","jobs","delivery_leases","unresolved_hooks","unresolved_admissions"}
        fields(app,expected_app); fields(world,expected_world)
        if not sha(app["saved_prompt_digest"]) or type(app["saved_prompt_chats"]) is not int or app["saved_prompt_chats"]<0:
            raise Refused("invalid saved prompt evidence")
        if any(type(v) is not int or v!=0 for k,v in app.items() if k not in saved) or any(type(v) is not int or v!=0 for v in world.values()):
            raise Refused("durable work remains nonterminal or unknown")
        return {"app":app,"world":world,"identity_digest":digest({"app":self.config["app"],"world":self.config["world"]})}

    def verify_schema(self,intent,generation,*,migrated):
        intent.validate()
        if type(migrated) is not bool:
            raise Refused("invalid schema phase")
        observed=self._query("app",SCHEMA)
        if observed!=self.config["post" if migrated else "pre"]:
            raise Refused("schema fingerprint mismatch")
        return observed

    def recovery_compatible(self,intent,generation):
        return self.verify_schema(intent,generation,migrated=self.config["rollback_schema"]=="post")

    def database_sizes(self,intent,generation):
        intent.validate()
        result={}
        for role in ("app","world"):
            v=self._query(role,SIZE)
            fields(v,("bytes",))
            if type(v["bytes"]) is not int or v["bytes"]<=0:
                raise Refused("database size not verified")
            result[role]=v["bytes"]
        return result

    def writer_exclusion(self,intent,generation):
        """A snapshot only; external owner-controlled exclusion stays required."""
        intent.validate()
        result={}
        for role in ("app","world"):
            v=self._query(role,SESSIONS)
            fields(v,("stats_visible","other_client_sessions"))
            if v["stats_visible"] is not True or type(v["other_client_sessions"]) is not int or v["other_client_sessions"]!=0:
                raise Refused("live database writer sessions not excluded")
            result[role]=v
        return result

    def candidate_ready(self,intent,generation):
        """Observe schema and both identities; not worker or HTTP readiness."""
        schema=self.verify_schema(intent,generation,migrated=True)
        world=self._query("world",WORLD)
        fields(world,("active_runs","jobs","delivery_leases","unresolved_hooks","unresolved_admissions"))
        if any(type(v) is not int or v<0 for v in world.values()):
            raise Refused("invalid workflow observation")
        return {"schema":schema,"world":world,"identity_digest":digest({"app":self.config["app"],"world":self.config["world"]})}

    def _stored_archive_digest(self,intent,role):
        if role not in ("app","world"):
            raise Refused("invalid archive role")
        path=BACKUP/"paired-archives"/intent.attempt/(role+".dump.age")
        try:
            for parent in path.parents:
                st=parent.lstat()
                if not stat.S_ISDIR(st.st_mode) or st.st_uid!=0 or st.st_mode&0o022:
                    raise Refused("unprotected archive directory")
            with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW),"rb") as f:
                st=os.fstat(f.fileno())
                if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_mode&0o077 or st.st_nlink!=1 or st.st_size<=0:
                    raise Refused("unprotected backup archive")
                end=time.monotonic()+60
                h=hashlib.sha256()
                while block:=f.read(1024*1024):
                    if time.monotonic()>end: raise Refused("backup archive read exceeded deadline")
                    h.update(block)
                final=os.fstat(f.fileno())
                if (final.st_size,final.st_mtime_ns,final.st_ctime_ns)!=(st.st_size,st.st_mtime_ns,st.st_ctime_ns):
                    raise Refused("backup archive changed during observation")
                return h.hexdigest()
        except OSError:
            raise Refused("backup archive unavailable") from None

    def backup(self,intent,generation,*,migrated=False):
        """Verify an independently signed paired backup/restore receipt, not
        an action acknowledgement. The owner pipeline must sign only after
        authentic provider identity and isolated paired restore verification."""
        from dataclasses import asdict
        intent.validate()
        raw=protected(BACKUP/"paired-backup.json",65536)
        signature=protected(BACKUP/"paired-backup.sig",8192)
        public=protected(ROOT/"backup-verifier.pub",8192)
        # Existing immutable owner-controlled paths; no secret or caller paths.
        # Re-open bytes through pipes, so verification binds exact snapshot.
        try:
            import tempfile
            with tempfile.TemporaryFile() as key,tempfile.TemporaryFile() as sig:
                key.write(public);key.flush();key.seek(0)
                sig.write(signature);sig.flush();sig.seek(0)
                subprocess.run(["/usr/bin/openssl","dgst","-sha256","-verify",f"/proc/self/fd/{key.fileno()}","-signature",f"/proc/self/fd/{sig.fileno()}"],input=raw,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,env={"PATH":"/usr/bin:/bin","LANG":"C"},pass_fds=(key.fileno(),sig.fileno()),timeout=10,check=True)
        except (OSError,subprocess.SubprocessError):
            raise Refused("paired backup signature not verified") from None
        r=parse(raw)
        fields(r,("intent","generation","observed_at","disposition_digest","pre_schema_digest","app_backup","world_backup","paired_restore_digest"))
        if r["intent"]!=asdict(intent) or r["generation"]!=generation or type(r["observed_at"]) is not int or not 0<=time.time()-r["observed_at"]<=3600:
            raise Refused("backup is stale or belongs to another generation")
        for name in ("app_backup","world_backup","paired_restore_digest"):
            if not sha(r[name]):
                raise Refused("paired recovery evidence missing")
        if type(migrated) is not bool or r["app_backup"]==r["world_backup"] or not sha(r["disposition_digest"]) or r["pre_schema_digest"]!=digest(self.config["pre"]):
            raise Refused("paired backup does not match registered pre schema")
        for role in ("app","world"):
            if self._stored_archive_digest(intent,role)!=r[role+"_backup"]:
                raise Refused("stored encrypted backup digest mismatch")
        self.verify_schema(intent,generation,migrated=migrated)
        if not migrated and r["disposition_digest"]!=digest(self.disposition(intent,generation)):
            raise Refused("paired backup does not match current disposition")
        return {"receipt_digest":hashlib.sha256(raw).hexdigest(),"app_backup":r["app_backup"],"world_backup":r["world_backup"],"paired_restore_digest":r["paired_restore_digest"]}
