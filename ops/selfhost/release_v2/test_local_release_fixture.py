"""End-to-end local hook transport and on-disk synthetic database effects.

The fixture is deliberately not a production adapter: it has no provider,
GitHub, systemd or credential integration. The trusted path check is replaced
only in the test process so the real LocalHostAdapter transport can invoke a
private fixture executable.
"""
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import host_adapter
from release_supervisor import Intent, Journal, Supervisor, Refused

INTENT = Intent("integration-fixture", "1"*40, "2"*40, "3"*64)

HOOK_SOURCE = '''
import hashlib,json,sys,sqlite3
from pathlib import Path
root=Path(__file__).parent
req=json.load(sys.stdin)
method=sys.argv[1]
step=req["step"]
resp={"method":method,**req,"result":"verified"}
if method=="generation":
    resp["generation"]="fixture-0001"
elif method=="apply":
    if step=="verify_backup":
        with sqlite3.connect(root/"data.sqlite") as source, sqlite3.connect(root/"backup.sqlite") as dest:
            source.backup(dest)
    if step=="migrate":
        with sqlite3.connect(root/"data.sqlite") as db:
            db.execute("ALTER TABLE sample ADD COLUMN new_value TEXT")
            db.execute("INSERT INTO migration_log VALUES (1)")
    if step=="verify_schema":
        with sqlite3.connect(root/"data.sqlite") as db:
            assert db.execute("SELECT value,new_value FROM sample").fetchall()==[("old",None)]
            assert db.execute("SELECT count(*) FROM migration_log").fetchone()==(1,)
    (root/("effect-"+step)).write_text(req["intent"]["attempt"])
    resp["result"]="returned"
elif method=="observe":
    applied=(root/("effect-"+step)).is_file()
    resp["result"]="complete" if applied else "not-applied"
    resp["evidence"]=hashlib.sha256(step.encode()).hexdigest()
if (root/"mismatch").exists():
    resp["intent"]["target"]="9"*40
print(json.dumps(resp))
'''

class LocalFixtureTest(unittest.TestCase):
    def test_transport_and_database_fixture(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            hook=root/"hook"
            hook.write_text("#!/usr/bin/python3\n"+HOOK_SOURCE)
            hook.chmod(0o700)
            with sqlite3.connect(root/"data.sqlite") as db:
                db.execute("CREATE TABLE sample(value TEXT)")
                db.execute("INSERT INTO sample VALUES ('old')")
                db.execute("CREATE TABLE migration_log(version INTEGER PRIMARY KEY)")
            with patch.object(host_adapter,"HOOK",hook), patch.object(host_adapter,"protected_path"):
                supervisor=Supervisor(Journal(root),host_adapter.LocalHostAdapter())
                self.assertEqual(supervisor.run(INTENT),"confirmed")
                self.assertEqual(supervisor.run(INTENT),"confirmed")
                with sqlite3.connect(root/"data.sqlite") as db:
                    self.assertEqual(db.execute("SELECT value,new_value FROM sample").fetchall(),[("old",None)])
                    self.assertEqual(db.execute("SELECT version FROM migration_log").fetchall(),[(1,)])
                with sqlite3.connect(root/"backup.sqlite") as db:
                    self.assertEqual(db.execute("SELECT value FROM sample").fetchall(),[("old",)])
                    self.assertEqual(db.execute("SELECT count(*) FROM migration_log").fetchone(),(0,))
                (root/"mismatch").touch()
                with self.assertRaises(Refused):
                    supervisor.run(INTENT)
                with sqlite3.connect(root/"data.sqlite") as db:
                    self.assertEqual(db.execute("SELECT count(*) FROM migration_log").fetchone(),(1,))

if __name__=="__main__":
    unittest.main()
