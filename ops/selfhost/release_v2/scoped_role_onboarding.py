"""Owner-enrolled role onboarding PLAN and read-only VERIFY; never executes DDL.

Produces exact, reviewable NOLOGIN stage SQL; post-0119 grant is a distinct
plan. No passwords, PUBLIC/CONNECT changes, ownership, schema CREATE, global
privileges or unscoped grants. A successful stage is not deployment authority.
"""
from __future__ import annotations
import hashlib,json,os,re,subprocess,sys
from pathlib import Path
from database_evidence import ROOT,Refused,protected,parse,digest,fields
from role_onboarding_plan import LEGACY,RETAINED,CANDIDATE,NEW,GRAPHILE_RLS,WORLD_SCHEMAS,app_scope,world_scope,role_shape
CONFIG=ROOT/"role-onboarding-input.json"
SERVICES=ROOT/"role-onboarding-services.conf"
PLAN=ROOT/"role-onboarding-plan.json"
NAME=re.compile(r"[a-z_][a-z0-9_]{0,62}\Z")
OWNERS={"app":("neondb","neondb_owner"),"world":("entry_workflow","entry_workflow")}
ROLES={s:(f"entry_{s}_legacy",f"entry_{s}_candidate") for s in OWNERS}
DML=("SELECT","INSERT","UPDATE","DELETE")


# Existing read-only diagnostics exception. No grants for these objects are
# generated. Exact extension owner/version is separately enrolled by operator.
PGSS_ALLOWED=(
 {"kind":"function","schema":"public","name":"pg_stat_statements","args":["bool"],"privileges":["EXECUTE"]},
 {"kind":"function","schema":"public","name":"pg_stat_statements_info","args":[],"privileges":["EXECUTE"]},
 {"kind":"table","schema":"public","name":"pg_stat_statements","args":[],"privileges":["SELECT"]},
 {"kind":"table","schema":"public","name":"pg_stat_statements_info","args":[],"privileges":["SELECT"]})
PGSS_META = """
WITH e AS (SELECT e.oid,e.extversion,pg_get_userbyid(e.extowner) owner,n.nspname schema
 FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_stat_statements'),
 f AS (SELECT p.oid,p.proname AS name,pg_get_userbyid(p.proowner) owner,
  n.nspname AS schema,l.lanname AS language,p.prosecdef,p.probin,p.prosrc,p.prokind,p.proisstrict,
  coalesce((SELECT jsonb_agg(t.typname ORDER BY a.ordinality) FROM unnest(p.proargtypes) WITH ORDINALITY a(oid,ordinality) JOIN pg_type t ON t.oid=a.oid),'[]') args,
  EXISTS(SELECT 1 FROM pg_depend d JOIN e ON e.oid=d.refobjid WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.refclassid='pg_extension'::regclass AND d.deptype='e') member
 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
 WHERE n.nspname='public' AND p.proname IN ('pg_stat_statements','pg_stat_statements_info')),
 v AS (SELECT c.relname name,c.relkind kind,pg_get_userbyid(c.relowner) owner,n.nspname schema,
  EXISTS(SELECT 1 FROM pg_depend d JOIN e ON e.oid=d.refobjid WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.refclassid='pg_extension'::regclass AND d.deptype='e') member,
  (SELECT count(*) FROM pg_depend d JOIN pg_rewrite rw ON rw.oid=d.objid
   WHERE rw.ev_class=c.oid AND d.classid='pg_rewrite'::regclass AND
    ((d.refclassid='pg_class'::regclass AND d.refobjid<>c.oid) OR
     (d.refclassid='pg_proc'::regclass AND NOT EXISTS(SELECT 1 FROM f WHERE f.oid=d.refobjid AND f.name=c.relname AND f.member)))) unexpected_dependencies,
  (SELECT count(*) FROM pg_depend d JOIN pg_rewrite rw ON rw.oid=d.objid JOIN f ON f.oid=d.refobjid
   WHERE rw.ev_class=c.oid AND d.classid='pg_rewrite'::regclass AND d.refclassid='pg_proc'::regclass AND f.name=c.relname AND f.member) expected_dependencies
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname IN ('pg_stat_statements','pg_stat_statements_info'))
SELECT jsonb_build_object('extension',(SELECT jsonb_build_object('version',extversion,'owner',owner,'schema',schema) FROM e),
 'functions',coalesce((SELECT jsonb_agg(to_jsonb(f)-'oid' ORDER BY f.name) FROM f),'[]'),
 'views',coalesce((SELECT jsonb_agg(to_jsonb(v) ORDER BY v.name) FROM v),'[]'))
"""
def pgss_exception(meta,expected):
    if expected is None:
        req(meta=={"extension":None,"functions":[],"views":[]},"unenrolled diagnostics extension")
        return []
    fields(expected,("owner","member_owner","version"))
    req(type(expected["owner"]) is str and NAME.fullmatch(expected["owner"]) and type(expected["member_owner"]) is str and NAME.fullmatch(expected["member_owner"]) and expected["version"] in ("1.10","1.11"),"unverified diagnostics enrollment")
    req(meta["extension"]=={"version":expected["version"],"owner":expected["owner"],"schema":"public"},"diagnostics extension identity differs")
    functions=meta["functions"]; views=meta["views"]
    req(len(functions)==2 and len(views)==2,"ambiguous diagnostics members")
    for name in ("pg_stat_statements","pg_stat_statements_info"):
        fs=[x for x in functions if x["name"]==name];vs=[x for x in views if x["name"]==name]
        req(len(fs)==len(vs)==1,"missing diagnostics member")
        f,v=fs[0],vs[0]
        source="pg_stat_statements_"+expected["version"].replace(".","_") if name=="pg_stat_statements" else "pg_stat_statements_info"
        req(f=={"name":name,"owner":expected["member_owner"],"schema":"public","language":"c","prosecdef":False,"probin":"$libdir/pg_stat_statements","prosrc":source,"prokind":"f","proisstrict":True,"args":["bool"] if name=="pg_stat_statements" else [],"member":True},"diagnostics function not exact native member")
        req(v=={"name":name,"kind":"v","owner":expected["member_owner"],"schema":"public","member":True,"unexpected_dependencies":0,"expected_dependencies":1},"diagnostics view not exact extension member")
    return list(PGSS_ALLOWED)

