"""Owner-enrolled, database-specific CONNECT fence.

No shared/owner writer identity may be fenced. No PUBLIC CONNECT grants,
writer memberships or grant-option alternatives may exist except an exact
owner ADMIN-only inbound enrollment edge, with no SET or INHERIT. Only the independently enrolled trusted maintenance/provider identities
may keep CONNECT while closed. Root controls trusted services and must
serialize administrative changes; this cannot fence trusted administrators.
No credentials are emitted, role creation, role mutation, termination or
generic SQL is supported. This requires prior separate least-privilege
writer-role enrollment; it is not a way to turn a shared owner into a fence.
"""
from __future__ import annotations
from dataclasses import asdict
import hashlib
import json
import re
import subprocess
import os
import pwd
import stat
from pathlib import Path
from urllib.parse import urlsplit, unquote, parse_qsl
from database_evidence import ROOT, protected, parse
from release_supervisor import Refused

SERVICE = ROOT / "fence-services.conf"
CONFIG = ROOT / "database-writer-fence.json"
NAME = re.compile(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,62}\Z")
SHA = re.compile(r"[0-9a-f]{64}\Z")

OBSERVE = """
SELECT jsonb_build_object(
 'database',current_database(),'user',current_user,
 'oid',d.oid::bigint,'owner_oid',d.datdba::bigint,
 'owner',(SELECT rolname FROM pg_roles WHERE oid=d.datdba),
 'stats_visible',pg_has_role(current_user,'pg_read_all_stats','USAGE'),
 'acl',coalesce((SELECT jsonb_agg(jsonb_build_array(a.grantor::bigint,a.grantee::bigint,a.privilege_type,a.is_grantable)
 ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
 FROM aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a),'[]'::jsonb),
 'roles',coalesce((SELECT jsonb_agg(jsonb_build_object('name',r.rolname,'oid',r.oid::bigint,
 'login',r.rolcanlogin,'super',r.rolsuper,'createrole',r.rolcreaterole,
 'createdb',r.rolcreatedb,'replication',r.rolreplication,'bypassrls',r.rolbypassrls,
 'connect',has_database_privilege(r.oid,d.oid,'CONNECT'),
 'membership',(SELECT count(*) FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid))
 ORDER BY r.oid) FROM pg_roles r),'[]'::jsonb),
 'memberships',coalesce((SELECT jsonb_agg(jsonb_build_array(m.roleid::bigint,m.member::bigint,m.grantor::bigint,m.admin_option,m.inherit_option,m.set_option)
 ORDER BY m.roleid,m.member,m.grantor) FROM pg_auth_members m),'[]'::jsonb),
 'sessions',coalesce((SELECT jsonb_agg(jsonb_build_array(s.usesysid::bigint,s.usename,s.backend_type)
 ORDER BY s.pid) FROM pg_stat_activity s WHERE s.datid=d.oid AND s.pid<>pg_backend_pid()
 AND (s.backend_type IS NULL OR s.backend_type='client backend')),'[]'::jsonb)
) FROM pg_database d WHERE d.datname=current_database()
"""

def fail():
    raise Refused("database writer fence evidence not enrolled or unverified")

def digest(value):
    return hashlib.sha256(json.dumps(value,separators=(",",":"),sort_keys=True).encode()).hexdigest()

def names(obj, keys):
    if type(obj) is not dict or set(obj)!=set(keys):
        fail()

def identifier(s):
    if type(s) is not str or not NAME.fullmatch(s):
        fail()
    return '"' + s + '"'

def role(rec):
    names(rec,("name","oid"))
    identifier(rec["name"])
    if type(rec["oid"]) is not int or rec["oid"]<=0:
        fail()

