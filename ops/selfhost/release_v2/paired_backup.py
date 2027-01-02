"""Fixed owner-local encrypted paired logical backup and disposable restore.
Local encrypted copies are verified here; this is not off-host durability.

Run only as the registered root backup oneshot, under the supervisor lock
and an independently enforced producer/remote writer fence. No caller
arguments, arbitrary commands, production restores, or credential exports.
"""
from __future__ import annotations
import dataclasses
import fcntl
import hashlib
import json
import os
import pathlib
import pwd
import re
import shutil
import signal
import stat
import subprocess
import tempfile
import time
from database_evidence import (APP,WORLD,SCHEMA,BACKUP,ROOT,DatabaseEvidence,
                               Refused,digest,fields,parse,protected)
from release_supervisor import Intent,_validate_state

BIN=pathlib.Path("/usr/lib/postgresql/17/bin")
RESTORE_ROOT=pathlib.Path("/run/entry-release-restore")
FLAGS=pathlib.Path("/var/lib/entry-release-flags")
ARCHIVES=BACKUP/"paired-archives"
RESTORE_USER="entrybackup-verify"
RESTORE_ROLE="backup_restore"
BASE_ENV={"PATH":"/usr/bin:/bin","LANG":"C","LC_ALL":"C"}
TOOLS={"/usr/bin/pg_dump","/usr/bin/pg_restore","/usr/bin/psql","/usr/bin/age","/usr/bin/age-keygen","/usr/bin/openssl","/usr/sbin/runuser","/usr/bin/stat",str(BIN/"initdb"),str(BIN/"pg_ctl")}
DEADLINE=0.0

def remaining():
    n=DEADLINE-time.monotonic()
    if n<=0: raise Refused("backup time limit reached")
    return n

def run(args,*,env=None,input=None,capture=False):
    """All invocations constructed by this module, not config/caller commands."""
    child=None
    success=False
    try:
        child=subprocess.Popen(args,stdin=subprocess.PIPE if input is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,env=env or BASE_ENV,start_new_session=True)
        output,_=child.communicate(input=input,timeout=remaining())
        if child.returncode or (capture and len(output)>65536):
            raise Refused("backup command failed")
        success=True
        return output
    except (OSError,subprocess.SubprocessError):
        raise Refused("backup command failed") from None
    finally:
        if child is not None and not success:
            # Terminate any surviving descendants in its dedicated process group.
            try:os.killpg(child.pid,signal.SIGKILL)
            except ProcessLookupError:pass
            child.wait()

def pipeline(left,right,*,leftenv=None,rightenv=None,out=subprocess.DEVNULL,source=None):
    procs=[]
    try:
        p=subprocess.Popen(left,stdin=source or subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=leftenv or BASE_ENV,start_new_session=True);procs.append(p)
        q=subprocess.Popen(right,stdin=p.stdout,stdout=out,stderr=subprocess.DEVNULL,env=rightenv or BASE_ENV,start_new_session=True);procs.append(q);p.stdout.close()
        for proc in (q,p):
            if proc.wait(timeout=remaining())!=0:raise Refused("backup pipeline failed")
    except (OSError,subprocess.SubprocessError):
        raise Refused("backup pipeline failed") from None
    finally:
        for proc in procs:
            try: os.killpg(proc.pid,signal.SIGKILL)
            except ProcessLookupError: pass
            proc.wait()

def securedir(path,mode=0o700,create=False):
    if create:
        try:path.mkdir(mode=mode)
        except FileExistsError:pass
    try:
        for p in (path,*path.parents):
            s=p.lstat()
            if not stat.S_ISDIR(s.st_mode) or s.st_uid!=0 or s.st_mode&0o022:
                raise Refused("backup directory not protected")
        if path.stat().st_mode & 0o077 != mode & 0o077:
            raise Refused("backup directory has unexpected permissions")
    except OSError:
        raise Refused("missing backup directory") from None

def toolcheck():
    for path in TOOLS:
        try:
            # Distro alternatives may be root-owned symlinks.
            p=pathlib.Path(path).resolve(strict=True)
            s=p.stat()
            if not stat.S_ISREG(s.st_mode) or s.st_uid!=0 or s.st_mode&0o022 or not s.st_mode&0o111:
                raise Refused("backup tool not owner-protected")
            for parent in p.parents:
                st=parent.stat()
                if st.st_uid!=0 or st.st_mode&0o022:
                    raise Refused("backup tool ancestry not owner-protected")
        except OSError:
            raise Refused("required backup tool unavailable") from None