DESKTOP="desktop_device_codes"
DESKTOP_COLS=[
 ["device_code","text",True,None],["code","text",False,None],
 ["session_token","text",False,None],["user_id","text",False,None],
 ["status","text",True,"'pending'::text"],["created_at","timestamp with time zone",True,"now()"],
 ["expires_at","timestamp with time zone",True,None],["approved_at","timestamp with time zone",False,None]]
DESKTOP_READ=("code","device_code","status","expires_at")
DESKTOP_WRITE=("status","session_token","user_id","approved_at")
DESKTOP_META = """
SELECT jsonb_build_object(
 'columns',coalesce((SELECT jsonb_agg(jsonb_build_array(a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum) FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=to_regclass('public.desktop_device_codes') AND a.attnum>0 AND NOT a.attisdropped),'[]'),
 'constraints',coalesce((SELECT jsonb_agg(pg_get_constraintdef(c.oid) ORDER BY pg_get_constraintdef(c.oid)) FROM pg_constraint c WHERE c.conrelid=to_regclass('public.desktop_device_codes')),'[]')
)
"""
def require_desktop(snapshot,owner):
    rows=[x for x in snapshot["relations"] if x["schema"]=="public" and x["name"]==DESKTOP]
    req(rows==[{"schema":"public","name":DESKTOP,"kind":"r","owner":owner,"rls":False,"force_rls":False}],"desktop relation owner/kind/RLS differs")
    meta=snapshot["desktop"]
    fields(meta,("columns","constraints"))
    columns=meta["columns"]
    req(type(columns) is list and len(columns) in (8,9),"desktop column count differs")
    required=sorted(DESKTOP_COLS)
    allowed=(required,sorted(DESKTOP_COLS+[["code_challenge","text",False,None]]))
    req(sorted(columns) in allowed and meta["constraints"]==["PRIMARY KEY (device_code)","UNIQUE (code)"],"desktop column/constraint shape differs")

