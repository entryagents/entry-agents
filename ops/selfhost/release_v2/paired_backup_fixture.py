"""Native local-only pg_dump/age/pg_restore conformance; synthetic data only.

Root-run only from reviewed immutable files. No actual operator enrollment,
service file, credential, backup directory, or network endpoint is read.
"""
from __future__ import annotations
import os
import pathlib
import pwd
import re
import shutil
import sys
import tempfile
import time
import paired_backup as p

SYNTHETIC_SQL="""CREATE TABLE conformance_records (
  id integer PRIMARY KEY, message text NOT NULL, payload jsonb NOT NULL
); INSERT INTO conformance_records VALUES
(1,'synthetic one','{"flag": true}'),(2,'synthetic two','{"flag": false}');"""
SYNTHETIC_OBSERVE="""SELECT jsonb_build_object('database',current_database(),
'user',current_user,'oid',(SELECT oid FROM pg_database WHERE datname=current_database()),
'rows',(SELECT count(*) FROM public.conformance_records),
'digest',(SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(id,message,payload) ORDER BY id)::text,'UTF8')),'hex') FROM public.conformance_records))"""
def main():
    if os.geteuid()!=0:raise p.Refused("fixture requires root for isolated local test")
    os.umask(0o077)
    p.DEADLINE=time.monotonic()+180
    p.toolcheck()
    # Require the dedicated, independently owner-enrolled restore UID.
    # Never reuse a production or shared nobody service identity.
    try:pwd.getpwnam(p.RESTORE_USER)
    except KeyError:raise p.Refused("dedicated restore UID not enrolled") from None
    if p.run(["/usr/bin/stat","-f","-c","%T","/run"],capture=True).strip()!=b"tmpfs":
        raise p.Refused("fixture requires tmpfs /run")
    root=pathlib.Path(tempfile.mkdtemp(prefix="entry-backup-fixture-",dir="/run"))
    # Source and target dirs each have dedicated UID ownership but root-only
    # parent except traversal; no ambient sharing or TCP.
    root.chmod(0o711)
    source_dir=pathlib.Path(tempfile.mkdtemp(prefix="source-",dir=root))
    restored_dir=pathlib.Path(tempfile.mkdtemp(prefix="restored-",dir=root))
    secret=root/"private";secret.mkdir(mode=0o700)
    source=p.IsolatedRestore(source_dir);target=p.IsolatedRestore(restored_dir)
    hashes={}
    try:
        source.start();target.start()
        owner_key=secret/"owner-fixture";verify_key=secret/"verify-fixture"
        for key in (owner_key,verify_key):p.run(["/usr/bin/age-keygen","-o",str(key)])
        owner=p.run(["/usr/bin/age-keygen","-y",str(owner_key)],capture=True).decode().strip()
        verifier=p.run(["/usr/bin/age-keygen","-y",str(verify_key)],capture=True).decode().strip()
        if owner==verifier or any(not re.fullmatch(r"age1[0-9a-z]{58}",x) for x in (owner,verifier)):raise p.Refused("fixture recipient invalid")
        for role in ("app","world"):
            db={"app":"evidence_app","world":"evidence_world"}[role]
            source.psql(db,SYNTHETIC_SQL)
            if role=="world":
                source.psql(db,"UPDATE conformance_records SET message='synthetic World' WHERE id=2;")
            expected=source.observation(role,SYNTHETIC_OBSERVE)
            if expected["rows"]!=2:raise p.Refused("fixture source row count wrong")
            archive=secret/(role+".dump.age")
            with os.fdopen(os.open(archive,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600),"wb") as output:
                # Socket path comes only from our newly created source cluster.
                p.pipeline(source.r(["/usr/bin/pg_dump","--format=custom","-h",str(source.sock),"-p","5432","-U",p.RESTORE_ROLE,"-d",db]),["/usr/bin/age","-r",owner,"-r",verifier],out=output)
                output.flush();os.fsync(output.fileno())
            hashes[role]=p.archive_digest(archive)
            target.restore(archive,verify_key,role)
            actual=target.observation(role,SYNTHETIC_OBSERVE)
            if actual!=expected or p.archive_digest(archive)!=hashes[role]:
                raise p.Refused("native restore differs from source")
            # Independent owner recipient can likewise decrypt exact stored
            # archive; pg_restore --list validates archive table of contents.
            p.pipeline(["/usr/bin/age","--decrypt","-i",str(owner_key),str(archive)],["/usr/bin/pg_restore","--list"])
        if hashes["app"]==hashes["world"]:raise p.Refused("distinct fixture archives unexpectedly equal")
        # Actual ciphertext corruption must cause non-zero age pipeline exit.
        corrupted=secret/"corrupt.dump.age"
        data=(secret/"app.dump.age").read_bytes()
        p.durable_file(corrupted,data[:-1])
        try:
            p.pipeline(["/usr/bin/age","--decrypt","-i",str(verify_key),str(corrupted)],["/bin/cat"])
        except p.Refused:pass
        else:raise p.Refused("truncated encrypted archive did not fail")
    finally:
        # Stop both exact disposable clusters prior to removing tmpfs tree.
        failure=None
        for restore in (target,source):
            try:restore.stop()
            except p.Refused as error:failure=error
        if failure:raise failure
        shutil.rmtree(root)
    print("PAIRED_BACKUP_NATIVE_FIXTURE_PASS app_rows=2 world_rows=2 owner_recipient=verified tamper=refused cleanup=complete")

if __name__=="__main__":
    try:main()
    except (p.Refused,OSError,ValueError,KeyError,TypeError):
        raise SystemExit("native paired backup fixture refused") from None
