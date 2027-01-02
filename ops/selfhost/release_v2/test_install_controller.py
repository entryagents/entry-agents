import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import install_controller as c

class InstallTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.source = self.base / "incoming"
        self.source.mkdir(mode=0o700)
        self.root = self.base / "release-v2" / "operator"
        files = {}
        for name in c.REQUIRED:
            raw = b"# independently reviewed mock source\n"
            (self.source / name).write_bytes(raw)
            files[name] = hashlib.sha256(raw).hexdigest()
        self.doc = {"version": 1, "files": files}
        self.approved = self.write_manifest()

    def tearDown(self):
        # Installed fixture directory is intentionally not writable.
        if self.root.exists():
            for d in self.root.iterdir():
                if d.is_dir(): d.chmod(0o700)
        self.tmp.cleanup()

    def write_manifest(self, raw=None):
        raw = raw if raw is not None else json.dumps(self.doc, sort_keys=True).encode()
        (self.source / c.MANIFEST).write_bytes(raw)
        return hashlib.sha256(raw).hexdigest()

    def install(self, sha=None):
        return c.install(self.source, sha or self.approved, owner=os.geteuid(),
                         root=self.root, boundary=self.base)

    def test_install_and_idempotence(self):
        d = self.install()
        self.assertEqual(self.install(), d)
        self.assertEqual(d.name, self.approved)
        self.assertEqual(set(x.name for x in d.iterdir()), c.REQUIRED | {c.MANIFEST})
        self.assertEqual(d.stat().st_mode & 0o777, 0o500)
        self.assertTrue(all(f.stat().st_mode & 0o777 == 0o400 for f in d.iterdir()))

    def test_tampered_content_no_destination(self):
        (self.source / "owner_host_controller.py").write_text("tampered")
        with self.assertRaises(c.Refused): self.install()
        self.assertFalse(self.root.exists())

    def test_wrong_manifest_digest(self):
        with self.assertRaises(c.Refused): self.install("1"*64)
        self.assertFalse(self.root.exists())

    def test_missing_module(self):
        del self.doc["files"]["migration_capsule.py"]
        (self.source / "migration_capsule.py").unlink()
        with self.assertRaises(c.Refused): self.install(self.write_manifest())
        self.assertFalse(self.root.exists())

    def test_extra_file(self):
        (self.source / "extra.py").write_text("ignored?")
        with self.assertRaises(c.Refused): self.install()
        self.assertFalse(self.root.exists())

    def test_traversal_refused(self):
        self.doc["files"]["../escape.py"] = "0"*64
        with self.assertRaises(c.Refused): self.install(self.write_manifest())

    def test_duplicate_manifest_key(self):
        raw = b'{"version":1,"version":1,"files":{}}'
        with self.assertRaises(c.Refused): self.install(self.write_manifest(raw))

    def test_source_symlink(self):
        p = self.source / "owner_host_controller.py"
        p.unlink()
        p.symlink_to(self.source / "host_adapter.py")
        with self.assertRaises(OSError): self.install()
        self.assertFalse(self.root.exists())

    def test_hardlink_refused(self):
        p = self.source / "owner_host_controller.py"
        os.link(p, self.base / "aliased.py")
        with self.assertRaises(c.Refused): self.install()

    def test_preexisting_destination_not_replaced(self):
        d = self.install()
        d.chmod(0o700)
        (d / "owner_host_controller.py").chmod(0o600)
        (d / "owner_host_controller.py").write_text("altered")
        with self.assertRaises(c.Refused): self.install()
        self.assertEqual((d / "owner_host_controller.py").read_text(), "altered")

    def test_midstage_failure_not_published(self):
        actual = c.write_file
        calls = 0
        def fail(path, data):
            nonlocal calls
            calls += 1
            if calls == 2: raise OSError("simulated disk failure")
            actual(path, data)
        with patch.object(c, "write_file", fail):
            with self.assertRaises(OSError): self.install()
        self.assertFalse((self.root / self.approved).exists())
        self.assertEqual(list(self.root.glob(".stage-*")), [])
        self.assertTrue(self.install().exists())

if __name__ == "__main__":
    unittest.main()