SEQ=("USAGE","SELECT")
WORLD_REL={
"graphile_worker": {
 "_private_job_queues":"r","_private_jobs":"r","_private_known_crontabs":"r","_private_tasks":"r",
 "job_queues_id_seq":"S","jobs":"v","jobs_id_seq1":"S","migrations":"r","tasks_id_seq":"S"},
"workflow": {
 "workflow_event_slots":"r","workflow_events":"r","workflow_hooks":"r",
 "workflow_invocations":"r","workflow_invocations_sequence_seq":"S","workflow_job_lock_holders":"r",
 "workflow_lock_calls":"r","workflow_lock_keys":"r","workflow_rate_limits":"r",
 "workflow_run_delivery_leases":"r","workflow_runs":"r","workflow_snapshots":"r",
 "workflow_start_hook_admissions":"r","workflow_steps":"r","workflow_stream_chunks":"r",
 "workflow_swept_runs":"r","workflow_waits":"r"},
"workflow_drizzle":{"workflow_migrations":"r","workflow_migrations_id_seq":"S"}}
# Exact PostgreSQL 17.12 pinned World 5.9.0/39 migration catalog inventory.
WORLD_FUNC={
 "add_job":("text","json","text","timestamptz","int4","text","int4","_text","text"),
 "add_jobs":("graphile_worker._job_spec","bool"),
 "complete_jobs":("_int8",),"force_unlock_workers":("_text",),
 "permanently_fail_jobs":("_int8","text"),"remove_job":("text",),
 "reschedule_jobs":("_int8","timestamptz","int4","int4","int4")}
IDENTITY="""SELECT jsonb_build_object('database',current_database(),'owner',pg_get_userbyid(datdba),'user',current_user,'oid',oid::bigint) FROM pg_database WHERE datname=current_database()"""
RELATIONS="""SELECT coalesce(jsonb_agg(jsonb_build_object('schema',n.nspname,'name',c.relname,'kind',c.relkind,'owner',pg_get_userbyid(c.relowner),'rls',c.relrowsecurity,'force_rls',c.relforcerowsecurity) ORDER BY n.nspname,c.relname),'[]') FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','drizzle','workflow','workflow_drizzle','graphile_worker') AND c.relkind IN ('r','p','v','m','S')"""
SEQUENCES="""SELECT coalesce(jsonb_agg(jsonb_build_object('sequence_schema',sn.nspname,'sequence_name',s.relname,'table_schema',tn.nspname,'table_name',t.relname,'column_name',a.attname,'owner',pg_get_userbyid(s.relowner)) ORDER BY sn.nspname,s.relname),'[]') FROM pg_class s JOIN pg_namespace sn ON sn.oid=s.relnamespace JOIN pg_depend d ON d.classid='pg_class'::regclass AND d.objid=s.oid AND d.refclassid='pg_class'::regclass AND d.deptype IN ('a','i') JOIN pg_class t ON t.oid=d.refobjid JOIN pg_namespace tn ON tn.oid=t.relnamespace JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid WHERE s.relkind='S' AND tn.nspname IN ('public','workflow','graphile_worker')"""
FUNCTIONS="""SELECT coalesce(jsonb_agg(jsonb_build_object('schema',n.nspname,'name',p.proname,'kind',p.prokind,'owner',pg_get_userbyid(p.proowner),'security_definer',p.prosecdef,'args',coalesce((SELECT jsonb_agg(jsonb_build_array(tn.nspname,t.typname) ORDER BY a.ordinality) FROM unnest(p.proargtypes) WITH ORDINALITY a(oid,ordinality) JOIN pg_type t ON t.oid=a.oid JOIN pg_namespace tn ON tn.oid=t.typnamespace),'[]')) ORDER BY n.nspname,p.proname,p.oid),'[]') FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('workflow','workflow_drizzle','graphile_worker')"""
POLICIES="""SELECT coalesce(jsonb_agg(jsonb_build_object('schema',schemaname,'name',tablename,'policyname',policyname,'permissive',permissive,'roles',roles,'cmd',cmd,'qual',qual,'with_check',with_check) ORDER BY schemaname,tablename,policyname),'[]') FROM pg_policies WHERE schemaname IN ('public','workflow','workflow_drizzle','graphile_worker')"""
WORLD_HISTORY="""SELECT jsonb_build_object('world_count',(SELECT count(*) FROM workflow_drizzle.workflow_migrations),'graphile_count',(SELECT count(*) FROM graphile_worker.migrations),'pgboss_schema',to_regnamespace('pgboss') IS NOT NULL,'pending_migration',to_regclass('workflow._pgboss_pending_jobs') IS NOT NULL)"""
def req(x,reason):
    if not x:raise Refused(reason)
def ident(x):
    req(type(x) is str and NAME.fullmatch(x) is not None,"invalid scoped SQL identifier")
    return '"'+x+'"'
def q(schema,name):return ident(schema)+"."+ident(name)
def fsignature(name,args):
    return q("graphile_worker",name)+"("+",".join(q(*(x.split(".") if "." in x else ("pg_catalog",x))) for x in args)+")"