def validate_entry(rec):
    names(rec,("database","oid","owner","legacy","candidate","trusted","baseline_acl_sha256","runtime_hosts","creator_admin_edges"))
    if (type(rec["runtime_hosts"]) is not list or not 1<=len(rec["runtime_hosts"])<=16
            or any(type(x) is not str or not x or len(x)>253 or any(c.isspace() for c in x) for x in rec["runtime_hosts"])
            or len(set(rec["runtime_hosts"]))!=len(rec["runtime_hosts"])):
        fail()
    identifier(rec["database"])
    if type(rec["oid"]) is not int or rec["oid"]<=0:
        fail()
    for key in ("owner","legacy","candidate"):
        role(rec[key])
    if type(rec["trusted"]) is not list or not 1<=len(rec["trusted"])<=64:
        fail()
    for entry in rec["trusted"]:
        role(entry)
    roles=rec["trusted"]+[rec["legacy"],rec["candidate"]]
    if (len({x["name"] for x in roles})!=len(roles) or len({x["oid"] for x in roles})!=len(roles)
            or rec["owner"] not in rec["trusted"]):
        fail()
    # Each optional inbound edge is explicitly bound to the writer, the
    # enrolled database owner as member, and a separately named trusted grantor.
    # PostgreSQL 16+ automatically creates this edge for CREATEROLE creators.
    # It never gives the writer membership in an owner or provider role.
    edges=rec["creator_admin_edges"]
    if type(edges) is not list or len(edges)>2:
        fail()
    targets={rec[k]["oid"] for k in ("legacy","candidate")}
    seen=set()
    for e in edges:
        names(e,("writer_oid","creator","grantor"))
        role(e["creator"]); role(e["grantor"])
        if (type(e["writer_oid"]) is not int or e["writer_oid"] not in targets
                or e["writer_oid"] in seen or e["creator"]!=rec["owner"]
                or e["grantor"] not in rec["trusted"]):
            fail()
        seen.add(e["writer_oid"])
    if type(rec["baseline_acl_sha256"]) is not str or not SHA.fullmatch(rec["baseline_acl_sha256"]):
        fail()

def classify(rec,row,*,before=False):
    """Observed ACL phase and writer session counts; config is owner enrollment."""
    validate_entry(rec)
    names(row,("database","user","oid","owner_oid","owner","stats_visible","acl","roles","memberships","sessions"))
    if (row["database"]!=rec["database"] or row["oid"]!=rec["oid"] or
            row["owner_oid"]!=rec["owner"]["oid"] or row["owner"]!=rec["owner"]["name"] or
            row["user"]!=rec["owner"]["name"] or row["stats_visible"] is not True):
        fail()
    if type(row["roles"]) is not list or not 1<=len(row["roles"])<=10000:
        fail()
    rmap={}
    for r in row["roles"]:
        names(r,("name","oid","login","super","createrole","createdb","replication","bypassrls","connect","membership"))
        if (type(r["oid"]) is not int or r["oid"]<=0 or r["oid"] in rmap or type(r["name"]) is not str
                or any(type(r[k]) is not bool for k in ("login","super","createrole","createdb","replication","bypassrls","connect"))
                or type(r["membership"]) is not int or r["membership"]<0):
            fail()
        rmap[r["oid"]]=r
    trusted={x["oid"]:x["name"] for x in rec["trusted"]}
    expected=[rec["owner"],rec["legacy"],rec["candidate"]]+rec["trusted"]
    for r in expected:
        if r["oid"] not in rmap or rmap[r["oid"]]["name"]!=r["name"]:
            fail()
    legacy,candidate=rec["legacy"]["oid"],rec["candidate"]["oid"]
    for target in (legacy,candidate):
        r=rmap[target]
        if (not r["login"] or any(r[k] for k in ("super","createrole","createdb","replication","bypassrls"))):
            fail()
    # Compare complete catalog edges involving either writer against exact
    # owner enrollment. Reject every outgoing edge and every unexpected inbound
    # edge, including an ADMIN edge carrying SET or INHERIT.
    if type(row["memberships"]) is not list or len(row["memberships"])>10000:
        fail()
    expected_edges={(e["writer_oid"],e["creator"]["oid"],e["grantor"]["oid"],True,False,False)
                    for e in rec["creator_admin_edges"]}
    involved=set(); seen_edges=set(); counts={legacy:0,candidate:0}
    for edge in row["memberships"]:
        if (type(edge) is not list or len(edge)!=6
                or any(type(x) is not int or x not in rmap for x in edge[:3])
                or any(type(x) is not bool for x in edge[3:])
                or tuple(edge[:3]) in seen_edges):
            fail()
        seen_edges.add(tuple(edge[:3]))
        if edge[0] in counts or edge[1] in counts:
            involved.add(tuple(edge))
            for target in counts:
                counts[target]+=int(target in edge[:2])
    if involved!=expected_edges or any(rmap[t]["membership"]!=counts[t] for t in counts):
        fail()
    if any(r["login"] and r["connect"] and r["oid"] not in (*trusted,legacy,candidate) for r in rmap.values()):
        fail()
    if type(row["acl"]) is not list or len(row["acl"])>10000:
        fail()
    baseline=[]; connected=set(); seen=set()
    for a in row["acl"]:
        if (type(a) is not list or len(a)!=4 or any(type(a[k]) is not int for k in (0,1))
                or type(a[2]) is not str or type(a[3]) is not bool or tuple(a) in seen):
            fail()
        seen.add(tuple(a))
        if a[1]==0 and a[2]=="CONNECT":
            fail() # PUBLIC cannot be revoked by this controller.
        if a[1] in (legacy,candidate) and a[2]=="CONNECT":
            if a[0]!=rec["owner"]["oid"] or a[3] or a[1] in connected:
                fail()
            connected.add(a[1])
        else:
            baseline.append(a)
    if digest(baseline)!=rec["baseline_acl_sha256"]:
        fail()
    if any(rmap[oid]["connect"] != (oid in connected) for oid in (legacy,candidate)):
        fail()
    phase={frozenset((legacy,)):"legacy",frozenset():"closed",frozenset((candidate,)):"candidate"}.get(frozenset(connected))
    if phase is None:
        fail()
    if type(row["sessions"]) is not list or len(row["sessions"])>10000:
        fail()
    counts={legacy:0,candidate:0}
    for s in row["sessions"]:
        if type(s) is not list or len(s)!=3 or s[2]!="client backend":
            fail()
        oid=s[0]
        if oid in counts:
            if s[1]!=rmap[oid]["name"]:
                fail()
            counts[oid]+=1
        elif oid not in trusted or trusted[oid]!=s[1]:
            fail()
    # Existing client sessions are unaffected by REVOKE CONNECT, so the
    # forbidden writer must have zero live connections at every observation.
    if ((phase!="legacy" and counts[legacy]) or (phase!="candidate" and counts[candidate])):
        fail()
    if before and (counts[legacy] or counts[candidate]):
        fail()
    return phase,counts

