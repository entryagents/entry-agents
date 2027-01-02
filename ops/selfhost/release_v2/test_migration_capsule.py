from pathlib import Path
import hashlib
import io
import json
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from migration_capsule import (
    PACKAGES, SOURCE, Refused, archive, capsule_files,
)

SHA = 'a' * 40


class MigrationCapsuleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.release = Path(self.tmp.name) / 'release'
        self.db = self.release / 'apps/web/lib/db'
        self.db.mkdir(parents=True)
        (self.release / 'RELEASE_SHA').write_text(SHA + '\n')
        for file in SOURCE:
            (self.db / file).write_text('// synthetic migration input\n')
        (self.db / 'migrations/meta').mkdir(parents=True)
        (self.db / 'migrations/0000_fixture.sql').write_text('select 1;')
        (self.db / 'migrations/0001_unlisted.sql').write_text('select 2;')
        self.journal = self.db / 'migrations/meta/_journal.json'
        self.journal.write_text(json.dumps({'entries': [{'idx': 0, 'tag': '0000_fixture'}]}))
        (self.release / 'apps/web/.env.example').write_text('not included')
        (self.release / 'apps/web/node_modules').mkdir()
        self.package_roots = {}
        for name, version in PACKAGES.items():
            root = self.release / f'node_modules/.pnpm/{name}@{version}/node_modules/{name}'
            root.mkdir(parents=True)
            (root / 'package.json').write_text(json.dumps({'name': name, 'version': version}))
            (root / 'index.js').write_text('export const fixture = true;')
            (root / 'index.js.map').write_text('exclude map')
            (self.release / 'apps/web/node_modules' / name).symlink_to(root, target_is_directory=True)
            self.package_roots[name] = root

    def test_exact_allowlist_manifest_and_deterministic_archive(self):
        files = capsule_files(self.release, SHA)
        self.assertIn('lib/db/migrations/0000_fixture.sql', files)
        self.assertFalse(any('unlisted' in n or '.env' in n or n.endswith('.map') for n in files))
        packed, manifest = archive(files, SHA)
        self.assertEqual(archive(files, SHA), (packed, manifest))
        data = json.loads(manifest)
        self.assertEqual(data['release_sha'], SHA)
        with tarfile.open(fileobj=io.BytesIO(packed)) as reader:
            for item in reader.getmembers():
                self.assertEqual((item.uid, item.gid), (0, 984))
                if item.isdir():
                    self.assertEqual(item.mode, 0o550)
                else:
                    self.assertTrue(item.isfile())
                    self.assertEqual(item.mode, 0o440)
                    content = reader.extractfile(item).read()
                    if item.name != 'CAPSULE_MANIFEST.json':
                        self.assertEqual(content, files[item.name])
                        self.assertEqual(hashlib.sha256(content).hexdigest(), data['files'][item.name]['sha256'])

    def test_wrong_marker_and_unsafe_archive_member_refused(self):
        with self.assertRaises(Refused): capsule_files(self.release, 'b' * 40)
        with self.assertRaises(Refused): archive({'../escape': b'bad'}, SHA)
        with self.assertRaises(Refused): archive({'CAPSULE_MANIFEST.json': b'bad'}, SHA)

    def test_dependency_identity_and_external_subtree_refused(self):
        root = self.package_roots['postgres']
        (root / 'package.json').write_text(json.dumps({'name': 'postgres', 'version': 'wrong'}))
        with self.assertRaises(Refused): capsule_files(self.release, SHA)
        (root / 'package.json').write_text(json.dumps({'name': 'postgres', 'version': PACKAGES['postgres']}))
        (root / 'external.js').symlink_to(Path(self.tmp.name) / 'fixture-outside')
        with self.assertRaises(Refused): capsule_files(self.release, SHA)

    def test_unscannable_package_subtree_and_size_bound_refused(self):
        def failed_walk(_root, *, followlinks, onerror):
            self.assertFalse(followlinks)
            onerror(PermissionError("fixture scan denied"))
            yield  # unreachable generator ensures walk error is surfaced
        with patch("migration_capsule.os.walk", failed_walk):
            with self.assertRaises(Refused): capsule_files(self.release, SHA)
        with patch("migration_capsule.MAX_TOTAL", 40):
            with self.assertRaises(Refused): capsule_files(self.release, SHA)

    def test_malformed_journal_tag_refused(self):
        self.journal.write_text(json.dumps({'entries': [{'idx': 0, 'tag': '../outside'}]}))
        with self.assertRaises(Refused): capsule_files(self.release, SHA)