def function_inventory(rows,owner):
    seen={}
    for r in rows:
        req(r.get("schema")=="graphile_worker" and r.get("kind")=="f" and r.get("owner")==owner and r.get("security_definer") is False,"unexpected World function authority")
        args=tuple(n if s=="pg_catalog" else s+"."+n for s,n in r["args"])
        req(r["name"] not in seen,"unexpected World overload")
        seen[r["name"]]=args
    req(seen==WORLD_FUNC,"pinned World function inventory mismatch")
def grant_sql(scope,privs,name,role):
    token={"table":"TABLE","sequence":"SEQUENCE","schema":"SCHEMA","function":"FUNCTION"}[scope]
    return "GRANT "+", ".join(privs)+" ON "+token+" "+name+" TO "+ident(role)+";"
def app_objects(snapshot,owner,migrated):
    scope=app_scope(snapshot["relations"],snapshot["sequences"],owner,migrated=migrated)
    return scope
def world_objects(snapshot,owner,history_count):
    world_scope(snapshot["relations"],snapshot["policies"],owner)
    actual={(r["schema"],r["name"]):r["kind"] for r in snapshot["relations"] if r["schema"] in WORLD_SCHEMAS}
    expected={(s,n):k for s,v in WORLD_REL.items() for n,k in v.items()}
    req(actual==expected,"pinned World relation inventory mismatch")
    function_inventory(snapshot["functions"],owner)
    h=snapshot["history"]
    req(h=={"world_count":39,"graphile_count":history_count,"pgboss_schema":False,"pending_migration":False},"pinned World migration history mismatch")
def grants_for(scope,role,snapshot,owner,*,migrated=False,history_count=None):
    grants=[]
    def add(kind,schema,name,privs,args=()):
        grants.append({"kind":kind,"schema":schema,"name":name,"args":list(args),"privileges":list(privs)})
    if scope=="app":
        a=app_objects(snapshot,owner,migrated)
        require_desktop(snapshot,owner)
        add("schema","public","public",("USAGE",))
        wanted=CANDIDATE if migrated and role==ROLES["app"][1] else LEGACY
        for n in sorted(wanted):add("table","public",n,("SELECT","INSERT") if n==NEW else DML)
        for x in a["sequences"]:add("sequence","public",x,SEQ)
        # Both dormant web roles may prepare exact column ACLs; only the
        # candidate has a reviewed no-DDL patch. No login compatibility claim.
        for c in sorted(set(DESKTOP_READ)|set(DESKTOP_WRITE)):
            perms=tuple(p for p,cs in (("SELECT",DESKTOP_READ),("UPDATE",DESKTOP_WRITE)) if c in cs)
            add("column","public",DESKTOP,perms,(c,))
    else:
        world_objects(snapshot,owner,history_count)
        for schema,objects in sorted(WORLD_REL.items()):
            add("schema",schema,schema,("USAGE",))
            for n,k in sorted(objects.items()):
                if k=="S":
                    if n!="workflow_migrations_id_seq":add("sequence",schema,n,SEQ)
                elif k=="v" or n in ("migrations","workflow_migrations"):
                    add("table",schema,n,("SELECT",))
                else:add("table",schema,n,DML)
        for n,args in sorted(WORLD_FUNC.items()):add("function","graphile_worker",n,("EXECUTE",),args)
    return grants
def emit_grant(g,role):
    key=g["kind"]
    if key=="column":
        req(g["schema"]=="public" and g["name"]==DESKTOP and len(g["args"])==1,"invalid desktop grant")
        col=g["args"][0]
        req(all(p in ("SELECT","UPDATE") and col in (DESKTOP_READ if p=="SELECT" else DESKTOP_WRITE) for p in g["privileges"]),"invalid desktop column privilege")
        return "GRANT "+", ".join(p+" ("+ident(col)+")" for p in g["privileges"])+" ON TABLE "+q("public",DESKTOP)+" TO "+ident(role)+";"
    name=ident(g["name"]) if key=="schema" else fsignature(g["name"],g["args"]) if key=="function" else q(g["schema"],g["name"])
    return grant_sql(key,g["privileges"],name,role)
