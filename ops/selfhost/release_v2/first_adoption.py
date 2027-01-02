"""First owner-bound release adoption under the canonical supervisor lock.

The ordinary controller assumes an established isolated legacy writer role.
First adoption instead authenticates the original owner-bound running
releases, records real prior state, closes admission, stops all writers, and
observes actual durable disposition. A separate owner administrative
credential/role enrollment can then happen while that maintenance fence
remains held durably. Never start an old DML-only runtime to imitate the
ordinary preflight.

This module neither changes database roles nor copies credentials. Original
owner credential snapshots and the independently prepared recovery config
must come from the owner's protected enrollment. All live effects here are
fixed registered stop/start and generation flags under the actual lock.
"""
from __future__ import annotations

from dataclasses import asdict
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
from urllib.parse import urlsplit, unquote, parse_qsl

from release_supervisor import Refused, _unique
from host_adapter import protected_path
from database_evidence import ROOT, protected, parse
from database_writer_fence import match_runtime_url
from adoption_consumers import signed_receipt, same_consumers

ADOPTION_ROOT = ROOT / "first-adoption"
STEPS = ("close_admission", "drain", "stop_predecessor", "stop_retained", "verify_stopped")
MAX_STATE = 65536
HEX = re.compile(r"[0-9a-f]{64}\Z")
AUTH_FAILURE = re.compile(rb"(?:FATAL|ERROR):\s+password authentication failed for user\b", re.I)


def fail(message="first adoption authority not verified"):
    raise Refused(message)


def digest(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(",",":"),
                                     ensure_ascii=True).encode()).hexdigest()


def exact(value, keys):
    if type(value) is not dict or set(value) != set(keys):
        fail()


def sha(value):
    if type(value) is not str or not HEX.fullmatch(value) or value == "0"*64:
        fail()
    return value


def raw_hash(raw):
    return hashlib.sha256(raw).hexdigest()


def read_private(path, expected):
    raw=protected(path,1024*1024)
    if raw_hash(raw)!=expected:
        fail("protected adoption credential snapshot changed")
    return raw


def urls_from(app, world):
    """Read only known owner runtime URL aliases, never print values."""
    record=parse(app)
    if type(record) is not dict or any(type(record.get(k)) is not str for k in
            ("DATABASE_URL","DATABASE_URL_UNPOOLED","POSTGRES_URL")):
        fail()
    try:
        values=[]
        for line in world.decode("utf-8").splitlines():
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            key,sep,value=line.partition("=")
            if key != "WORKFLOW_POSTGRES_URL":
                continue
            if not sep:
                fail()
            if len(value)>=2 and value[0]==value[-1] and value[0] in ("'",'"'):
                value=value[1:-1]
            if any(c in value for c in ("\\","\n","\r","'",'"')):
                fail()
            values.append(value)
        if len(values)!=1:
            fail()
    except UnicodeError:
        fail()
    return {"app":[record[k] for k in ("DATABASE_URL","DATABASE_URL_UNPOOLED","POSTGRES_URL")],
            "world":values}

# No raw non-database app setting changes are authorized in first adoption.
# The candidate wrapper supplies separately enrolled release/ingress overrides.
# A future intentional raw setting change requires an explicit reviewed policy.
CANDIDATE_APP_CHANGE_ALLOWLIST = frozenset()


def preserve_runtime(original_app,original_world,other_app,other_world,*,allowed_app_changes=frozenset()):
    """All non-DB runtime settings (including encryption keys) stay exact."""
    app_keys={"DATABASE_URL","DATABASE_URL_UNPOOLED","POSTGRES_URL"}
    a,b=parse(original_app),parse(other_app)
    if type(a) is not dict or type(b) is not dict:
        fail()
    if (type(allowed_app_changes) is not frozenset
            or not allowed_app_changes <= CANDIDATE_APP_CHANGE_ALLOWLIST):
        fail("unapproved non-database app configuration policy")
    excluded=app_keys | allowed_app_changes
    if ({k:v for k,v in a.items() if k not in excluded}
            != {k:v for k,v in b.items() if k not in excluded}):
        fail("adoption changed non-database app configuration")
    try:
        def rest(raw):
            return [line for line in raw.decode("utf-8").splitlines()
                    if not line.startswith("WORKFLOW_POSTGRES_URL=")]
        if rest(original_world)!=rest(other_world):
            fail("adoption changed non-database Workflow configuration")
    except UnicodeError:
        fail()
    # Require the exact same DB endpoints for each alias, not merely any
    # host in the enrolled list. Only the role/password may change.
    orig=urls_from(original_app,original_world); target=urls_from(other_app,other_world)
    for scope in orig:
        for left,right in zip(orig[scope],target[scope],strict=True):
            x,y=urlsplit(left),urlsplit(right)
            if ((x.scheme,x.hostname,x.port or 5432,x.path,x.query)
                    != (y.scheme,y.hostname,y.port or 5432,y.path,y.query)):
                fail("adoption changed database endpoint")