def read_flag(path):
    for parent in path.parents:
        st=parent.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid!=0 or st.st_mode&0o022:
            raise Refused("unprotected maintenance directory")
    with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW),"rb") as f:
        st=os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_nlink!=1 or st.st_mode&0o022:
            raise Refused("unprotected maintenance flag")
        return f.read(256)

def require_held_lock():
    """Probe the existing canonical root lock; never create or replace it.
    A contended flock is necessary, not proof of the holder's identity."""
    path=pathlib.Path("/etc/entry-release/promoter.lock")
    protected(path,metadata_only=True)
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        st=os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_mode&0o077 or st.st_nlink!=1:
            raise Refused("canonical release lock is not protected")
        try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: return
        else:
            fcntl.flock(fd,fcntl.LOCK_UN)
            raise Refused("canonical release lock is not held")
    finally:
        os.close(fd)

def require_role_fence(intent,generation):
    from database_writer_fence import DatabaseWriterFence
    return DatabaseWriterFence.load().verify_closed(intent,generation)

def authority():
    i=parse(protected(ROOT/"intent.json"))
    fields(i,("attempt","previous","target","artifact"))
    intent=Intent(**i);intent.validate()
    data=parse(protected(BACKUP/"current.json",65536));_validate_state(data)
    plan=parse(protected(ROOT/"plans"/(intent.attempt+".json")))
    generation="owner-"+digest(plan)
    if data["intent"]!=i or data["generation"]!=generation or data["pending"]!="verify_backup" or data["recovery"] or data["recovery_pending"] is not None:
        raise Refused("backup phase not authorized")
    for p in (FLAGS/"external.closed",FLAGS/"publishers.closed",FLAGS/("legacy-"+intent.attempt+".closed")):
        if read_flag(p)!=(generation+"\n").encode():
            raise Refused("backup admission fence absent")
    require_held_lock()
    require_role_fence(intent,generation)
    return intent,generation

def fsyncdir(path):
    fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try: os.fsync(fd)
    finally: os.close(fd)

def durable_file(path,data):
    # Publish only into root-private dir; do not overwrite preexisting receipts.
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,"wb") as f:
        f.write(data);f.flush();os.fsync(f.fileno())

def archive_digest(path):
    with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW),"rb") as f:
        s=os.fstat(f.fileno())
        if not stat.S_ISREG(s.st_mode) or s.st_uid!=0 or s.st_mode&0o077 or s.st_nlink!=1 or s.st_size<=0:
            raise Refused("invalid stored encrypted archive")
        h=hashlib.sha256()
        while chunk:=f.read(1024*1024):
            remaining();h.update(chunk)
        if os.fstat(f.fileno()).st_size!=s.st_size:
            raise Refused("encrypted archive changed")
        return h.hexdigest()

