"""Independent owner consumer-transition evidence for first adoption.

Does not contact external providers or mutate their access. Independently
trusted owner verification must authenticate the actual service configuration/
identity and, where needed, durable quiescence. This module verifies its
signed evidence, exact inventory, actual catalog identities and unchanged
consumer scope. Missing/ambiguous evidence refuses before any outage.
"""
import hashlib
import os
import re
import subprocess
import time
from dataclasses import asdict
from pathlib import Path
from release_supervisor import Refused
from database_evidence import protected, parse

REQUIRED = {
    "desktop-backend": "app",
    "neon-auth": "app",
    "gateway-decision-runtime": "app",
    "workflow-probe": "world",
    "workflow-backup": "world",
    "vercel-old-deploy": "app",
}
HEX = re.compile(r"[0-9a-f]{64}\Z")
LABEL = re.compile(r"[a-z0-9-]{1,80}\Z")
ROLE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}\Z")
POLICY = "rotate-original-owner-only-after-independent-consumer-verification"


def refuse():
    raise Refused("owner consumer credential transition not independently verified")


def sha(value):
    if type(value) is not str or not HEX.fullmatch(value) or value=="0"*64:
        refuse()


def role(value):
    if (type(value) is not dict or set(value)!={"name","oid"} or type(value["name"]) is not str
            or not ROLE.fullmatch(value["name"]) or type(value["oid"]) is not int or value["oid"]<=0):
        refuse()


def verify_receipt(row,intent,generation,phase,fence,*,now=None):
    if type(row) is not dict or set(row)!={"contract_version","intent","generation","phase","policy","observed_at","consumers"}:
        refuse()
    now=time.time() if now is None else now
    if (type(row["contract_version"]) is not int or row["contract_version"]!=1
            or row["intent"]!=asdict(intent) or row["generation"]!=generation
            or row["phase"]!=phase or row["policy"]!=POLICY
            or type(row["observed_at"]) is not int or not 0<=now-row["observed_at"]<=1800
            or type(row["consumers"]) is not list or not len(REQUIRED)<=len(row["consumers"])<=64):
        refuse()
    result={}
    for item in row["consumers"]:
        if type(item) is not dict or set(item)!={"consumer","scope","status","role","runtime_sha256",
                                                       "authority_receipt_sha256","maintenance"}:
            refuse()
        name,scope=item["consumer"],item["scope"]
        if (type(name) is not str or not LABEL.fullmatch(name) or name in result
                or scope not in ("app","world") or (name in REQUIRED and scope!=REQUIRED[name])):
            refuse()
        sha(item["runtime_sha256"]);sha(item["authority_receipt_sha256"])
        status=item["status"]
        # No unresolved owner-bound consumer or deferred "will update" promise.
        # Active external services must already use a distinct enrolled role;
        # a verified non-DB service has no rotating credential dependency.
        if status=="distinct-role":
            role(item["role"])
            rec=fence[scope]
            if (item["role"] in (rec["owner"],rec["legacy"],rec["candidate"])
                    or item["role"] not in rec["trusted"]):
                refuse()
            if item["maintenance"] not in ("no-entry-writes","owner-verified-durable-quiescence",
                                            "owner-controlled-maintenance"):
                refuse()
        elif status in ("disabled","no-owner-credential"):
            if item["role"] is not None or item["maintenance"]!="no-entry-writes":
                refuse()
        else:
            refuse()
        if name in ("desktop-backend","neon-auth","gateway-decision-runtime") and status!="distinct-role":
            refuse()
        if name=="vercel-old-deploy" and status!="disabled":
            refuse()
        if name in ("workflow-probe","workflow-backup") and status=="disabled":
            refuse()
        result[name]=item
    if not set(REQUIRED)<=set(result):
        refuse()
    return result


def same_consumers(before,after):
    if set(before)!=set(after):
        refuse()
    for name,previous in before.items():
        current=after[name]
        for k in ("scope","status","role","runtime_sha256","maintenance"):
            if current[k]!=previous[k]:
                refuse()


def catalog_sql(oids):
    if type(oids) is not list or any(type(x) is not int or x<=0 for x in oids):
        refuse()
    values=",".join(str(x) for x in sorted(set(oids))) or "0"
    return """SELECT jsonb_build_object('db',current_database(),
      'db_oid',d.oid::bigint,'owner_oid',d.datdba::bigint,'user',current_user,
      'user_oid',(SELECT oid::bigint FROM pg_roles WHERE rolname=current_user),
      'roles',coalesce((SELECT jsonb_agg(jsonb_build_object('name',r.rolname,'oid',r.oid::bigint,
        'login',r.rolcanlogin,'connect',has_database_privilege(r.oid,d.oid,'CONNECT')) ORDER BY r.oid)
        FROM pg_roles r WHERE r.oid IN (""" + values + """)),'[]'::jsonb))
      FROM pg_database d WHERE d.datname=current_database()"""


def actual_roles(env,rec,roles):
    sql="BEGIN READ ONLY;"+catalog_sql([r["oid"] for r in roles])+";COMMIT;"
    try:
        result=subprocess.run(["/usr/bin/psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1"],
            input=sql.encode(),env=env,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10,check=True)
    except (OSError,subprocess.SubprocessError):
        refuse()
    if len(result.stdout)>65536:
        refuse()
    value=parse(result.stdout)
    expected=[{"name":r["name"],"oid":r["oid"],"login":True,"connect":True}
              for r in sorted({r["oid"]:r for r in roles}.values(),key=lambda x:x["oid"])]
    if value!={"db":rec["database"],"db_oid":rec["oid"],"owner_oid":rec["owner"]["oid"],
               "user":rec["owner"]["name"],"user_oid":rec["owner"]["oid"],"roles":expected}:
        refuse()


def signed_receipt(root,key_digest,intent,generation,phase,fence,owner_envs):
    if phase not in ("before","after"):
        refuse()
    key=Path(root).parent/"consumer-verifier.pub"
    receipt=Path(root)/("consumers-"+phase+".json")
    signature=Path(root)/("consumers-"+phase+".sig")
    key_bytes=protected(key,16384)
    sha(key_digest)
    if hashlib.sha256(key_bytes).hexdigest()!=key_digest:
        refuse()
    raw=protected(receipt,65536)
    sig=protected(signature,8192)
    if not sig:
        refuse()
    # This key is independently enrolled owner control-plane verification
    # authority. Controller never generates a private key or signs receipts.
    try:
        subprocess.run(["/usr/bin/openssl","dgst","-sha256","-verify",str(key),
                        "-signature",str(signature),str(receipt)],stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                        env={"PATH":"/usr/bin:/bin","LANG":"C"},timeout=10,check=True)
    except (OSError,subprocess.SubprocessError):
        refuse()
    if protected(receipt,65536)!=raw or protected(signature,8192)!=sig or protected(key,16384)!=key_bytes:
        refuse()
    consumers=verify_receipt(parse(raw),intent,generation,phase,fence)
    for scope in ("app","world"):
        roles=[v["role"] for v in consumers.values() if v["scope"]==scope and v["status"]=="distinct-role"]
        actual_roles(owner_envs[scope],fence[scope],roles)
    return consumers
