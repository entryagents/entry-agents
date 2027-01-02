"""Content-only migration capsule from an independently registered staged release.

No install, secret read, migration, service command, or ownership change.
Output is a deterministic archive with regular files only; a separately
trusted owner installer must verify the sealed source and resulting manifest,
then install into a dedicated migration-only directory (root:984 dirs 0550,
files 0440). Never widen application-tree permissions.
"""
from __future__ import annotations
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import tarfile

SHA = re.compile(r"[0-9a-f]{40}\Z")
SOURCE = ("migrate.ts", "migration-environment-policy.ts",
          "legacy-migration-reconciliation-policy.ts")
PACKAGES = {"drizzle-orm": "0.45.2", "postgres": "3.4.9"}
SQL = re.compile(r"[0-9]{4}_[a-zA-Z0-9_]+\.sql\Z")
MAX_FILE = 16 * 1024 * 1024
MAX_TOTAL = 64 * 1024 * 1024


class Refused(ValueError):
    pass


def _inside(path, root):
    try:
        path.relative_to(root)
    except ValueError as exc:
        raise Refused("path outside registered release") from exc


def _regular(path, root):
    # Path and every ancestor below the root must be real directories/files.
    _inside(path, root)
    for parent in path.parents:
        if parent == root:
            break
        if not stat.S_ISDIR(parent.lstat().st_mode):
            raise Refused("unexpected source ancestor")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        first = os.fstat(stream.fileno())
        if not stat.S_ISREG(first.st_mode) or not 0 <= first.st_size <= MAX_FILE:
            raise Refused("unexpected source file")
        value = stream.read(MAX_FILE + 1)
        final = os.fstat(stream.fileno())
        if (len(value) != first.st_size or (first.st_dev, first.st_ino,
            first.st_size, first.st_mtime_ns, first.st_ctime_ns) != (final.st_dev,
            final.st_ino, final.st_size, final.st_mtime_ns, final.st_ctime_ns)):
            raise Refused("source changed during read")
        return value


def capsule_files(release: Path, expected_sha: str):
    if type(expected_sha) is not str or not SHA.fullmatch(expected_sha):
        raise Refused("expected full release identity")
    if release.is_symlink():
        raise Refused("unexpected release symlink")
    release = release.resolve(strict=True)
    if _regular(release / "RELEASE_SHA", release) not in (
        expected_sha.encode(), expected_sha.encode() + b"\n"):
        raise Refused("release marker mismatch")
    return _collect(release)


def _collect(release: Path):
    # Private collection helper also permits a disposable source fixture;
    # the owner packaging entry point always requires a real release marker.
    web = release / "apps/web"
    db = web / "lib/db"
    result = {"package.json": b'{"private":true,"type":"module"}\n'}
    total = len(result["package.json"])

    def add(relative, value):
        nonlocal total
        if relative in result:
            raise Refused("duplicate capsule member")
        total += len(value)
        if total > MAX_TOTAL:
            raise Refused("capsule exceeds size bound")
        result[relative] = value

    def copy(relative, source):
        add(relative, _regular(source, release))

    def scan_error(error):
        raise Refused("package dependency scan incomplete") from error

    for name in SOURCE:
        copy("lib/db/" + name, db / name)

    # Only the SQL listed by Drizzle's exact journal can be executed;
    # exclude schema snapshots, unrelated app files and any credentials.
    migrations = db / "migrations"
    journal = _regular(migrations / "meta/_journal.json", release)
    doc = json.loads(journal)
    entries = doc.get("entries")
    if not isinstance(entries, list) or not entries or len(entries) > 1000:
        raise Refused("unexpected migration journal")
    seen = set()
    for index, entry in enumerate(entries):
        tag = entry.get("tag")
        if (type(tag) is not str or not SQL.fullmatch(tag + ".sql")
                or tag in seen or entry.get("idx") != index):
            raise Refused("unexpected migration journal entry")
        seen.add(tag)
        copy("lib/db/migrations/" + tag + ".sql", migrations / (tag + ".sql"))
    add("lib/db/migrations/meta/_journal.json", journal)

    # Root node_modules links are resolved once, confined to the release;
    # no child symlink or other package is followed. Entire runtime JS/JSON
    # subset copied, excluding types, maps, docs, native modules and dotfiles.
    for package, version in PACKAGES.items():
        root = (web / "node_modules" / package).resolve(strict=True)
        _inside(root, release / "node_modules/.pnpm")
        if root.name != package or root.parent.name != "node_modules":
            raise Refused("unexpected dependency root")
        metadata = json.loads(_regular(root / "package.json", release))
        if metadata.get("name") != package or metadata.get("version") != version:
            raise Refused("unexpected dependency identity")
        if metadata.get("dependencies") or metadata.get("optionalDependencies"):
            raise Refused("dependency closure changed")
        for directory, dirs, files in os.walk(root, followlinks=False, onerror=scan_error):
            base = Path(directory)
            for name in dirs:
                child = base / name
                if child.is_symlink() or name.startswith("."):
                    raise Refused("unexpected package subtree")
            for name in files:
                source = base / name
                if source.is_symlink() or name.startswith("."):
                    raise Refused("unexpected package file")
                if source.suffix in (".js", ".cjs", ".mjs", ".json"):
                    copy("node_modules/" + package + "/" +
                         source.relative_to(root).as_posix(), source)
    if sum(map(len, result.values())) > MAX_TOTAL:
        raise Refused("capsule exceeds size bound")
    return result


def archive(files, release_sha):
    if not SHA.fullmatch(release_sha) or "CAPSULE_MANIFEST.json" in files:
        raise Refused("invalid capsule identity")
    for name, value in files.items():
        if (not isinstance(name, str) or not name or name.startswith("/")
                or any(p in ("", ".", "..") for p in name.split("/"))
                or type(value) is not bytes):
            raise Refused("invalid capsule member")
    manifest = {"release_sha": release_sha, "files": {
        name: {"bytes":len(value),"sha256":hashlib.sha256(value).hexdigest()}
        for name,value in sorted(files.items())}}
    raw = json.dumps(manifest, sort_keys=True, separators=(",",":")).encode() + b"\n"
    members = dict(files, **{"CAPSULE_MANIFEST.json":raw})
    dirs = {str(parent) for name in members for parent in Path(name).parents
            if str(parent) != "."}
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for name in sorted(dirs):
            entry = tarfile.TarInfo(name)
            entry.type = tarfile.DIRTYPE
            entry.mode = 0o550
            entry.uid, entry.gid = 0, 984
            tar.addfile(entry)
        for name,value in sorted(members.items()):
            entry = tarfile.TarInfo(name)
            entry.mode = 0o440
            entry.uid,entry.gid = 0,984
            entry.size = len(value)
            tar.addfile(entry, io.BytesIO(value))
    return out.getvalue(), raw
