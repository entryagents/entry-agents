import dataclasses
import json
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from database_evidence import DatabaseEvidence, Refused, digest, parse
from release_supervisor import Intent

INTENT=Intent("test-attempt","a"*40,"b"*40,"c"*64)
CONFIG={"app":{"database":"app","user":"reader","oid":123},"world":{"database":"world","user":"reader","oid":124},
"pre":{"rows":120,"journal_digest":"d"*64,"catalog_digest":"e"*64,"migration_0119":0,"migration_0119_conflicts":0},
"post":{"rows":121,"journal_digest":"f"*64,"catalog_digest":"1"*64,"migration_0119":1,"migration_0119_conflicts":0},"rollback_schema":"pre"}
class Tests(unittest.TestCase):
    def test_duplicate_json(self):
        with self.assertRaises(Refused):parse(b'{"a":1,"a":2}')
    def test_schema_drift(self):
        d=DatabaseEvidence(CONFIG)
        with patch.object(d,"_query",return_value=CONFIG["post"]):
            self.assertEqual(d.verify_schema(INTENT,"gen",migrated=True),CONFIG["post"])
            with self.assertRaises(Refused):d.recovery_compatible(INTENT,"gen")
    def test_writer_exclusion(self):
        d=DatabaseEvidence(CONFIG)
        with patch.object(d,"_query",return_value={"stats_visible":True,"other_client_sessions":0}):
            d.writer_exclusion(INTENT,"gen")
        for bad in ({"stats_visible":False,"other_client_sessions":0},{"stats_visible":True,"other_client_sessions":1}):
            with patch.object(d,"_query",return_value=bad),self.assertRaises(Refused):
                d.writer_exclusion(INTENT,"gen")
    def test_signed_receipt_and_wrong_generation(self):
        d=DatabaseEvidence(CONFIG); disposition={"fixture":"disposition"}
        receipt={"intent":dataclasses.asdict(INTENT),"generation":"gen","observed_at":int(time.time()),
        "disposition_digest":digest(disposition),"pre_schema_digest":digest(CONFIG["pre"]),
        "app_backup":"a"*64,"world_backup":"b"*64,"paired_restore_digest":"c"*64}
        with tempfile.TemporaryDirectory() as tmp:
            key=Path(tmp)/"key";pub=Path(tmp)/"pub"
            subprocess.run(["/usr/bin/openssl","genpkey","-algorithm","RSA","-pkeyopt","rsa_keygen_bits:2048","-out",str(key)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True)
            subprocess.run(["/usr/bin/openssl","pkey","-in",str(key),"-pubout","-out",str(pub)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True)
            raw=json.dumps(receipt).encode()
            sig=subprocess.run(["/usr/bin/openssl","dgst","-sha256","-sign",str(key)],input=raw,stdout=subprocess.PIPE,check=True).stdout
            data={"paired-backup.json":raw,"paired-backup.sig":sig,"backup-verifier.pub":pub.read_bytes()}
            with patch("database_evidence.protected",side_effect=lambda path,*a,**k:data[path.name]),patch.object(d,"disposition",return_value=disposition),patch.object(d,"verify_schema",return_value=CONFIG["pre"]),patch.object(d,"_stored_archive_digest",side_effect=lambda i,r:{"app":"a"*64,"world":"b"*64}[r]):
                self.assertEqual(d.backup(INTENT,"gen")["app_backup"],"a"*64)
                self.assertEqual(d.backup(INTENT,"gen",migrated=True)["app_backup"],"a"*64)
                with patch.object(d,"_stored_archive_digest",return_value="0"*64),self.assertRaises(Refused):d.backup(INTENT,"gen")
                with self.assertRaises(Refused):d.backup(INTENT,"wrong")
                data["paired-backup.json"]=raw+b" "
                with self.assertRaises(Refused):d.backup(INTENT,"gen")
if __name__=="__main__":unittest.main()