def build_plan(snapshots,config):
    fields(config,("app_oid","world_oid","graphile_count","creator_grantor","existing","desktop_patch_sha256","pgss_extension"))
    req(config["desktop_patch_sha256"]=="52df416e304dd62afb68e73f8a8188d74e45841fc3a72ecbf28c7ada17d85c28","reviewed candidate desktop patch identity required")
    fields(config["existing"],("app","world"))
    req(type(config["graphile_count"]) is int and config["graphile_count"]==18,"invalid pinned Graphile count")
    result={"version":2,"desktop_patch_sha256":config["desktop_patch_sha256"],"legacy_desktop_live_compatible":False,"scopes":{},"post_0119_candidate_grant":grant_sql("table",("SELECT","INSERT"),q("public",NEW),ROLES["app"][1]),"post_0119_candidate_acl":{"kind":"table","schema":"public","name":NEW,"args":[],"privileges":["SELECT","INSERT"]},"retained_table_count":len(RETAINED),"legacy_table_count":len(LEGACY),"candidate_table_count":len(CANDIDATE)}
    for scope,(database,owner) in OWNERS.items():
        snapshot=snapshots[scope]
        req(snapshot["identity"]=={"database":database,"owner":owner,"user":owner,"oid":config[scope+"_oid"]},"owner database identity mismatch")
        diagnostics=pgss_exception(snapshot["pgss"],config["pgss_extension"] if scope=="app" else None)
        roles={}
        statements=["BEGIN;"]
        for role in ROLES[scope]:
            grants=grants_for(scope,role,snapshot,owner,history_count=config["graphile_count"])
            enrolled_existing=config["existing"][scope]
            req(type(enrolled_existing) is dict and set(enrolled_existing)<=set(ROLES[scope]),"unexpected dormant enrollment")
            if role in enrolled_existing:
                observed=snapshot.get("role_observations",{}).get(role)
                req(type(enrolled_existing[role]) is int and 0<enrolled_existing[role]<2**32,"invalid enrolled dormant role OID")
                req(role in snapshot["existing_roles"] and observed is not None and observed["oid"]==enrolled_existing[role],"existing role identity not enrolled")
                req(observed["attrs"]==dict(login=False,super=False,createdb=False,createrole=False,inherit=False,replication=False,bypassrls=False) and observed["owned_objects"]==0 and observed["database_grants"]==0 and not observed["schema_create"] and not observed["grant_options"] and not observed["grants"] and not observed["policies"],"existing role not pristine dormant")
                role_shape(observed["edges"],role,owner,config["creator_grantor"][scope])
                allowed={(g["kind"],g["schema"],g["name"],tuple(g["args"])):set(g["privileges"]) for g in grants}
                req(not observed["stats_elevated"],"writer has privileged statistics access")
                req(all(g in diagnostics or set(g["privileges"])<=allowed.get((g["kind"],g["schema"],g["name"],tuple(g["args"])),set()) or g=={"kind":"schema","schema":"public","name":"public","args":[],"privileges":["USAGE"]} for g in observed["effective"]),"existing role has unexpected effective authority")
            else:
                req(role not in snapshot["existing_roles"],"stage requires absent role")
                statements.append("CREATE ROLE "+ident(role)+" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;")
            statements.extend(emit_grant(g,role) for g in grants)
            policies=[]
            if scope=="world":
                for table in sorted(GRAPHILE_RLS):
                    policy="entry_release_"+("legacy" if role.endswith("_legacy") else "candidate")
                    statements.append("CREATE POLICY "+ident(policy)+" ON "+q("graphile_worker",table)+" AS PERMISSIVE FOR ALL TO "+ident(role)+" USING (true) WITH CHECK (true);")
                    policies.append({"schema":"graphile_worker","name":table,"policyname":policy,"permissive":"PERMISSIVE","roles":[role],"cmd":"ALL","qual":"true","with_check":"true"})
            roles[role]={"enrolled_oid":enrolled_existing.get(role),"grants":grants,"policies":policies}
        statements.append("COMMIT;")
        result["scopes"][scope]={"identity":snapshot["identity"],"roles":roles,"sql":statements,"metadata_digest":digest(snapshot),"creator_grantor":config["creator_grantor"][scope],"pgss_extension":config["pgss_extension"] if scope=="app" else None,"diagnostics":diagnostics}
    return result