class IsolatedRestore:
    def __init__(self,path):
        self.path=path;self.data=path/"data";self.sock=path/"socket"
        self.started=False
    def r(self,args):
        return ["/usr/sbin/runuser","-u",RESTORE_USER,"--",*args]
    def psql(self,db,sql,*,role=RESTORE_ROLE,capture=False):
        return run(self.r(["/usr/bin/psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1","-h",str(self.sock),"-p","5432","-U",role,"-d",db]),input=sql.encode(),capture=capture)
    def start(self):
        u=pwd.getpwnam(RESTORE_USER)
        if u.pw_uid<100 or u.pw_uid==0 or u.pw_gid==0:
            raise Refused("invalid dedicated restore UID")
        os.chown(self.path,u.pw_uid,u.pw_gid)
        self.sock.mkdir(mode=0o700);os.chown(self.sock,u.pw_uid,u.pw_gid)
        run(self.r([str(BIN/"initdb"),"-D",str(self.data),"--auth-local=peer","--auth-host=reject","--no-locale","--encoding=UTF8"]))
        # Dedicated local peer mapping; administration allowed only on postgres.
        # No TCP listener or remote database connections for the restore.
        for name,body in (
            ("pg_hba.conf",f"local postgres {RESTORE_USER} peer\nlocal evidence_app,evidence_world {RESTORE_ROLE} peer map=entryverify\nlocal all all reject\n"),
            ("pg_ident.conf",f"entryverify {RESTORE_USER} {RESTORE_ROLE}\n"),
        ):
            path=self.data/name
            with os.fdopen(os.open(path,os.O_WRONLY|os.O_TRUNC|os.O_NOFOLLOW),"w") as f:f.write(body)
        self.started=True
        opts=f"-c listen_addresses='' -c unix_socket_directories={self.sock} -c unix_socket_permissions=0700 -c shared_buffers=16MB -c max_connections=10 -c log_min_messages=panic"
        run(self.r([str(BIN/"pg_ctl"),"-D",str(self.data),"-l",str(self.path/"postgres.log"),"-o",opts,"-w","start"]))
        # Separate non-superuser DB owner, no ability to execute host commands.
        for sql in (f"CREATE ROLE {RESTORE_ROLE} LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION;",f"CREATE DATABASE evidence_app OWNER {RESTORE_ROLE};",f"CREATE DATABASE evidence_world OWNER {RESTORE_ROLE};"):
            self.psql("postgres",sql,role=RESTORE_USER)
    def restore(self,archive,key,role):
        db={"app":"evidence_app","world":"evidence_world"}[role]
        pipeline(["/usr/bin/age","--decrypt","-i",str(key),str(archive)],self.r(["/usr/bin/pg_restore","--exit-on-error","--no-owner","--no-acl","--single-transaction","-h",str(self.sock),"-p","5432","-U",RESTORE_ROLE,"-d",db]))
    def observation(self,role,sql):
        db={"app":"evidence_app","world":"evidence_world"}[role]
        result=parse(self.psql(db,"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL search_path=pg_catalog; SET LOCAL statement_timeout='10s'; "+sql+"; COMMIT;",capture=True))
        if type(result) is not dict or result.get("database")!=db or result.get("user")!=RESTORE_ROLE:raise Refused("restore identity mismatch")
        return {k:v for k,v in result.items() if k not in ("database","user","oid")}
    def stop(self):
        if not self.started:
            return
        # Stop the exact disposable cluster, including after a failed start.
        # No live or guessed pid is ever signaled directly. After a failed stop,
        # only an independently confirmed absent daemon may be cleaned up.
        try:
            stop=subprocess.run(self.r([str(BIN/"pg_ctl"),"-D",str(self.data),"-m","immediate","-w","stop"]),env=BASE_ENV,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=25)
            check=subprocess.run(self.r([str(BIN/"pg_ctl"),"-D",str(self.data),"status"]),env=BASE_ENV,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=10)
            if check.returncode!=3 or (self.data/"postmaster.pid").exists():
                raise Refused("disposable restore could not be proven stopped")
            self.started=False
        except (OSError,subprocess.SubprocessError):
            raise Refused("disposable restore could not be stopped") from None

def check_capacity(sizes,*,writing=True):
    fields(sizes,("app","world"))
    if any(type(v) is not int or v<=0 for v in sizes.values()):
        raise Refused("invalid database size evidence")
    # Restore one store at a time. Conservative sizing is a preflight, not
    # a guarantee; tmpfs and tool deadlines remain hard failure boundaries.
    def available(path):
        v=os.statvfs(path)
        return v.f_bavail*v.f_frsize
    required=max(sizes.values())*2+128*1024*1024
    encrypted_required=sum(sizes.values())*2+128*1024*1024
    mem=pathlib.Path("/proc/meminfo").read_text()
    m=re.search(r"^MemAvailable:\s+([0-9]+) kB$",mem,re.MULTILINE)
    if not m or int(m[1])*1024<required or available(RESTORE_ROOT)<required or (writing and available(ARCHIVES)<encrypted_required):
        raise Refused("insufficient memory, tmpfs or encrypted backup capacity")

