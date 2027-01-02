"""Root-only credential assignment for exact verified dormant role stage.

Never changes LOGIN, CONNECT, memberships, owner credentials, or live
runtime configuration. Generates a high-entropy password and PostgreSQL
SCRAM-SHA-256 verifier; only the verifier enters a fixed psql stdin statement.
Raw password is persisted once, root-only, before the uncertain effect.
"""
from __future__ import annotations
import base64,hashlib,hmac,json,os,re,secrets,stat,subprocess,sys,tempfile
from pathlib import Path
from database_evidence import ROOT,Refused,digest,parse,protected
from scoped_role_onboarding import (PLAN,SERVICES,ROLES,observed_roles,verify_stage)
DIR=ROOT/"dormant-passwords"
SCRAM=re.compile(r"SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=\Z")

def req(x,reason):
    if not x:raise Refused(reason)

def b64(value):return base64.b64encode(value).decode("ascii")

def make_credential():
    # URL-safe ASCII eliminates SASLprep transformations and shell/URI
    # ambiguities when subsequently installed by the owner. Never log it.
    password=secrets.token_urlsafe(48)
    salt=secrets.token_bytes(16)
    salted=hashlib.pbkdf2_hmac("sha256",password.encode("ascii"),salt,4096)
    stored=hashlib.sha256(hmac.digest(salted,b"Client Key","sha256")).digest()
    server=hmac.digest(salted,b"Server Key","sha256")
    verifier=f"SCRAM-SHA-256$4096:{b64(salt)}${b64(stored)}:{b64(server)}"
    req(SCRAM.fullmatch(verifier) is not None,"invalid generated verifier")
    return password,verifier

def scope_for(role):
    for scope,roles in ROLES.items():
        if role in roles:return scope
    raise Refused("unregistered dormant role")

def password_sql(role,oid,verifier):
    scope_for(role)
    req(type(oid) is int and 0<oid<2**32 and SCRAM.fullmatch(verifier) is not None,"invalid dormant password target")
    # Name is a fixed local constant; verifier has strict safe ASCII grammar.
    # Recheck exact identity and absence of all elevated flags inside the same
    # transaction before AND after ALTER. The transaction rolls back if either
    # check fails; no arbitrary SQL or caller-supplied role identifier.
    check=f"""DO $entry$ BEGIN IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='{role}' AND oid={oid}
       AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
       AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
    ) THEN RAISE EXCEPTION 'dormant role identity changed'; END IF; END $entry$;"""
    return f'BEGIN; {check} ALTER ROLE "{role}" PASSWORD \'{verifier}\'; {check} COMMIT;'

def directory():
    protected(PLAN,metadata_only=True)
    try:DIR.mkdir(mode=0o700)
    except FileExistsError:pass
    s=DIR.lstat()
    req(stat.S_ISDIR(s.st_mode) and s.st_uid==0 and s.st_mode&0o077==0,"credential directory not protected")
    for p in DIR.parents:
        a=p.lstat()
        req(stat.S_ISDIR(a.st_mode) and a.st_uid==0 and a.st_mode&0o022==0,"credential parent not protected")

def durable(path,data):
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,"wb") as f:
        f.write(data);f.flush();os.fsync(f.fileno())
    syncdir()

def syncdir():
    fd=os.open(DIR,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:os.fsync(fd)
    finally:os.close(fd)

def verify_enrolled_stage():
    plan=parse(protected(PLAN,2*1024*1024))
    approved=protected(ROOT/"role-onboarding-approved.sha256",128).decode().strip()
    req(approved==digest(plan),"owner scope not approved")
    prior=parse(protected(ROOT/"role-onboarding-stage-evidence.json",2*1024*1024))
    observed=verify_stage(plan,{s:observed_roles(s,plan) for s in ROLES})
    req(prior.get("approved_plan_digest")==approved and prior.get("post_0119") is False and prior.get("roles")==observed["roles"] and prior.get("stage_only") is True and prior.get("activation_authorized") is False,"verified dormant stage differs")
    return observed

def effect(scope,role,oid,verifier):
    req(scope==scope_for(role),"role database scope mismatch")
    protected(SERVICES,metadata_only=True)
    sql=password_sql(role,oid,verifier)
    env={"PATH":"/usr/bin:/bin","LANG":"C","PGSERVICEFILE":str(SERVICES),"PGCONNECT_TIMEOUT":"10","PGOPTIONS":"-c statement_timeout=15000 -c lock_timeout=3000 -c search_path=pg_catalog"}
    try:
        subprocess.run(["/usr/bin/psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1","-d","service=onboard_"+scope],input=sql.encode(),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,env=env,timeout=25,check=True)
    except (OSError,subprocess.SubprocessError):
        # Server commit may have happened. Preserve the root password file and
        # pending marker; no automatic replay or reset.
        raise Refused("dormant password assignment outcome uncertain") from None

def main():
    req(os.geteuid()==0 and sys.argv[1:]==[],"credential assignment requires enrolled root")
    os.umask(0o077)
    directory()
    stage=verify_enrolled_stage()
    for scope,roles in ROLES.items():
        for role in roles:
            # Refuse existing partial or completed attempt -- no rotate/replay.
            for p in (DIR/(role+".password"),DIR/(role+".pending.json"),DIR/(role+".completed.json")):
                try:p.lstat()
                except FileNotFoundError:pass
                else:raise Refused("credential attempt already exists; owner reconciliation required")
    for scope,roles in ROLES.items():
        for role in roles:
            current=verify_enrolled_stage()
            req(current==stage,"dormant stage changed")
            oid=current["roles"][scope][role]["oid"]
            password,verifier=make_credential()
            marker={"scope":scope,"role":role,"oid":oid,"plan_digest":stage["plan_digest"]}
            # Password persisted first: if crash before marker, no automatic
            # overwrite; if crash after marker, exact identity is recoverable.
            durable(DIR/(role+".password"),(password+"\n").encode("ascii"))
            durable(DIR/(role+".pending.json"),json.dumps(marker,sort_keys=True,separators=(",",":")).encode())
            effect(scope,role,oid,verifier)
            req(verify_enrolled_stage()==stage,"post-assignment role scope differs")
            durable(DIR/(role+".completed.json"),json.dumps(marker,sort_keys=True,separators=(",",":")).encode())
            # Keep pending marker as historical evidence, no destructive cleanup.
    print("DORMANT ROLE CREDENTIALS ASSIGNED; NOLOGIN UNCHANGED")
if __name__=="__main__":
    try:main()
    except (Refused,OSError,ValueError,TypeError,KeyError):
        raise SystemExit("dormant role credential assignment refused; reconcile protected records") from None