def verify_stage(plan,observed):
    """Strict observed metadata from fixed verifier SQL. No login readiness claim."""
    result={}
    for scope,(database,owner) in OWNERS.items():
        expected=plan["scopes"][scope]; actual=observed[scope]
        req(actual["identity"]==expected["identity"],"owner verification identity changed")
        result[scope]={}
        for role,contract in expected["roles"].items():
            a=actual["roles"].get(role)
            req(a is not None and type(a["oid"]) is int and 0<a["oid"]<2**32,"missing staged role")
            req("enrolled_oid" in contract and (contract["enrolled_oid"] is None or (type(contract["enrolled_oid"]) is int and 0<contract["enrolled_oid"]<2**32 and a["oid"]==contract["enrolled_oid"])),"staged role identity differs from enrolled OID")
            req(a["attrs"]==dict(login=False,super=False,createdb=False,createrole=False,inherit=False,replication=False,bypassrls=False),"staged role privilege flags changed")
            req(not a["stats_elevated"] and a["owned_objects"]==0 and a["database_grants"]==0 and not a["schema_create"] and not a["grant_options"],"writer gained owner/DDL/grant authority")
            role_shape(a["edges"],role,owner,expected["creator_grantor"])
            def canonical(rows):return sorted(json.dumps({**x,**({"privileges":sorted(x["privileges"])} if "privileges" in x else {})},sort_keys=True,separators=(",",":")) for x in rows)
            req(canonical(a["grants"])==canonical(contract["grants"]),"writer direct grant scope differs")
            req(canonical(a["policies"])==canonical(contract["policies"]),"writer policies differ")
            req(not a["unexpected_effective_privileges"],"writer has additional effective privileges")
            result[scope][role]={"oid":a["oid"],"creator_edges":a["edges"],"grants":len(contract["grants"]),"policies":len(contract["policies"])}
    return {"stage_only":True,"activation_authorized":False,"plan_digest":digest(plan),"roles":result}
def query(scope,sql):
    req(scope in OWNERS,"invalid database scope")
    protected(SERVICES,metadata_only=True)
    env={"PATH":"/usr/bin:/bin","LANG":"C","PGSERVICEFILE":str(SERVICES),"PGCONNECT_TIMEOUT":"10","PGOPTIONS":"-c statement_timeout=15000 -c lock_timeout=3000 -c search_path=pg_catalog"}
    try:
        r=subprocess.run(["/usr/bin/psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1","-d","service=onboard_"+scope],input=("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;"+sql+";COMMIT;").encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=env,timeout=25,check=True)
    except (OSError,subprocess.SubprocessError):raise Refused("role metadata read failed") from None
    req(len(r.stdout)<=2*1024*1024,"role metadata too large")
    return parse(r.stdout)
def snapshot(scope):
    names=",".join("'"+n+"'" for n in ROLES[scope])
    result={"identity":query(scope,IDENTITY),"relations":query(scope,RELATIONS),"sequences":query(scope,SEQUENCES),"policies":query(scope,POLICIES),"existing_roles":query(scope,"SELECT coalesce(jsonb_agg(rolname ORDER BY rolname),'[]') FROM pg_roles WHERE rolname IN ("+names+")")}
    if scope=="world":
        result["functions"]=query(scope,FUNCTIONS);result["history"]=query(scope,WORLD_HISTORY)
    result["pgss"]=query(scope,PGSS_META)
    if scope=="app":result["desktop"]=query(scope,DESKTOP_META)
    result["role_observations"]={role:query(scope,role_observation_sql(role)) for role in result["existing_roles"]}
    return result