def distinct_passwords(original,recovery):
    for scope in ("app","world"):
        for left,right in zip(original[scope],recovery[scope],strict=True):
            a,b=unquote(urlsplit(left).password or ""),unquote(urlsplit(right).password or "")
            if not a or not b or hmac.compare_digest(a.encode(),b.encode()):
                fail("owner recovery password must differ from original")


def bind_dormant_passwords(urls,fence,which,password_reader):
    if which not in ("legacy","candidate"):
        fail()
    for scope in ("app","world"):
        rec=fence[scope]
        password=password_reader(rec[which]["name"])
        if type(password) is not bytes or not re.fullmatch(rb"[A-Za-z0-9_-]{64}\n",password):
            fail("completed dormant credential has invalid protected format")
        for value in urls[scope]:
            match_runtime_url(value,rec,which)
            supplied=unquote(urlsplit(value).password or "").encode()
            if not hmac.compare_digest(supplied,password[:-1]):
                fail("candidate or legacy DSN credential differs from dormant assignment")

def prior_listener_values(app,world):
    record=parse(app)
    urls=urls_from(app,world)
    values={k:record[k] for k in ("DATABASE_URL","DATABASE_URL_UNPOOLED","POSTGRES_URL")}
    values["WORKFLOW_POSTGRES_URL"]=urls["world"][0]
    wanted={"WORKFLOW_POSTGRES_ENCRYPTION_KEYS","WORKFLOW_POSTGRES_JOB_PREFIX"}
    try:
        for line in world.decode("utf-8").splitlines():
            key,sep,value=line.partition("=")
            if key not in wanted:
                continue
            if not sep or key in values:
                fail()
            if len(value)>=2 and value[0]==value[-1] and value[0] in ("'",'"'):
                value=value[1:-1]
            if not value or "\x00" in value:
                fail()
            values[key]=value
    except UnicodeError:
        fail()
    if not wanted<=set(values):
        fail("original queue/encryption configuration unverified")
    return values


def verify_env_values(raw,expected):
    """Check only required values, don't decode or retain unrelated secrets."""
    wanted={k.encode():v.encode() for k,v in expected.items()}
    found={}
    for item in raw.split(b"\x00"):
        if not item:
            continue
        key,sep,value=item.partition(b"=")
        if key not in wanted:
            continue
        if not sep or key in found:
            fail("live original runtime binding ambiguous")
        found[key]=value
    if found!=wanted:
        fail("live original runtime differs from protected owner config")


def verify_live_original(release,observed,expected):
    # Exact listener children, not the wrapper's initial environment. Root
    # reads bounded process metadata in memory only; no environment value,
    # DSN, key, or path leaves the operator as evidence.
    from systemd_observation import process_identity
    expected={**expected,"WORKFLOW_POSTGRES_DEPLOYMENT_ID":"entry-"+release.sha,
              "PORT":str(release.port),"WORKFLOW_LOCAL_BASE_URL":"http://127.0.0.1:"+str(release.port)}
    pids=observed.get("listener_pids")
    if type(pids) is not list or not pids or len(pids)>32:
        fail("live owner listener inventory unverified")
    for pid in pids:
        if type(pid) is not int or pid<2:
            fail()
        first=process_identity(pid,release)
        if first is None:
            fail()
        try:
            fd=os.open(Path("/proc")/str(pid)/"environ",os.O_RDONLY|os.O_NOFOLLOW)
            with os.fdopen(fd,"rb") as stream:
                raw=stream.read(2*1024*1024+1)
        except OSError:
            fail("live original runtime identity unavailable")
        if len(raw)>2*1024*1024 or process_identity(pid,release)!=first:
            fail("live original runtime changed")
        verify_env_values(raw,expected)
    return {"release":release.sha,"listener_count":len(pids),"owner_runtime_matches":True}


