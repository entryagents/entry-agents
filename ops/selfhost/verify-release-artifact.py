#!/usr/bin/env python3
"""Read-only release artifact gate; no extraction or production access."""

import argparse
from collections import deque
import hashlib
import json
import os
import stat
import posixpath
import re
import tarfile
from pathlib import Path


def fail(message):
    raise ValueError(message)


def canonical_path(value):
    if not value or value.startswith("/") or "\\" in value or "\x00" in value:
        fail("invalid archive path")
    path = posixpath.normpath(value)
    if path == ".." or path.startswith("../"):
        fail("archive path escapes root")
    if any(part == ".." for part in value.split("/")):
        fail("archive member has parent segment")
    return path


def target_path(member, target, symbolic):
    if not target or target.startswith("/") or "\\" in target or "\x00" in target:
        fail("invalid link target")
    path = posixpath.normpath(posixpath.join(posixpath.dirname(member) if symbolic else "", target))
    if path == ".." or path.startswith("../"):
        fail("archive link escapes root")
    # Do not collapse parent segments before resolving symlink components.
    return target if symbolic else canonical_path(target)


def verify(path, sha, expected_digest, max_bytes=8 * 1024**3, max_members=300000):
    if not re.fullmatch(r"[0-9a-f]{40}", sha) or sha == "0" * 40:
        fail("invalid release SHA")
    if not re.fullmatch(r"[0-9a-f]{64}", expected_digest):
        fail("invalid expected digest")
    with path.open("rb") as f:
        before = os.fstat(f.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > max_bytes:
            fail("invalid artifact file or compressed size limit exceeded")
        digest = hashlib.file_digest(f, "sha256").hexdigest()
        if digest != expected_digest:
            fail("artifact digest mismatch")
        f.seek(0)
        members = {}
        identity = {}
        total = 0
        required = {"RELEASE_SHA", "apps/web/.next/BUILD_ID", "apps/web/.next/required-server-files.json"}
        with tarfile.open(fileobj=f, mode="r|gz") as tar:
            for member in tar:
                name = canonical_path(member.name)
                if name in members:
                    fail("duplicate normalized archive path")
                if len(members) >= max_members:
                    fail("archive member limit exceeded")
                if member.size < 0 or total + member.size > max_bytes:
                    fail("archive unpacked size limit exceeded")
                total += member.size
                if name == "." and not member.isdir():
                    fail("archive root is not a directory")
                if ".git" in name.split("/"):
                    fail("archive contains git metadata")
                # Env files in dependencies may be fixture data; disallow any
                # checkout-local runtime env files (examples/templates are safe).
                parts = name.split("/")
                if "node_modules" not in parts and any(
                    part == ".env" or (part.startswith(".env.") and part not in {".env.example", ".env.template"})
                    for part in parts
                ):
                    fail("archive contains checkout environment file")
                if member.isfile():
                    members[name] = ("file", None)
                elif member.isdir():
                    members[name] = ("directory", None)
                elif member.issym() or member.islnk():
                    members[name] = ("symlink" if member.issym() else "hardlink",
                                     target_path(name, member.linkname, member.issym()))
                else:
                    fail("unsupported archive member type")
                if member.mode & 0o7000:
                    fail("archive contains privileged mode bits")
                if name in required:
                    if not member.isfile() or member.size > 8 * 1024**2:
                        fail("invalid release metadata member")
                    identity[name] = tar.extractfile(member).read()
        if set(identity) != required:
            fail("release metadata missing")
        # Every ancestor must be an actual directory, never a symlink/hardlink.
        for name, (kind, target) in members.items():
            parent = posixpath.dirname(name)
            while parent and parent != ".":
                if members.get(parent, ("directory", None))[0] != "directory":
                    fail("archive member nested below a non-directory")
                parent = posixpath.dirname(parent)
            if kind == "hardlink" and members.get(target, (None, None))[0] != "file":
                fail("hardlink does not target an archived regular file")
        # Resolve symlink components BEFORE parent segments. A lexical
        # normalization alone is not a containment proof when, for example,
        # an intermediate symlink changes the meaning of a later "..".
        for name, (kind, target) in members.items():
            if kind != "symlink":
                continue
            resolved = posixpath.dirname(name).split("/") if "/" in name else []
            pending = deque(target.split("/"))
            hops = 0
            while pending:
                component = pending.popleft()
                if component in ("", "."):
                    continue
                if component == "..":
                    if not resolved:
                        fail("resolved symbolic link escapes root")
                    resolved.pop()
                    continue
                resolved.append(component)
                link_kind, link_target = members.get("/".join(resolved), (None, None))
                if link_kind == "symlink":
                    hops += 1
                    if hops > 64:
                        fail("archive symbolic link cycle or excessive chain")
                    resolved.pop()
                    pending.extendleft(reversed(link_target.split("/")))
        if identity["RELEASE_SHA"].decode().strip() != sha:
            fail("source release SHA mismatch")
        deploy_id = "entry-" + sha
        if identity["apps/web/.next/BUILD_ID"].decode().strip() != deploy_id:
            fail("Next build ID mismatch")
        manifest = json.loads(identity["apps/web/.next/required-server-files.json"])
        if manifest.get("config", {}).get("deploymentId") != deploy_id:
            fail("Next deployment ID mismatch")
        after = os.fstat(f.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            fail("artifact changed during verification")
        return {"release_sha": sha, "deployment_id": deploy_id, "artifact_sha256": digest,
                "members": len(members), "unpacked_bytes": total}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artifact", type=Path)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--digest", required=True, help="Expected digest from trusted transfer receipt")
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.artifact, args.sha, args.digest), sort_keys=True))
    except (OSError, ValueError, tarfile.TarError, UnicodeError, TypeError, AttributeError) as error:
        parser.exit(1, f"release artifact rejected: {error}\n")


if __name__ == "__main__":
    main()
