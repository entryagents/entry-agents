#!/usr/bin/env python3
import hashlib
import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
import tarfile

SPEC = importlib.util.spec_from_file_location("release", Path(__file__).with_name("verify-release-artifact.py"))
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)
SHA = "a" * 40
IDENTITY = "entry-" + SHA


def add(tar, name, contents=b"", kind=tarfile.REGTYPE, link="", mode=0o644):
    info = tarfile.TarInfo(name)
    info.type = kind
    info.linkname = link
    info.mode = mode
    info.size = len(contents)
    tar.addfile(info, io.BytesIO(contents))


class ReleaseArtifactTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "release.tar.gz"

    def tearDown(self):
        self.tmp.cleanup()

    def fixture(self, extras=(), sha=SHA, build=IDENTITY, deployment=IDENTITY):
        with tarfile.open(self.path, "w:gz") as tar:
            add(tar, "RELEASE_SHA", sha.encode())
            add(tar, "apps/web/.next/BUILD_ID", build.encode())
            add(tar, "apps/web/.next/required-server-files.json",
                json.dumps({"config": {"deploymentId": deployment}}).encode())
            for args in extras:
                add(tar, *args)
        return hashlib.sha256(self.path.read_bytes()).hexdigest()

    def reject(self, extras=(), **identity):
        digest = self.fixture(extras, **identity)
        with self.assertRaises(ValueError):
            release.verify(self.path, SHA, digest)

    def test_verified_identity_and_relative_pnpm_link(self):
        digest = self.fixture([
            ("packages/agent/index.js", b"agent"),
            ("apps/web/node_modules/agent", b"", tarfile.SYMTYPE, "../../../packages/agent"),
            ("copy", b"", tarfile.LNKTYPE, "packages/agent/index.js"),
        ])
        self.assertEqual(release.verify(self.path, SHA, digest)["deployment_id"], IDENTITY)

    def test_digest_mismatch(self):
        self.fixture()
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            release.verify(self.path, SHA, "b" * 64)

    def test_identity_mismatches(self):
        for field in ("sha", "build", "deployment"):
            with self.subTest(field=field):
                self.reject(**{field: "wrong"})

    def test_invalid_paths(self):
        for name in ("/abs", "../outside", "x/../../outside", "x/../inside", "x\\y", ".git/config", ".env", "apps/web/.env.local", "./RELEASE_SHA"):
            with self.subTest(name=name):
                self.reject([(name, b"bad")])

    def test_invalid_member_types_and_modes(self):
        for kind in (tarfile.CHRTYPE, tarfile.BLKTYPE, tarfile.FIFOTYPE):
            with self.subTest(kind=kind):
                self.reject([("special", b"", kind)])
        self.reject([("privileged", b"data", tarfile.REGTYPE, "", 0o4755)])

    def test_unsafe_links(self):
        fixtures = [
            [("link", b"", tarfile.SYMTYPE, "../outside")],
            [("link", b"", tarfile.SYMTYPE, "/etc/passwd")],
            [("link", b"", tarfile.LNKTYPE, "missing")],
            [("link", b"", tarfile.SYMTYPE, "other"), ("other", b"", tarfile.SYMTYPE, "link")],
            [("link", b"", tarfile.SYMTYPE, "inside"), ("link/child", b"bad")],
            [("link", b"", tarfile.SYMTYPE, "inside"), ("hard", b"", tarfile.LNKTYPE, "link")],
            [("a/b", b"", tarfile.SYMTYPE, ".."), ("link", b"", tarfile.SYMTYPE, "a/b/../outside")],
        ]
        for extras in fixtures:
            with self.subTest(extras=extras):
                self.reject(extras)

    def test_limits(self):
        digest = self.fixture([("large", b"x" * 1024)])
        with self.assertRaisesRegex(ValueError, "member limit"):
            release.verify(self.path, SHA, digest, max_members=3)
        with self.assertRaisesRegex(ValueError, "size limit"):
            release.verify(self.path, SHA, digest, max_bytes=1024)

if __name__ == "__main__":
    unittest.main()