def connection_env(url,rec,expected_role=None):
    # Use the same exact owner endpoint/user policy as the actual role fence.
    # Password is conveyed only through libpq's private subprocess env; never
    # a shell argument, printed value, or file created by this module.
    role=expected_role or rec["owner"]
    match_runtime_url(url,{**rec,"owner":role},"owner")
    try:
        u=urlsplit(url)
        password=unquote(u.password or "")
        if not password or "\x00" in password:
            fail()
        query=parse_qsl(u.query,keep_blank_values=True,strict_parsing=True)
        allowed={"sslmode":"PGSSLMODE","channel_binding":"PGCHANNELBINDING"}
        if len(dict(query))!=len(query) or any(k not in allowed for k,v in query):
            fail()
        env={"PATH":"/usr/bin:/bin","LANG":"C","LC_ALL":"C",
             "PGHOST":u.hostname,"PGPORT":str(u.port or 5432),
             "PGDATABASE":rec["database"],"PGUSER":role["name"],
             "PGPASSWORD":password,"PGCONNECT_TIMEOUT":"5",
             "PGOPTIONS":"-c statement_timeout=5000 -c search_path=pg_catalog"}
        env.update({allowed[k]:v for k,v in query})
        return env
    except (ValueError,UnicodeError):
        fail()


def credential_observation(url,rec,*,invalid=False,expected_role=None):
    """Prove real old password fails after rotation, not mere timeout/ACL.

    A connection denial other than explicit password authentication failure
    is not evidence of credential invalidation. Successful observations bind
    exact database/owner OIDs. The new recovery credential must independently
    connect to all old endpoints; no secret or error text leaves this method.
    """
    role=expected_role or rec["owner"]
    env=connection_env(url,rec,role)
    sql="""BEGIN READ ONLY; SELECT jsonb_build_object('db',current_database(),
      'db_oid',d.oid::bigint,'owner_oid',d.datdba::bigint,'user',current_user,
      'user_oid',(SELECT oid::bigint FROM pg_roles WHERE rolname=current_user))
      FROM pg_database d WHERE d.datname=current_database(); COMMIT;"""
    try:
        result=subprocess.run(["/usr/bin/psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1"],
            input=sql.encode(),env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
            timeout=10,check=False)
    except (OSError,subprocess.SubprocessError):
        fail("owner credential observation unavailable")
    if len(result.stdout)>16384 or len(result.stderr)>16384:
        fail()
    if invalid:
        if result.returncode==0 or not AUTH_FAILURE.search(result.stderr):
            fail("original owner credential invalidation unproven")
        return "password-authentication-refused"
    if result.returncode!=0:
        fail("owner recovery credential unavailable")
    row=parse(result.stdout)
    if row!={"db":rec["database"],"db_oid":rec["oid"],
             "owner_oid":rec["owner"]["oid"],"user":role["name"],
             "user_oid":role["oid"]}:
        fail("owner credential database identity mismatch")
    return "authenticated-owner"