def runtime_file(path,expected):
    """Runtime files may be root:entryapp 0640, not app-writable."""
    try:
        for parent in path.parents:
            st=parent.lstat()
            if not stat.S_ISDIR(st.st_mode) or st.st_uid!=0 or st.st_mode & 0o022:
                fail()
        with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW),"rb") as f:
            st=os.fstat(f.fileno())
            if (not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_gid not in (0,pwd.getpwnam("entryapp").pw_gid)
                    or st.st_mode & 0o7137 or st.st_nlink!=1 or not 0<st.st_size<=1024*1024):
                fail()
            raw=f.read(1024*1024+1)
        if len(raw)!=st.st_size or hashlib.sha256(raw).hexdigest()!=expected:
            fail()
        return raw
    except (OSError,KeyError,ValueError):
        fail()

def match_runtime_url(value,rec,which):
    # Do not output raw URL, password, connection query parameters or errors.
    if type(value) is not str or any(c.isspace() for c in value):
        fail()
    try:
        u=urlsplit(value)
        if (u.scheme not in ("postgres","postgresql") or not u.username or
                unquote(u.username)!=rec[which]["name"] or unquote(u.path)!=("/"+rec["database"])
                or (str(u.hostname)+":"+str(u.port or 5432)) not in rec["runtime_hosts"] or u.fragment):
            fail()
        if any(k not in ("sslmode","channel_binding","ssl","connect_timeout","application_name") for k,v in parse_qsl(u.query,keep_blank_values=True,strict_parsing=True)):
            fail()
    except (ValueError,UnicodeError):
        fail()

def check_runtime_binding(config):
    target=config["intent"].get("target")
    if type(target) is not str or not re.fullmatch(r"[0-9a-f]{40}",target):
        fail()
    roots={"legacy":Path("/etc/entry-app"),"candidate":ROOT/"runtime"/target}
    for which,root in roots.items():
        raw=runtime_file(root/"app-runtime.json",config["runtime"][which+"_app_sha256"])
        vals=parse(raw)
        if type(vals) is not dict:
            fail()
        # All standard application DB aliases must agree. Require both
        # runtime and direct URL settings to prevent an unbound alias.
        for key in ("POSTGRES_URL","DATABASE_URL","DATABASE_URL_UNPOOLED"):
            if key in vals:
                match_runtime_url(vals[key],config["app"],which)
        if not all(key in vals for key in ("DATABASE_URL","DATABASE_URL_UNPOOLED")):
            fail()
        raw=runtime_file(root/"workflow.env",config["runtime"][which+"_world_sha256"])
        try:
            found=[]
            for line in raw.decode("utf-8").splitlines():
                if not line.strip() or line.lstrip().startswith("#"):
                    continue
                k,sep,v=line.partition("=")
                if k.strip()!="WORKFLOW_POSTGRES_URL":
                    continue
                if not sep or k!="WORKFLOW_POSTGRES_URL":
                    fail()
                if len(v)>=2 and v[0]==v[-1] and v[0] in ("'",'"'):
                    v=v[1:-1]
                if any(c in v for c in (chr(92),chr(10),chr(13),chr(34),chr(39))):
                    fail()
                found.append(v)
            if len(found)!=1:
                fail()
            match_runtime_url(found[0],config["world"],which)
        except UnicodeError:
            fail()

