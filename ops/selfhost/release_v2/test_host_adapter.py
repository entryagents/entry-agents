import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from dataclasses import asdict

from release_supervisor import CONTRACT_VERSION, Intent, Refused
import host_adapter
from host_adapter import LocalHostAdapter, _execute_hook

class HookTransportTest(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.path = Path(d.name) / "fixture-hook"

    def hook(self, body):
        self.path.write_text("#!/usr/bin/python3\n" + body)
        self.path.chmod(0o700)
        return self.path

    def test_clean_process_environment(self):
        h = self.hook(
            "import os,json,sys\n"
            "data=json.load(sys.stdin)\n"
            "print(json.dumps({'input':data,'secrets': 'ENTRY_TEST_SECRET' in os.environ, 'method':sys.argv[1]}))\n"
        )
        os.environ["ENTRY_TEST_SECRET"] = "fixture-only"
        try:
            self.assertEqual(_execute_hook(h,"generation",{"test":"hello"},2),
                             {"input":{"test":"hello"},"secrets":False,"method":"generation"})
        finally:
            del os.environ["ENTRY_TEST_SECRET"]

    def test_hook_contract_version_required(self):
        intent = Intent("fixture", "1"*40, "2"*40, "3"*64)
        old = {"method": "generation", "intent": asdict(intent),
               "generation": "g1", "step": None, "rolled_back": None,
               "result": "verified"}
        with patch.object(host_adapter, "protected_path"):
            for version in (None, 1, "2", True, 2.0, CONTRACT_VERSION):
                with self.subTest(version=version):
                    response = {**old}
                    if version is not None:
                        response["contract_version"] = version
                    with patch.object(host_adapter, "_execute_hook", return_value=response) as run:
                        if type(version) is int and version == CONTRACT_VERSION:
                            self.assertEqual(LocalHostAdapter().acquire_generation(intent), "g1")
                        else:
                            with self.assertRaisesRegex(Refused, "hook contract mismatch"):
                                LocalHostAdapter().acquire_generation(intent)
                        request = run.call_args.args[2]
                        self.assertEqual(request["contract_version"], CONTRACT_VERSION)

    def test_excess_response(self):
        h = self.hook("import sys\nsys.stdin.read()\nprint('x'*40000)\n")
        with self.assertRaisesRegex(Refused,"exceeds limit"):
            _execute_hook(h,"observe",{},2)

    def test_invalid_duplicate_response(self):
        h = self.hook("import sys\nsys.stdin.read()\nprint('{\\\"x\\\":1,\\\"x\\\":2}')\n")
        with self.assertRaisesRegex(Refused,"malformed"):
            _execute_hook(h,"observe",{},2)

    def test_timeout(self):
        h = self.hook("import time,sys\nsys.stdin.read()\ntime.sleep(5)\n")
        with self.assertRaisesRegex(Refused,"deadline"):
            _execute_hook(h,"apply",{},0.2)

    def test_timeout_kills_group_even_after_leader_exit(self):
        import time
        marker = self.path.with_suffix(".survived")
        h = self.hook(
            "import os,sys,time,pathlib\n"
            "sys.stdin.read()\n"
            "if os.fork(): os._exit(0)\n"
            "time.sleep(0.45)\n"
            f"pathlib.Path({str(marker)!r}).write_text('survived')\n"
        )
        with self.assertRaisesRegex(Refused,"deadline"):
            _execute_hook(h,"apply",{},0.12)
        time.sleep(0.5)
        self.assertFalse(marker.exists())

    def test_successful_exit_kills_unmanaged_same_group_child(self):
        import time
        marker = self.path.with_suffix(".escaped")
        h = self.hook(
            "import os,sys,time,pathlib\n"
            "sys.stdin.read()\n"
            "if os.fork(): print('{}',flush=True); os._exit(0)\n"
            "os.close(0); os.close(1)\n"
            "time.sleep(0.45)\n"
            f"pathlib.Path({str(marker)!r}).write_text('escaped')\n"
        )
        self.assertEqual(_execute_hook(h,"apply",{},2),{})
        time.sleep(0.5)
        self.assertFalse(marker.exists())

    def test_nonzero_exit(self):
        h = self.hook("import sys\nsys.stdin.read()\nsys.exit(2)\n")
        with self.assertRaises(Refused):
            _execute_hook(h,"apply",{},2)

if __name__ == "__main__":
    unittest.main()