def role_observation_sql(role):
    req(role in (*ROLES["app"],*ROLES["world"]),"unregistered writer")
    # Role names are fixed source constants, never caller SQL.
    return """WITH r AS (SELECT * FROM pg_roles WHERE rolname='"""+role+"""'),
objs AS (
 SELECT 'schema'::text kind,n.nspname schema,n.nspname name,'[]'::jsonb args,n.oid oid,n.nspacl acl,'n'::"char" acltype,n.nspowner owner
 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema'
 UNION ALL
 SELECT CASE WHEN c.relkind='S' THEN 'sequence' ELSE 'table' END,n.nspname,c.relname,'[]'::jsonb,c.oid,c.relacl,
 CASE WHEN c.relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,c.relowner
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','S','f')
 UNION ALL
 SELECT 'function',n.nspname,p.proname,
 coalesce((SELECT jsonb_agg(CASE WHEN tn.nspname='pg_catalog' THEN t.typname::text ELSE tn.nspname||'.'||t.typname END ORDER BY a.ordinality)
 FROM unnest(p.proargtypes) WITH ORDINALITY a(oid,ordinality) JOIN pg_type t ON t.oid=a.oid JOIN pg_namespace tn ON tn.oid=t.typnamespace),'[]'::jsonb),
 p.oid,p.proacl,'f'::"char",p.proowner
 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema'
), cols AS (
 SELECT 'column'::text kind,n.nspname schema,c.relname name,jsonb_build_array(a.attname) args,
 c.oid oid,a.attnum number,a.attacl acl
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
 WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped
), direct AS (
 SELECT o.kind,o.schema,o.name,o.args,jsonb_agg(a.privilege_type ORDER BY a.privilege_type) privileges,bool_or(a.is_grantable) grantable
 FROM objs o CROSS JOIN r CROSS JOIN LATERAL aclexplode(coalesce(o.acl,acldefault(o.acltype,o.owner))) a
 WHERE a.grantee=r.oid GROUP BY o.kind,o.schema,o.name,o.args
 UNION ALL
 SELECT o.kind,o.schema,o.name,o.args,jsonb_agg(a.privilege_type ORDER BY a.privilege_type),bool_or(a.is_grantable)
 FROM cols o CROSS JOIN r CROSS JOIN LATERAL aclexplode(o.acl) a
 WHERE a.grantee=r.oid GROUP BY o.kind,o.schema,o.name,o.args
), effective AS (
 SELECT o.kind,o.schema,o.name,o.args,jsonb_agg(v.privilege ORDER BY v.privilege) privileges
 FROM objs o CROSS JOIN r CROSS JOIN LATERAL unnest(
 CASE o.kind WHEN 'schema' THEN ARRAY['USAGE','CREATE'] WHEN 'sequence' THEN ARRAY['SELECT','UPDATE','USAGE']
 WHEN 'function' THEN ARRAY['EXECUTE'] ELSE ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'] END
 ) v(privilege) WHERE CASE o.kind WHEN 'schema' THEN has_schema_privilege(r.oid,o.oid,v.privilege)
 WHEN 'sequence' THEN has_sequence_privilege(r.oid,o.oid,v.privilege)
 WHEN 'function' THEN has_function_privilege(r.oid,o.oid,v.privilege)
 ELSE has_table_privilege(r.oid,o.oid,v.privilege) END
 GROUP BY o.kind,o.schema,o.name,o.args
 UNION ALL
 SELECT o.kind,o.schema,o.name,o.args,jsonb_agg(v.privilege ORDER BY v.privilege)
 FROM cols o CROSS JOIN r CROSS JOIN LATERAL unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) v(privilege)
 WHERE has_column_privilege(r.oid,o.oid,o.number,v.privilege) AND NOT has_table_privilege(r.oid,o.oid,v.privilege)
 GROUP BY o.kind,o.schema,o.name,o.args
)
SELECT jsonb_build_object('oid',r.oid::bigint,
 'attrs',jsonb_build_object('login',r.rolcanlogin,'super',r.rolsuper,'createdb',r.rolcreatedb,'createrole',r.rolcreaterole,'inherit',r.rolinherit,'replication',r.rolreplication,'bypassrls',r.rolbypassrls),
 'database_grants',(SELECT count(*) FROM pg_database d CROSS JOIN LATERAL aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a WHERE a.grantee=r.oid),
 'owned_objects',(SELECT count(*) FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=r.oid AND deptype='o'),
 'schema_create',EXISTS(SELECT 1 FROM objs o WHERE o.kind='schema' AND has_schema_privilege(r.oid,o.oid,'CREATE')),
 'grant_options',coalesce((SELECT bool_or(grantable) FROM direct),false),
 'stats_elevated',pg_has_role(r.oid,'pg_read_all_stats','MEMBER') OR pg_has_role(r.oid,'pg_monitor','MEMBER') OR pg_has_role(r.oid,'pg_read_all_stats','USAGE') OR pg_has_role(r.oid,'pg_monitor','USAGE'),
 'edges',coalesce((SELECT jsonb_agg(jsonb_build_object('granted',pg_get_userbyid(roleid),'member',pg_get_userbyid(member),'grantor',pg_get_userbyid(grantor),'admin_option',admin_option,'inherit_option',inherit_option,'set_option',set_option)) FROM pg_auth_members WHERE roleid=r.oid OR member=r.oid),'[]'),
 'grants',coalesce((SELECT jsonb_agg(to_jsonb(d)-'grantable') FROM direct d),'[]'),
 'effective',coalesce((SELECT jsonb_agg(to_jsonb(e)) FROM effective e),'[]'),
 'policies',coalesce((SELECT jsonb_agg(jsonb_build_object('schema',schemaname,'name',tablename,'policyname',policyname,'permissive',permissive,'roles',roles,'cmd',cmd,'qual',qual,'with_check',with_check)) FROM pg_policies WHERE r.rolname=ANY(roles)),'[]'))
FROM r"""
def observed_roles(scope,plan,*,migrated=False):
    expected=plan["scopes"][scope]["roles"]
    diagnostics=pgss_exception(query(scope,PGSS_META),plan["scopes"][scope]["pgss_extension"])
    req(diagnostics==plan["scopes"][scope]["diagnostics"],"diagnostics baseline changed")
    result={}
    for role in expected:
        a=query(scope,role_observation_sql(role))
        req(type(a) is dict,"role observation missing")
        allowed={(g["kind"],g["schema"],g["name"],tuple(g["args"])):set(g["privileges"]) for g in expected[role]["grants"]}
        extras=[]
        for row in a.pop("effective"):
            key=(row["kind"],row["schema"],row["name"],tuple(row["args"]))
            if row not in diagnostics and not set(row["privileges"])<=allowed.get(key,set()) and row!={"kind":"schema","schema":"public","name":"public","args":[],"privileges":["USAGE"]}:extras.append(row)
        a["unexpected_effective_privileges"]=extras
        result[role]=a
    # Re-read the exact selected relation ownership/RLS and all relevant
    # policies, including PUBLIC policies that a role-specific query omits.
    rel=query(scope,RELATIONS)
    if scope=="app":
        app_scope(rel,query(scope,SEQUENCES),OWNERS[scope][1],migrated=migrated)
        require_desktop({"relations":rel,"desktop":query(scope,DESKTOP_META)},OWNERS[scope][1])
        req(not any(x["schema"]=="public" and x["name"] in LEGACY|{DESKTOP} for x in query(scope,POLICIES)),"unexpected app policy")
    else:
        policies=query(scope,POLICIES)
        wanted=[x for role in expected.values() for x in role["policies"]]
        actual=[x for x in policies if x["schema"] in WORLD_SCHEMAS]
        canon=lambda rows:sorted(json.dumps(x,sort_keys=True,separators=(",",":")) for x in rows)
        req(canon(actual)==canon(wanted),"World RLS policy set changed")
        world_scope(rel,[],OWNERS[scope][1])
        actual_rel={(x["schema"],x["name"]):x["kind"] for x in rel if x["schema"] in WORLD_SCHEMAS}
        req(actual_rel=={(s,n):k for s,objects in WORLD_REL.items() for n,k in objects.items()},"World relation set changed")
        function_inventory(query(scope,FUNCTIONS),OWNERS[scope][1])
        req(query(scope,WORLD_HISTORY)=={"world_count":39,"graphile_count":18,"pgboss_schema":False,"pending_migration":False},"World migration history changed")
    return {"identity":query(scope,IDENTITY),"roles":result}
