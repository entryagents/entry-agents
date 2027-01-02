import dataclasses
import json
import pathlib
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch
import paired_backup as p
from release_supervisor import Intent, Refused, STEPS

class Tests(unittest.TestCase):
    def setUp(self):p.DEADLINE=time.monotonic()+15
    def test_hash_and_durability(self):
        with tempfile.TemporaryDirectory() as d:
            path=pathlib.Path(d)/"file"
            p.durable_file(path,b"synthetic")
            self.assertEqual(path.read_bytes(),b"synthetic")
            with self.assertRaises(FileExistsError):p.durable_file(path,b"replace")
            p.fsyncdir(path.parent)
    def test_pipeline_refuses_bad_component(self):
        with self.assertRaises(Refused):
            p.pipeline(["/bin/false"],["/bin/cat"])
        with self.assertRaises(Refused):
            p.pipeline(["/bin/true"],["/bin/false"])
        p.pipeline(["/bin/true"],["/bin/cat"])
    def test_authority_exact_generation(self):
        i=Intent("fixture-attempt","a"*40,"b"*40,"c"*64); plan={"fixture":"plan"}
        gen="owner-"+p.digest(plan)
        st={"contract_version":2,"intent":dataclasses.asdict(i),"generation":gen,"confirmed":[{"step":name,"evidence":"d"*64} for name in STEPS[:STEPS.index("verify_backup")]],"pending":"verify_backup","recovery":[],"recovery_pending":None}
        data={"intent.json":dataclasses.asdict(i),"current.json":st,"fixture-attempt.json":plan}
        with patch.object(p,"protected",side_effect=lambda path,*a,**kw:json.dumps(data[path.name]).encode()),patch.object(p,"read_flag",return_value=(gen+"\n").encode()),patch.object(p,"require_held_lock"),patch.object(p,"require_role_fence"):
            self.assertEqual(p.authority(),(i,gen))
            st["generation"]="owner-"+"e"*64
            with self.assertRaises(Refused):p.authority()
            st["generation"]=gen
            with patch.object(p,"read_flag",return_value=b"wrong\n"),self.assertRaises(Refused):p.authority()
    def test_unavailable_tools_refusal(self):
        # This local executor has no pg_dump/age/system tools. Reject incomplete
        # tooling; do not silently substitute a simulated production backup.
        with patch.object(p,"TOOLS",{"__missing_backup_tool__"}),self.assertRaises(Refused):p.toolcheck()
if __name__=="__main__":unittest.main()