def generate():
    global DEADLINE
    DEADLINE=time.monotonic()+830
    os.umask(0o077)
    if os.geteuid()!=0:raise Refused("backup requires enrolled root operator")
    toolcheck()
    intent,generation=authority()
    db=DatabaseEvidence.load()
    from database_writer_fence import DatabaseWriterFence
    fence=DatabaseWriterFence.load()
    fence.verify_closed(intent,generation)
    db.writer_exclusion(intent,generation)
    disposition=db.disposition(intent,generation);schema=db.verify_schema(intent,generation,migrated=False)
    owner=protected(ROOT/"backup-age-recipient",256).decode().strip()
    if not re.fullmatch(r"age1[0-9a-z]{58}",owner):raise Refused("invalid owner age recipient")
    protected(ROOT/"backup-signing.key",metadata_only=True)
    protected(ROOT/"backup-verifier.pub",metadata_only=True)
    securedir(ARCHIVES,create=True)
    securedir(RESTORE_ROOT,mode=0o711)
    if run(["/usr/bin/stat","-f","-c","%T",str(RESTORE_ROOT)],capture=True).strip()!=b"tmpfs":
        raise Refused("disposable restore scratch must be tmpfs")
    for receipt_path in (BACKUP/"paired-backup.json",BACKUP/"paired-backup.sig"):
        try: receipt_path.lstat()
        except FileNotFoundError: pass
        else: raise Refused("previous backup receipt requires owner reconciliation")
    sizes=db.database_sizes(intent,generation)
    check_capacity(sizes)
    archive_dir=ARCHIVES/intent.attempt
    # Any incomplete prior attempt is retained and cannot be blindly replayed.
    archive_dir.mkdir(mode=0o700,exist_ok=False)
    fsyncdir(ARCHIVES)
    with tempfile.TemporaryDirectory(prefix=".verify-key-",dir=RESTORE_ROOT) as secret_dir:
        key=pathlib.Path(secret_dir)/"key"
        run(["/usr/bin/age-keygen","-o",str(key)])
        ephemeral=run(["/usr/bin/age-keygen","-y",str(key)],capture=True).decode().strip()
        if not re.fullmatch(r"age1[0-9a-z]{58}",ephemeral) or ephemeral==owner:raise Refused("invalid verification recipient")
        env={**BASE_ENV,"PGSERVICEFILE":str(ROOT/"db-services.conf"),"PGCONNECT_TIMEOUT":"10","PGOPTIONS":"-c default_transaction_read_only=on -c lock_timeout=3000"}
        hashes={}
        for role in ("app","world"):
            fence.verify_closed(intent,generation)
            path=archive_dir/(role+".dump.age")
            with os.fdopen(os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600),"wb") as f:
                pipeline(["/usr/bin/pg_dump","--format=custom","--dbname=service="+role],["/usr/bin/age","-r",owner,"-r",ephemeral],leftenv=env,out=f)
                f.flush();os.fsync(f.fileno())
            hashes[role]=archive_digest(path)
        fsyncdir(archive_dir)
        restored={}
        restored_schema=None
        for role,query in (("app",APP),("world",WORLD)):
            fence.verify_closed(intent,generation)
            check_capacity(sizes,writing=False)
            scratch=pathlib.Path(tempfile.mkdtemp(prefix="verify-",dir=RESTORE_ROOT))
            restore=IsolatedRestore(scratch)
            try:
                restore.start()
                restore.restore(archive_dir/(role+".dump.age"),key,role)
                if archive_digest(archive_dir/(role+".dump.age"))!=hashes[role]:
                    raise Refused("stored archive changed during restore")
                restored[role]=restore.observation(role,query)
                if role=="app":
                    restored_schema=restore.observation("app",SCHEMA)
                if restored[role]!=disposition[role] or (role=="app" and restored_schema!=schema):
                    raise Refused("paired restore differs from source disposition")
            finally:
                restore.stop()
                shutil.rmtree(scratch)
    if authority()!=(intent,generation):raise Refused("backup authority changed")
    fence.verify_closed(intent,generation)
    db.writer_exclusion(intent,generation)
    if db.disposition(intent,generation)!=disposition or db.verify_schema(intent,generation,migrated=False)!=schema:
        raise Refused("source changed during paired backup")
    receipt={"intent":dataclasses.asdict(intent),"generation":generation,"observed_at":int(time.time()),
             "disposition_digest":digest(disposition),"pre_schema_digest":digest(schema),
             "app_backup":hashes["app"],"world_backup":hashes["world"],
             "paired_restore_digest":digest({"restore":restored,"schema":restored_schema,"archives":hashes})}
    raw=json.dumps(receipt,sort_keys=True,separators=(",",":")).encode()
    sig=run(["/usr/bin/openssl","dgst","-sha256","-sign",str(ROOT/"backup-signing.key")],input=raw,capture=True)
    # Never replace another attempt's receipt. Enrolled controller must archive
    # prior terminal receipt pair before next generation.
    durable_file(BACKUP/"paired-backup.json",raw)
    durable_file(BACKUP/"paired-backup.sig",sig)
    fsyncdir(BACKUP)
    db.backup(intent,generation)
    fence.verify_closed(intent,generation)

if __name__=="__main__":
    try:generate()
    except (Refused,OSError,ValueError,TypeError,KeyError):
        raise SystemExit("paired backup refused; operator reconciliation required") from None