class AdoptionState:
    """Separate persisted bootstrap journal; the main journal is not forged."""
    def __init__(self,journal,plan):
        self.journal,self.plan=journal,plan
        self.path=journal.root/("first-adoption-"+plan.intent.attempt+".json")

    def validate(self,value):
        exact(value,("version","intent","generation","prior","prior_evidence","confirmed","pending","recovery"))
        if (type(value["version"]) is not int or value["version"]!=1
                or value["intent"]!=asdict(self.plan.intent)
                or value["generation"]!=self.plan.generation
                or type(value["confirmed"]) is not list or len(value["confirmed"])>len(STEPS)
                or value["recovery"] not in (None,"pending","complete")):
            fail("invalid first-adoption journal")
        sha(value["prior"])
        if type(value["prior_evidence"]) is not dict or digest(value["prior_evidence"])!=value["prior"]:
            fail("adoption prior evidence digest mismatch")
        for index,item in enumerate(value["confirmed"]):
            exact(item,("step","evidence"))
            if item["step"]!=STEPS[index]:
                fail()
            sha(item["evidence"])
        if value["pending"] is not None and (len(value["confirmed"])>=len(STEPS)
                or value["pending"]!=STEPS[len(value["confirmed"])]):
            fail()
        return value

    def read(self):
        if not self.journal.held:
            fail("canonical release lock absent")
        try:
            fd=os.open(self.path,os.O_RDONLY|os.O_NOFOLLOW)
        except FileNotFoundError:
            return None
        with os.fdopen(fd,"rb") as f:
            st=os.fstat(f.fileno())
            if (not stat.S_ISREG(st.st_mode) or st.st_uid!=os.geteuid()
                    or st.st_mode&0o077 or st.st_nlink!=1):
                fail()
            raw=f.read(MAX_STATE+1)
        if len(raw)>MAX_STATE:
            fail()
        try:
            return self.validate(json.loads(raw,object_pairs_hook=_unique))
        except (ValueError,TypeError,KeyError):
            fail("invalid first-adoption journal")

    def write(self,value):
        if not self.journal.held:
            fail()
        self.validate(value)
        raw=json.dumps(value,sort_keys=True,separators=(",",":")).encode()
        fd,name=tempfile.mkstemp(prefix=".adoption-",dir=self.journal.root)
        try:
            with os.fdopen(fd,"wb") as f:
                f.write(raw);f.flush();os.fsync(f.fileno())
            os.replace(name,self.path)
            dfd=os.open(self.journal.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
            try:os.fsync(dfd)
            finally:os.close(dfd)
        finally:
            if os.path.exists(name):os.unlink(name)


class FirstAdoption:
    def __init__(self,adapter,plan):
        self.a,self.p=adapter,plan
        self.state=AdoptionState(adapter.journal,plan)
        if not plan.adoption_sha256:
            fail("first-adoption scope not enrolled")
        self.root=ADOPTION_ROOT/plan.intent.attempt
        raw=protected(self.root/"enrollment.json",65536)
        if raw_hash(raw)!=plan.adoption_sha256:
            fail("owner adoption enrollment digest mismatch")
        self.config=parse(raw)
        exact(self.config,("contract_version","intent","original_app_sha256","original_world_sha256",
                           "recovery_app_sha256","recovery_world_sha256",
                           "legacy_app_sha256","legacy_world_sha256","consumer_verifier_sha256"))
        if (type(self.config["contract_version"]) is not int
                or self.config["contract_version"]!=1 or self.config["intent"]!=asdict(plan.intent)):
            fail()
        for key in ("original_app_sha256","original_world_sha256","recovery_app_sha256","recovery_world_sha256",
                    "legacy_app_sha256","legacy_world_sha256","consumer_verifier_sha256"):
            sha(self.config[key])
        if (self.config["original_app_sha256"]==self.config["recovery_app_sha256"]
                or self.config["original_world_sha256"]==self.config["recovery_world_sha256"]):
            fail("distinct post-rotation recovery credential not enrolled")
        if adapter.fence.config["intent"]!=asdict(plan.intent) or adapter.fence.config["generation"]!=plan.generation:
            fail("future role fence not bound to adoption")

    def runtime(self,which):
        if which not in ("original","recovery","legacy"):
            fail()
        return (read_private(self.root/(which+"-app-runtime.json"),
                             self.config[which+"_app_sha256"]),
                read_private(self.root/(which+"-workflow.env"),
                             self.config[which+"_world_sha256"]))

    def credentials(self,which):
        return urls_from(*self.runtime(which))

    def actual_original(self):
        # Existing wrappers read these exact shared protected files. Hash only.
        from owner_host_controller import file_bytes
        if (raw_hash(file_bytes(Path("/etc/entry-app/app-runtime.json"),1024*1024))
                !=self.config["original_app_sha256"]
                or raw_hash(file_bytes(Path("/etc/entry-app/workflow.env"),1024*1024))
                !=self.config["original_world_sha256"]):
            fail("owner-bound runtime already changed; no automatic recovery")

    def dormant_stage(self):
        # Independently repeat the real owner catalog verification, not just
        # a local report claiming that dormant roles were created.
        from dormant_credentials import verify_enrolled_stage, DIR
        stage=verify_enrolled_stage()
        for scope in ("app","world"):
            for which in ("legacy","candidate"):
                expected=self.a.fence.config[scope][which]
                role=stage["roles"][scope].get(expected["name"])
                if type(role) is not dict or role.get("oid")!=expected["oid"]:
                    fail("dormant scope role identity differs")
                marker=parse(protected(DIR/(expected["name"]+".completed.json"),65536))
                if marker!={"scope":scope,"role":expected["name"],"oid":expected["oid"],
                            "plan_digest":stage["plan_digest"]}:
                    fail("dormant credential assignment not verified")
                protected(DIR/(expected["name"]+".password"),metadata_only=True)
        return {"plan_digest":stage["plan_digest"],"roles":stage["roles"]}

    def authenticate(self,which,*,invalid=False):
        urls=self.credentials(which)
        result={}
        for scope in ("app","world"):
            rec=self.a.fence.config[scope]
            # Repeated aliases can share the identical DSN; never echo URL.
            result[scope]=[credential_observation(url,rec,invalid=invalid)
                           for url in dict.fromkeys(urls[scope])]
        return result

    def owner_envs(self,which):
        urls=self.credentials(which)
        return {"app":connection_env(urls["app"][1],self.a.fence.config["app"]),
                "world":connection_env(urls["world"][0],self.a.fence.config["world"])}

    def consumer_scope(self,phase):
        which="original" if phase=="before" else "recovery"
        return signed_receipt(self.root,self.config["consumer_verifier_sha256"],self.p.intent,
                              self.p.generation,phase,self.a.fence.config,self.owner_envs(which))

    def catalog_scope(self):
        # Exact original access scope is required for automatic early
        # rollback. A changed PUBLIC/CONNECT/role-membership state is not
        # inferred safe just because the old owner can still authenticate.
        sql="""BEGIN READ ONLY; SELECT jsonb_build_object('db',current_database(),
        'db_oid',d.oid::bigint,'owner_oid',d.datdba::bigint,'user',current_user,
        'user_oid',(SELECT oid::bigint FROM pg_roles WHERE rolname=current_user),
        'digest',encode(sha256(convert_to(jsonb_build_object(
          'acl',coalesce((SELECT jsonb_agg(jsonb_build_array(a.grantor,a.grantee,a.privilege_type,a.is_grantable)
             ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
             FROM aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a),'[]'::jsonb),
          'roles',(SELECT jsonb_agg(jsonb_build_array(r.oid,r.rolcanlogin,r.rolsuper,r.rolcreaterole,
             r.rolcreatedb,r.rolinherit,r.rolreplication,r.rolbypassrls) ORDER BY r.oid) FROM pg_roles r),
          'memberships',coalesce((SELECT jsonb_agg(jsonb_build_array(m.roleid,m.member,m.grantor,
             m.admin_option,m.inherit_option,m.set_option) ORDER BY m.roleid,m.member,m.grantor)
             FROM pg_auth_members m),'[]'::jsonb))::text,'UTF8')),'hex'))
        FROM pg_database d WHERE d.datname=current_database(); COMMIT;"""
        result={}
        for scope,env in self.owner_envs("original").items():
            rec=self.a.fence.config[scope]
            try:
                proc=subprocess.run(["/usr/bin/psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1"],
                    input=sql.encode(),env=env,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                    timeout=10,check=True)
            except (OSError,subprocess.SubprocessError):
                fail("original database access scope unavailable")
            if len(proc.stdout)>16384:fail()
            row=parse(proc.stdout)
            exact(row,("db","db_oid","owner_oid","user","user_oid","digest"))
            if ({k:v for k,v in row.items() if k!="digest"}!=
                {"db":rec["database"],"db_oid":rec["oid"],"owner_oid":rec["owner"]["oid"],
                 "user":rec["owner"]["name"],"user_oid":rec["owner"]["oid"]}):
                fail()
            result[scope]=sha(row["digest"])
        return result

    def require_original_catalog(self,state):
        if self.catalog_scope()!=state["prior_evidence"].get("access_scope"):
            fail("original database access scope changed")

    def verify_activated_scope(self,state):
        """Exact reviewed dormant grants remain unchanged except LOGIN/CONNECT."""
        from scoped_role_onboarding import PLAN,observed_roles
        from role_onboarding_plan import role_shape
        approved=parse(protected(PLAN,2*1024*1024))
        prior=state["prior_evidence"]["dormant_stage"]
        if digest(approved)!=prior["plan_digest"]:
            fail("approved dormant permission plan changed")
        def canonical(rows):
            return sorted(json.dumps({**x,**({"privileges":sorted(x["privileges"])}
                if "privileges" in x else {})},sort_keys=True,separators=(",",":")) for x in rows)
        for scope in ("app","world"):
            rec=self.a.fence.config[scope]
            expected=approved["scopes"][scope]
            observed=observed_roles(scope,approved)
            if observed["identity"]!=expected["identity"]:
                fail("activated role owner identity changed")
            for phase in ("legacy","candidate"):
                wanted=rec[phase];name=wanted["name"]
                actual=observed["roles"].get(name)
                contract=expected["roles"].get(name)
                if (not actual or not contract or actual["oid"]!=wanted["oid"]
                        or actual["oid"]!=prior["roles"][scope][name]["oid"]
                        or actual["attrs"]!={"login":True,"super":False,"createdb":False,
                           "createrole":False,"inherit":False,"replication":False,"bypassrls":False}
                        or actual["stats_elevated"] or actual["owned_objects"]!=0
                        or actual["database_grants"]!=(1 if phase=="legacy" else 0)
                        or actual["schema_create"] or actual["grant_options"]
                        or actual["unexpected_effective_privileges"]
                        or canonical(actual["grants"])!=canonical(contract["grants"])
                        or canonical(actual["policies"])!=canonical(contract["policies"])):
                    fail("activated role permission scope differs from approved dormant scope")
                try:
                    role_shape(actual["edges"],name,rec["owner"]["name"],expected["creator_grantor"])
                except ValueError as exc:
                    raise Refused("activated role membership differs from dormant scope") from exc

    def writer_password_binding(self,*,installed=False):
        from dormant_credentials import DIR
        from owner_host_controller import file_bytes
        cfg=self.a.fence.config
        if (self.config["legacy_app_sha256"]!=cfg["runtime"]["legacy_app_sha256"]
                or self.config["legacy_world_sha256"]!=cfg["runtime"]["legacy_world_sha256"]):
            fail("intended legacy runtime differs from writer fence enrollment")
        legacy=(file_bytes(Path("/etc/entry-app/app-runtime.json"),1024*1024),
                file_bytes(Path("/etc/entry-app/workflow.env"),1024*1024)) if installed else self.runtime("legacy")
        target=ROOT/"runtime"/self.p.intent.target
        candidate=(file_bytes(target/"app-runtime.json",1024*1024),
                   file_bytes(target/"workflow.env",1024*1024))
        for which,files in (("legacy",legacy),("candidate",candidate)):
            for part,raw in zip(("app","world"),files,strict=True):
                if raw_hash(raw)!=cfg["runtime"][which+"_"+part+"_sha256"]:
                    fail("writer runtime file digest mismatch")
            bind_dormant_passwords(urls_from(*files),cfg,which,
                lambda name:protected(DIR/(name+".password"),256))
        original=self.runtime("original")
        preserve_runtime(*original,*legacy)
        preserve_runtime(*original,*candidate,allowed_app_changes=CANDIDATE_APP_CHANGE_ALLOWLIST)

    def require_no_main(self):
        if self.a.journal.read() is not None:
            fail("first adoption only before any supervisor enrollment")

    def initial(self):
        self.require_no_main()
        self.actual_original()
        dormant=self.dormant_stage()
        auth=self.authenticate("original")
        preserve_runtime(*self.runtime("original"),*self.runtime("recovery"))
        distinct_passwords(self.credentials("original"),self.credentials("recovery"))
        self.writer_password_binding()
        consumers=self.consumer_scope("before")
        access_scope=self.catalog_scope()
        # Verify the planned recovery config binds owner identities and
        # endpoint scope before any outage; its passwords are intentionally
        # not assigned/authenticated yet. After rotation they must connect.
        for scope,urls in self.credentials("recovery").items():
            for url in urls:connection_env(url,self.a.fence.config[scope])
        # Existing actual preflight minus the distinct-role precondition.
        evidence=self.a.preflight_running(self.p,adopting=True)
        expected=prior_listener_values(*self.runtime("original"))
        live=[verify_live_original(self.p.old,evidence["previous"],expected)]
        for release,_,_,_ in self.p.retained:
            live.append(verify_live_original(release,evidence["retained"][release.unit],expected))
        return {"running":evidence,"original_roles":auth,"live_runtime":live,
                "dormant_stage":dormant,"consumers":consumers,"access_scope":access_scope}

    def stopped(self):
        from owner_host_controller import external_state,publisher_state,require_flag,legacy_state
        p=self.p
        require_flag(p.publishers_flag,p)
        return {"external":external_state(p,True),"publishers":publisher_state(p,True),
                "writers":legacy_state(p),"database":self.a.db.writer_exclusion(p.intent,p.generation),
                "disposition":self.a.db.disposition(p.intent,p.generation),
                "schema":self.a.db.verify_schema(p.intent,p.generation,migrated=False)}

    def apply(self,step):
        from owner_host_controller import (external_state,publisher_state,require_flag,set_flag,
            nginx_check,unit_inventory,enrolled_unit,inactive,fixed_manager,verify_wrapper,
            verify_tree,observe,cgroup_empty)
        p=self.p
        self.actual_original()
        if step=="close_admission":
            unit_inventory(p);publisher_state(p,False);nginx_check(p)
            set_flag(p.external_flag,p,True);set_flag(p.publishers_flag,p,True)
            from owner_host_controller import PUBLISHERS
            for name in PUBLISHERS:
                record=p.publishers[name]
                meta=enrolled_unit(name,record["sha256"],p.publishers_flag)
                if not inactive(meta):
                    if not record["restart"]:
                        fail("publisher work in flight; no interruption")
                    fixed_manager("stop",name,p)
        elif step in ("stop_predecessor","stop_retained"):
            external_state(p,True);require_flag(p.publishers_flag,p);publisher_state(p,True)
            self.a.db.disposition(p.intent,p.generation)
            target=enrolled_unit(p.target.unit,p.candidate_unit_sha256)
            if not inactive(target) or not cgroup_empty(p.target):
                fail("candidate already active")
            if step=="stop_predecessor":
                verify_wrapper(p.old,p.predecessor_wrapper_sha256)
                verify_tree(p.old,p.previous_tree_sha256)
                enrolled_unit(p.old.unit,p.predecessor_unit_sha256,p.legacy_flag)
                if observe(p.old)["state"]!="unit-local-listener-present":
                    fail("previous owner writer not verified")
                set_flag(p.legacy_flag,p,True)
                fixed_manager("stop",p.old.unit,p)
            else:
                require_flag(p.legacy_flag,p)
                for release,unit_sha,tree,wrapper in p.retained:
                    verify_wrapper(release,wrapper);verify_tree(release,tree)
                    meta=enrolled_unit(release.unit,unit_sha,p.legacy_flag)
                    if not inactive(meta):
                        actual=observe(release,marker_check=lambda r:verify_tree(r,tree))
                        if actual["state"]!="unit-local-listener-present":
                            fail("retained writer not verified")
                        fixed_manager("stop",release.unit,p)
        elif step not in ("drain","verify_stopped"):
            fail()

    def inspect(self,step):
        from owner_host_controller import external_state,publisher_state,require_flag,observe,legacy_state
        p=self.p
        external=external_state(p,True);require_flag(p.publishers_flag,p)
        pubs=publisher_state(p,True)
        if step=="close_admission":return {"external":external,"publishers":pubs}
        if step=="drain":return self.a.db.disposition(p.intent,p.generation)
        if step=="stop_predecessor":
            require_flag(p.legacy_flag,p)
            actual=observe(p.old)
            if actual["state"]!="stopped-local":fail("previous writer stop unverified")
            return actual
        if step=="stop_retained":return legacy_state(p)
        if step=="verify_stopped":return self.stopped()
        fail()

    def prepare(self):
        self.require_no_main()
        p=self.p
        state=self.state.read()
        if state is None:
            prior=self.initial()
            state={"version":1,"intent":asdict(p.intent),"generation":p.generation,
                   "prior":digest(prior),"prior_evidence":prior,"confirmed":[],"pending":None,"recovery":None}
            self.state.write(state)
        if state["recovery"] is not None:
            fail("adoption recovery selected; prepare retired")
        while len(state["confirmed"])<len(STEPS):
            step=STEPS[len(state["confirmed"])]
            if state["pending"] is None:
                self.require_original_catalog(state)
                same_consumers(state["prior_evidence"]["consumers"],self.consumer_scope("before"))
                state["pending"]=step;self.state.write(state)
                try:self.apply(step)
                except Exception:pass
            # No replay after uncertain host effect. Observation-only drain
            # is repeatable under the still-closed admission generation.
            result=self.inspect(step)
            state["confirmed"].append({"step":step,"evidence":digest(result)})
            state["pending"]=None;self.state.write(state)
        self.actual_original()
        self.dormant_stage()
        self.require_original_catalog(state)
        self.stopped()
        return "prepared; owner credential and role enrollment required"

    def ready(self):
        """Adopt real stopped writers, never assert prior old serving."""
        p=self.p
        state=self.state.read()
        if (state is None or len(state["confirmed"])!=len(STEPS)
                or state["pending"] is not None or state["recovery"] is not None):
            fail("first-adoption stopped-writer receipt not confirmed")
        # Actual new owner recovery passwords must authenticate exact old
        # endpoints, and every original owner runtime password must now fail
        # specifically at authentication. This removes old runtime credential
        # authority without revoking the trusted maintenance owner itself.
        recovery=self.authenticate("recovery")
        invalidated=self.authenticate("original",invalid=True)
        self.writer_password_binding(installed=True)
        after=self.consumer_scope("after")
        same_consumers(state["prior_evidence"]["consumers"],after)
        from owner_host_controller import file_bytes
        preserve_runtime(*self.runtime("original"),
            file_bytes(Path("/etc/entry-app/app-runtime.json"),1024*1024),
            file_bytes(Path("/etc/entry-app/workflow.env"),1024*1024))
        self.a.fence.preflight(p.intent,p.generation)
        self.verify_activated_scope(state)
        # Rotation can invalidate a previously prepared migration secret.
        # Authenticate the actual bounded migration URL's exact enrolled
        # table-owner identity read-only before allowing the first release.
        try:
            raw=protected(ROOT/("migration-"+p.intent.target+".env"),65536).decode("utf-8")
            lines=[line for line in raw.splitlines() if line.strip() and not line.lstrip().startswith("#")]
            if len(lines)!=1 or not lines[0].startswith("ENTRY_RELEASE_MIGRATION_DIRECT_URL="):
                fail("exact migration credential unavailable")
            migration=lines[0].split("=",1)[1]
            if len(migration)>=2 and migration[0]==migration[-1] and migration[0] in ("'",'"'):
                migration=migration[1:-1]
            role=self.a.permissions.config["table_owner"]
            if role not in self.a.fence.config["app"]["trusted"]:
                fail()
            migration_identity=credential_observation(migration,self.a.fence.config["app"],expected_role=role)
        except UnicodeError:
            fail("exact migration credential unavailable")
        actual=self.stopped()
        return {"prepared_prior":state["prior"],"stop_receipt":state["confirmed"][-1]["evidence"],
                "actual":actual,"original_owner_credentials":invalidated,"owner_recovery":recovery,
                "migration_identity":migration_identity,"unaffected_consumers":after}

    def recover_before_transition(self):
        """Only original owner-bound configuration, before supervisor/migration.

        Partial-stop recovery restores only known prior units while the
        generation is closed. Once any original identity/credential changes,
        refuse: independent authenticated owner reconciliation is required.
        """
        from owner_host_controller import (flag_read,flag_bytes,external_state,publisher_state,
            require_flag,set_flag,nginx_check,unit_inventory,enrolled_unit,inactive,fixed_manager,
            verify_wrapper,verify_tree,observe,cgroup_empty,verify_public,PUBLISHERS)
        self.require_no_main()
        p=self.p; state=self.state.read()
        if state is None or state["recovery"]=="complete":fail("no recoverable adoption")
        self.actual_original()
        self.dormant_stage()
        self.authenticate("original")
        self.require_original_catalog(state)
        expected=prior_listener_values(*self.runtime("original"))
        self.a.db.verify_schema(p.intent,p.generation,migrated=False)
        unit_inventory(p);nginx_check(p)
        for path in (p.external_flag,p.publishers_flag,p.legacy_flag):
            if flag_read(path) not in (None,flag_bytes(p)):fail("different maintenance generation")
        target=enrolled_unit(p.target.unit,p.candidate_unit_sha256)
        if not inactive(target) or not cgroup_empty(p.target):fail("candidate effect requires reconciliation")
        writers=[]
        for release,unit_sha,tree,wrapper in ((p.old,p.predecessor_unit_sha256,
                p.previous_tree_sha256,p.predecessor_wrapper_sha256),*p.retained):
            verify_tree(release,tree);verify_wrapper(release,wrapper)
            enrolled_unit(release.unit,unit_sha,p.legacy_flag)
            actual=observe(release,marker_check=lambda r:verify_tree(r,tree))
            if actual["state"] not in ("stopped-local","unit-local-listener-present"):
                fail("previous owner writer ambiguous")
            writers.append((release,actual["state"]))
        # Restoring after a stop requires both external/publisher guards
        # still held. If close failed before stopping, do not start anything.
        if any(status=="stopped-local" for _,status in writers):
            external_state(p,True);require_flag(p.publishers_flag,p);publisher_state(p,True)
        if state["recovery"] is None:
            state["recovery"]="pending";self.state.write(state)
            set_flag(p.legacy_flag,p,False)
            for release,status in writers:
                if status=="stopped-local":fixed_manager("start",release.unit,p)
            # Verify exact prior writers before reopening the intake.
            for release,status in writers:
                tree=p.previous_tree_sha256 if release==p.old else next(x[2] for x in p.retained if x[0]==release)
                observed=observe(release,marker_check=lambda r:verify_tree(r,tree))
                if observed["state"]!="unit-local-listener-present":
                    fail("original owner writer restore unverified")
                verify_live_original(release,observed,expected)
            verify_public(p,p.intent.previous)
            set_flag(p.publishers_flag,p,False)
            for name in PUBLISHERS:
                record=p.publishers[name];meta=enrolled_unit(name,record["sha256"],p.publishers_flag)
                if record["restart"] and meta["ActiveState"]!="active":fixed_manager("start",name,p)
            set_flag(p.external_flag,p,False)
        # Pending recovery is observation-only, never replayed.
        for release,_ in writers:
            tree=p.previous_tree_sha256 if release==p.old else next(x[2] for x in p.retained if x[0]==release)
            observed=observe(release,marker_check=lambda r:verify_tree(r,tree))
            if observed["state"]!="unit-local-listener-present":
                fail("original owner recovery not confirmed")
            verify_live_original(release,observed,expected)
        require_flag(p.legacy_flag,p,False);require_flag(p.publishers_flag,p,False)
        external_state(p,False);publisher_state(p,False,reopened=True);verify_public(p,p.intent.previous)
        state["recovery"]="complete";self.state.write(state)
        return "original owner-bound production restored"