class DatabaseWriterFence:
    def __init__(self,config,*,verify_runtime=True):
        names(config,("intent","generation","app","world","runtime"))
        names(config["runtime"],("legacy_app_sha256","legacy_world_sha256","candidate_app_sha256","candidate_world_sha256"))
        if any(type(v) is not str or not SHA.fullmatch(v) for v in config["runtime"].values()):
            fail()
        self.verify_runtime=verify_runtime
        if type(config["generation"]) is not str or not config["generation"]:
            fail()
        for scope in ("app","world"):
            validate_entry(config[scope])
        self.config=config

    @classmethod
    def load(cls):
        protected(SERVICE,metadata_only=True)
        return cls(parse(protected(CONFIG,65536)))

    def _bind(self,intent,generation):
        intent.validate()
        if self.config["intent"]!=asdict(intent) or self.config["generation"]!=generation:
            fail()
        if self.verify_runtime:
            check_runtime_binding(self.config)

    def _run(self,scope,sql):
        if scope not in ("app","world"):
            fail()
        env={"PATH":"/usr/bin:/bin","LANG":"C","PGSERVICEFILE":str(SERVICE),
             "PGCONNECT_TIMEOUT":"10","PGOPTIONS":"-c statement_timeout=10000 -c lock_timeout=3000 -c search_path=pg_catalog"}
        try:
            p=subprocess.run(["/usr/bin/psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1","-d","service=fence_"+scope],
                input=sql.encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=env,timeout=20,check=True)
        except (OSError,subprocess.SubprocessError):
            fail()
        if len(p.stdout)>1024*1024:
            fail()
        return p.stdout

    def _observe(self,scope):
        return parse(self._run(scope,"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;"+OBSERVE+";COMMIT;"))

    def _phase(self,scope,before=False):
        phase,counts=classify(self.config[scope],self._observe(scope),before=before)
        return {"phase":phase,"writer_sessions":sum(counts.values())}

    def _verify(self,intent,generation,phase):
        self._bind(intent,generation)
        result={}
        for scope in ("app","world"):
            evidence=self._phase(scope)
            if evidence["phase"]!=phase:
                fail()
            result[scope]=evidence
        return result

    def preflight(self,intent,generation):
        return self._verify(intent,generation,"legacy")

    def verify_closed(self,intent,generation):
        return self._verify(intent,generation,"closed")

    def verify_candidate(self,intent,generation):
        return self._verify(intent,generation,"candidate")

    def verify_legacy_open(self,intent,generation):
        return self._verify(intent,generation,"legacy")

    def _transition(self,intent,generation,allowed,desired):
        self._bind(intent,generation)
        # Prevalidate both databases before performing either effect.
        initial={scope:self._phase(scope)["phase"] for scope in ("app","world")}
        if any(p not in allowed for p in initial.values()):
            fail()
        # An already-legacy scope may still serve the original release
        # during pre-stop rollback. Only changed scopes need no live writer.
        for scope,phase in initial.items():
            if phase != desired and self._phase(scope,before=True)["phase"]!=phase:
                fail()
        for scope,phase in initial.items():
            if phase==desired:
                continue
            rec=self.config[scope]
            db=identifier(rec["database"])
            # Only fixed, exact owner-enrolled direct CONNECT grant effects.
            # No role mutations, PUBLIC changes, grants of other privileges or
            # termination. Check current identities and privilege state again.
            if self._phase(scope,before=True)["phase"]!=phase:
                fail()
            if phase=="legacy" and desired=="closed":
                verb="REVOKE CONNECT ON DATABASE "+db+" FROM "+identifier(rec["legacy"]["name"])+";"
            elif phase=="closed" and desired in ("candidate","legacy"):
                verb="GRANT CONNECT ON DATABASE "+db+" TO "+identifier(rec[desired]["name"])+";"
            else:
                fail()
            self._run(scope,"BEGIN;"+verb+"COMMIT;")
            if self._phase(scope,before=True)["phase"]!=desired:
                fail()
        return self._verify(intent,generation,desired)

    def close(self,intent,generation):
        return self._transition(intent,generation,("legacy","closed"),"closed")

    def open_candidate(self,intent,generation):
        return self._transition(intent,generation,("closed","candidate"),"candidate")

    def restore_legacy(self,intent,generation):
        # Rollback is only for legacy/closed (including a partial close).
        # Candidate-open state cannot be inferred safe to roll back.
        return self._transition(intent,generation,("legacy","closed"),"legacy")