def main():
    if os.geteuid()!=0:raise Refused("owner role planning requires root")
    if sys.argv[1:] in (["verify"],["verify-post-0119"]):
        plan=parse(protected(PLAN,2*1024*1024))
        approved=protected(ROOT/"role-onboarding-approved.sha256",128).decode().strip()
        req(approved==digest(plan),"owner plan digest not approved")
        migrated=sys.argv[1:]==["verify-post-0119"]
        original_digest=digest(plan)
        if migrated:
            acl=plan["post_0119_candidate_acl"]
            req(acl=={"kind":"table","schema":"public","name":NEW,"args":[],"privileges":["SELECT","INSERT"]},"candidate immutable grant scope mismatch")
            plan["scopes"]["app"]["roles"][ROLES["app"][1]]["grants"].append(acl)
        result=verify_stage(plan,{s:observed_roles(s,plan,migrated=migrated) for s in OWNERS})
        result["approved_plan_digest"]=original_digest
        result["post_0119"]=migrated
        out=ROOT/("role-onboarding-post-0119-evidence.json" if migrated else "role-onboarding-stage-evidence.json")
        fd=os.open(out,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
        with os.fdopen(fd,"wb") as f:
            f.write(json.dumps(result,indent=2,sort_keys=True).encode());f.flush();os.fsync(f.fileno())
        print("OWNER ROLE STAGE EVIDENCE",digest(result),"NO LOGIN OR CONNECT AUTHORIZED")
        return
    if sys.argv[1:]!=["plan"]:raise Refused("only read-only plan and verify commands are enabled")
    cfg=parse(protected(CONFIG))
    plan=build_plan({s:snapshot(s) for s in OWNERS},cfg)
    raw=json.dumps(plan,indent=2,sort_keys=True).encode()
    fd=os.open(PLAN,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,"wb") as f:f.write(raw);f.flush();os.fsync(f.fileno())
    print("OWNER ROLE STAGE PLAN",digest(plan),"NO DDL EXECUTED")
if __name__=="__main__":
    try:main()
    except (Refused,ValueError,KeyError,TypeError,OSError):
        raise SystemExit("role onboarding refused; no role effects attempted") from None
