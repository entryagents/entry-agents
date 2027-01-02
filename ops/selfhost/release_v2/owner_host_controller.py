"""Owner-local, fixed-scope Entry release controller.

The root-admin installs and enrolls the reviewed units, ingress config and
immutable artifact receipts. This controller does not install or bootstrap
its own authority, and is intentionally not callable by the app account.
Native effects are exact registered systemd units and generation-bound durable
maintenance flags. No arbitrary command, path, SQL, or credential is accepted
from requests. The existing Supervisor holds the canonical release lock across
all effects. Run only when the owner has enrolled the real host and DB backend.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from dataclasses import asdict, dataclass
import grp
import hashlib
import json
import os
import pwd
from pathlib import Path
import re
import stat
import subprocess
import time
import urllib.request
import urllib.error

from host_adapter import CONFIG, STATE, LOCK, protected_path, _read_intent
from release_supervisor import (Intent, Journal, Supervisor, Receipt, Refused,
    Observation, STEPS, RECOVERY_STEPS, _unique, HEX64)
from systemd_effects import (RegisteredUnits, FixedSystemdEffects, effect_command, show_unit,
                             SYSTEMCTL, UNIT_ROOT, ENV)
from systemd_observation import (Release, Unknown, observe, cgroup_empty,
    protected_ancestors, read_command, listeners)

PLANS = Path("/etc/entry-release-v2/plans")
FLAGS = Path("/var/lib/entry-release-flags")
PUBLISHERS = ("entry-daily-cron.timer", "entry-daily-cron.service",
              "entry-ingress-cleanup.timer", "entry-ingress-cleanup.service",
              "entry-release-broker.service", "entry-release-promoter.timer",
              "entry-release-promoter.service", "entry-build-worker.service", "entry-app.service")
RESTARTABLE = {"entry-daily-cron.timer", "entry-ingress-cleanup.timer", "entry-release-broker.service"}
BACKUP = "entry-release-backup.service"
NGINX = "/usr/sbin/nginx"
ORIGIN = "https://entry-agents.dev"
PROBE_MAP_PATH = Path("/etc/nginx/conf.d/entry-release-probe-map.conf")
ADMISSION_SNIPPET_PATH = Path("/etc/nginx/snippets/entry-release-admission.conf")
PROBE_MAP = b'map $request_method$request_uri $entry_release_probe {\n    default 0;\n    "GET/" 1;\n    "GET/api/health" 1;\n}\n'
ADMISSION_SNIPPET = b'set $entry_release_block 0;\nif (-f /var/lib/entry-release-flags/external.closed) { set $entry_release_block 1; }\nif ($entry_release_probe = 1) { set $entry_release_block 0; }\nif ($entry_release_block = 1) { return 503; }\n'
INGRESS_PROBE_PATHS = ("/api/chat", "/api/automations", "/api/github/webhooks",
                       "/.well-known/workflow/v1/step")
MAX_JSON = 64 * 1024
MAX_HTTP = 6 * 1024 * 1024
UNIT = re.compile(r"entry-[a-z0-9-]{1,100}\.(?:service|timer)\Z")


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                     ensure_ascii=True).encode()).hexdigest()


def private_json(path):
    protected_path(path, file=True)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0
                or st.st_nlink != 1 or st.st_mode & 0o077):
            raise Refused("unsafe owner enrollment")
        raw = f.read(MAX_JSON + 1)
    if len(raw) > MAX_JSON:
        raise Refused("owner enrollment exceeds bound")
    try:
        return json.loads(raw, object_pairs_hook=_unique)
    except (ValueError, TypeError) as exc:
        raise Refused("invalid owner enrollment") from exc


def hex_digest(value):
    if type(value) is not str or not HEX64.fullmatch(value) or value == "0" * 64:
        raise Refused("invalid enrollment digest")
    return value


@dataclass(frozen=True)
class Plan:
    intent: Intent
    generation: str
    port: int
    predecessor_unit_sha256: str
    candidate_unit_sha256: str
    predecessor_wrapper_sha256: str
    candidate_wrapper_sha256: str
    candidate_hosting_sha256: str
    ingress_config_sha256: str
    migration_unit_sha256: str
    migration_manifest_sha256: str
    candidate_tree_sha256: str
    previous_tree_sha256: str
    nginx_config_sha256: str
    backup_unit_sha256: str
    retained: tuple
    publishers: dict
    other_units: dict
    required_checks: tuple
    adoption_sha256: str | None = None

    @classmethod
    def parse(cls, intent, data):
        intent.validate()
        expected = {"contract_version", "intent", "port", "predecessor_unit_sha256",
            "candidate_unit_sha256", "predecessor_wrapper_sha256", "candidate_wrapper_sha256",
            "candidate_hosting_sha256", "ingress_config_sha256",
            "migration_unit_sha256", "migration_manifest_sha256",
            "candidate_tree_sha256", "previous_tree_sha256", "nginx_config_sha256",
            "backup_unit_sha256", "retained", "publishers", "other_units", "required_checks"}
        if (type(data) is not dict or set(data) not in (expected, expected | {"adoption_sha256"})
                or type(data["contract_version"]) is not int or data["contract_version"] != 2
                or data["intent"] != asdict(intent) or type(data["port"]) is not int):
            raise Refused("owner enrollment identity mismatch")
        Release(intent.previous, data["port"])
        for k in expected - {"contract_version", "intent", "port", "retained",
                             "publishers", "other_units", "required_checks"}:
            hex_digest(data[k])
        if type(data["retained"]) is not list or len(data["retained"]) > 16:
            raise Refused("invalid retained enrollment")
        retained = []
        used = {intent.previous[:7], intent.target[:7]}
        ports = {data["port"]}
        for record in data["retained"]:
            if type(record) is not dict or set(record) != {"sha", "port", "unit_sha256", "tree_sha256", "wrapper_sha256"}:
                raise Refused("invalid retained enrollment")
            release = Release(record["sha"], record["port"])
            if release.sha[:7] in used or release.port in ports:
                raise Refused("conflicting retained identity")
            used.add(release.sha[:7]); ports.add(release.port)
            retained.append((release, hex_digest(record["unit_sha256"]),
                             hex_digest(record["tree_sha256"]), hex_digest(record["wrapper_sha256"])))
        publishers = data["publishers"]
        if (type(publishers) is not dict or set(publishers) != set(PUBLISHERS)):
            raise Refused("incomplete fixed publisher enrollment")
        for name, record in publishers.items():
            if (type(record) is not dict or set(record) != {"sha256", "restart"}
                    or type(record["restart"]) is not bool
                    or name not in RESTARTABLE and record["restart"]):
                raise Refused("invalid publisher enrollment")
            hex_digest(record["sha256"])
        others = data["other_units"]
        if type(others) is not dict or len(others) > 64:
            raise Refused("invalid ancillary service enrollment")
        reserved = {Release(intent.previous, data["port"]).unit,
                    Release(intent.target, data["port"]).unit,
                    "entry-release-migrate-" + intent.target + ".service",
                    BACKUP, *PUBLISHERS, *(item[0].unit for item in retained)}
        for name, record in others.items():
            if (type(name) is not str or not UNIT.fullmatch(name) or name in reserved
                    or type(record) is not dict or set(record) != {"sha256", "mode"}
                    or record["mode"] not in ("observer", "inactive")):
                raise Refused("invalid ancillary unit enrollment")
            hex_digest(record["sha256"])
            if record["mode"] == "observer" and name.startswith("entry-app"):
                raise Refused("app unit cannot be enrolled as observer")
        checks = data["required_checks"]
        if (type(checks) is not list or not 1 <= len(checks) <= 64
                or any(type(k) is not str or not 1 <= len(k) <= 200 for k in checks)
                or len(set(checks)) != len(checks)):
            raise Refused("invalid required check enrollment")
        values = {k: data[k] for k in expected if k.endswith("_sha256")}
        adoption=hex_digest(data["adoption_sha256"]) if "adoption_sha256" in data else None
        return cls(intent, "owner-" + digest(data), data["port"], **values,
                   retained=tuple(retained), publishers=publishers, other_units=others,
                   required_checks=tuple(checks), adoption_sha256=adoption)

    @classmethod
    def load(cls, intent):
        return cls.parse(intent, private_json(PLANS / (intent.attempt + ".json")))

    @property
    def old(self):
        return Release(self.intent.previous, self.port)

    @property
    def target(self):
        return Release(self.intent.target, self.port)

    @property
    def legacy_flag(self):
        return FLAGS / ("legacy-" + self.intent.attempt + ".closed")

    @property
    def external_flag(self):
        return FLAGS / "external.closed"

    @property
    def publishers_flag(self):
        return FLAGS / "publishers.closed"


class OwnerJournal(Journal):
    """Direct in-process adapter: lock possession cannot be replayed from JSON."""
    held = False

    @contextmanager
    def lock(self):
        if self.held:
            raise Refused("recursive owner lock")
        with super().lock():
            self.held = True
            try:
                yield
            finally:
                self.held = False


def flag_bytes(plan):
    return (plan.generation + "\n").encode("ascii")


def flag_read(path):
    protected_ancestors(path.parent)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0
                or st.st_nlink != 1 or st.st_mode & 0o022):
            raise Refused("unsafe maintenance flag")
        raw = f.read(256)
    if len(raw) >= 256:
        raise Refused("maintenance flag exceeds bound")
    return raw


def flag_sync(path):
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def set_flag(path, plan, closed):
    current = flag_read(path)
    expected = flag_bytes(plan)
    if current not in (None, expected):
        raise Refused("another generation owns maintenance")
    if closed and current is None:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o644)
        with os.fdopen(fd, "wb") as f:
            f.write(expected); f.flush(); os.fsync(f.fileno())
        flag_sync(path)
    elif not closed and current == expected:
        path.unlink()
        flag_sync(path)
    wanted = expected if closed else None
    if flag_read(path) != wanted:
        raise Refused("maintenance state not confirmed")


def require_flag(path, plan, closed=True):
    if flag_read(path) != (flag_bytes(plan) if closed else None):
        raise Refused("maintenance generation not held")


def file_bytes(path, max_bytes=32768):
    protected_ancestors(path.parent)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0
                or st.st_mode & 0o022 or st.st_nlink != 1 or st.st_size > max_bytes):
            raise Refused("unsafe registered file")
        raw = f.read(max_bytes + 1)
    if len(raw) != st.st_size:
        raise Refused("registered file changed")
    return raw


def enrolled_unit(name, sha, flag=None):
    if not UNIT.fullmatch(name):
        raise Refused("invalid fixed unit")
    raw = file_bytes(UNIT_ROOT / name)
    if hashlib.sha256(raw).hexdigest() != sha:
        raise Refused("unit bytes not enrolled")
    if flag is not None:
        # Actual reviewed unit file must contain the durable condition. Forbid
        # resetting or OR-combining this exact condition. No loaded drop-ins.
        expected = "ConditionPathExists=!" + str(flag)
        lines = [x.strip() for x in raw.decode("utf-8").splitlines()]
        section = None
        matches = []
        for line in lines:
            if line.startswith("[") and line.endswith("]"):
                section = line
            if line.startswith("ConditionPathExists"):
                matches.append((section, line))
        if matches != [("[Unit]", expected)] or any(
                line.startswith(("Condition", "Assert")) and (
                    "|" in line.split("=", 1)[-1] or line.endswith(chr(92))) for line in lines):
            raise Refused("durable unit start fence not enrolled")
    fields = ("Id", "LoadState", "FragmentPath", "DropInPaths", "NeedDaemonReload",
              "ActiveState", "SubState", "Job", "UnitFileState")
    if name.endswith(".service"):
        fields += ("MainPID", "ControlGroup", "Type", "Restart")
    out = {}
    for line in read_command([SYSTEMCTL, "show", "--no-pager", "--all", name,
                              *["--property=" + k for k in fields]]).splitlines():
        key, sep, value = line.partition("=")
        if not sep or key not in fields or key in out:
            raise Refused("invalid loaded unit evidence")
        out[key] = value
    if (set(out) != set(fields) or out["Id"] != name or out["LoadState"] != "loaded"
            or out["FragmentPath"] != str(UNIT_ROOT / name) or out["DropInPaths"]
            or out["NeedDaemonReload"] != "no" or out["Job"]):
        raise Refused("loaded unit does not match owner enrollment")
    return out


def inactive(meta):
    return meta["ActiveState"] == "inactive" and meta["SubState"] == "dead" and meta.get("MainPID", "0") == "0"


def fixed_manager(verb, name, plan, timeout=125):
    # The call site has verified enrolled file identity and pending journal.
    allowed = {plan.old.unit, plan.target.unit, BACKUP, *PUBLISHERS,
               *(item[0].unit for item in plan.retained)}
    if verb not in ("start", "stop") or name not in allowed:
        raise Refused("unregistered service effect")
    try:
        subprocess.run([SYSTEMCTL, verb, name], stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       cwd="/", env=ENV, close_fds=True, check=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as exc:
        raise Refused("systemd effect uncertain") from exc


def verify_wrapper(release, expected, *, candidate=False):
    wrapper = Path("/opt/entry-app/service") / ("start-" + release.sha[:7] + ".mjs")
    raw = file_bytes(wrapper, 128 * 1024)
    if hashlib.sha256(raw).hexdigest() != expected:
        raise Refused("release launcher wrapper not enrolled")
    unit = file_bytes(UNIT_ROOT / release.unit)
    commands = [line.strip() for line in unit.decode("utf-8").splitlines()
                if line.strip().startswith("ExecStart=")]
    command = "ExecStart=/opt/entry-node-24.24.0/bin/node " + str(wrapper)
    if commands != [command]:
        raise Refused("release unit launch wrapper not verified")
    if candidate:
        from candidate_wrapper import wrapper_source
        if raw != wrapper_source(release.sha,release.port):
            raise Refused("candidate wrapper not exact reviewed generated source")
    # Owner independently reviewed the exact registered JS bytes, not merely
    # this path-reference check. Never execute or infer authority from them.
    return {"unit": release.unit, "wrapper": expected}


def candidate_runtime_access(path, gid, *, lstat=os.lstat, listxattr=os.listxattr):
    """Mirror the generated launcher's actual group access before outage.

    Root can hash a root-only file that entryapp cannot read. Reject that
    mismatch (and ACL overrides) before the real deployment closes ingress.
    """
    try:
        for parent in reversed(path.parents):
            st = lstat(parent)
            group_execute = st.st_gid == gid and bool(st.st_mode & 0o010)
            other_execute = st.st_gid != gid and bool(st.st_mode & 0o001)
            if (not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022
                    or not (group_execute or other_execute)
                    or "system.posix_acl_access" in listxattr(parent, follow_symlinks=False)):
                raise Refused("candidate runtime ancestor not traversable by entryapp")
        st = lstat(path)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_gid != gid
                or stat.S_IMODE(st.st_mode) not in (0o440,0o640)
                or st.st_nlink != 1 or not 0 < st.st_size <= 1024*1024
                or "system.posix_acl_access" in listxattr(path, follow_symlinks=False)):
            raise Refused("candidate runtime file not readable by entryapp")
    except OSError as exc:
        raise Refused("candidate runtime access not verified") from exc


def verify_candidate_runtime(plan):
    verify_wrapper(plan.target,plan.candidate_wrapper_sha256,candidate=True)
    try:
        app_identity=pwd.getpwnam("entryapp")
        primary_only=set(os.getgrouplist(app_identity.pw_name,app_identity.pw_gid))=={app_identity.pw_gid}
    except (KeyError,OSError) as exc:
        raise Refused("entryapp identity not verified") from exc
    meta=show_unit(plan.target.unit)
    supplementary=read_command([SYSTEMCTL,"show","--no-pager","--all",plan.target.unit,
                                "--property=SupplementaryGroups"]).strip()
    try:
        group_matches=(meta["Group"] in ("",str(app_identity.pw_gid)) or
                       (meta["Group"]=="entryapp" and
                        grp.getgrnam("entryapp").gr_gid==app_identity.pw_gid))
    except KeyError:
        group_matches=False
    if (meta["User"]!="entryapp" or app_identity.pw_uid==0 or app_identity.pw_gid==0
            or not primary_only or supplementary!="SupplementaryGroups="
            or not group_matches):
        raise Refused("candidate service group not verified")
    root=Path("/etc/entry-release-v2/runtime")/plan.target.sha
    hosting=root/"hosting.json"
    ingress=Path("/etc/entry-app/ingress.json")
    for path in (root/"app-runtime.json",root/"workflow.env",hosting,ingress):
        candidate_runtime_access(path,app_identity.pw_gid)
    for path, expected in ((hosting,plan.candidate_hosting_sha256),(ingress,plan.ingress_config_sha256)):
        if hashlib.sha256(file_bytes(path,1024*1024)).hexdigest()!=expected:
            raise Refused("candidate hosting or ingress config changed")


def tree_digest(release):
    # Enrollment digest must originate from independently verified extraction,
    # not be copied from an unknown running tree. Verify installed bytes here.
    protected_ancestors(release.root)
    h = hashlib.sha256()
    total = count = 0
    for root, dirs, files in os.walk(release.root, followlinks=False,
                                    onerror=lambda e: (_ for _ in ()).throw(e)):
        dirs.sort(); files.sort()
        for name in sorted(dirs + files):
            path = Path(root) / name
            st = path.lstat()
            count += 1
            if count > 300000 or st.st_uid != 0:
                raise Refused("unsealed installed release")
            rel = path.relative_to(release.root).as_posix()
            if stat.S_ISLNK(st.st_mode):
                target = os.readlink(path)
                try:
                    path.resolve(strict=True).relative_to(release.root)
                except (OSError, ValueError, RuntimeError) as exc:
                    raise Refused("uncontained installed release link") from exc
                record = [rel, "symlink", target]
            elif stat.S_ISDIR(st.st_mode):
                if st.st_mode & 0o022:
                    raise Refused("writable installed release directory")
                record = [rel, "dir", stat.S_IMODE(st.st_mode)]
            elif stat.S_ISREG(st.st_mode):
                total += st.st_size
                if st.st_mode & 0o7022 or total > 8 * 1024**3:
                    raise Refused("unsafe installed release file")
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
                with os.fdopen(fd, "rb") as f:
                    first = os.fstat(f.fileno())
                    sha = hashlib.file_digest(f, "sha256").hexdigest()
                    after = os.fstat(f.fileno())
                ident = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_ctime_ns, s.st_mtime_ns)
                if ident(first) != ident(st) or ident(after) != ident(st):
                    raise Refused("installed release changed")
                record = [rel, "file", stat.S_IMODE(st.st_mode), st.st_size, sha]
            else:
                raise Refused("unexpected installed release member")
            h.update(json.dumps(record, separators=(",", ":"), ensure_ascii=True).encode() + b"\n")
    if not count:
        raise Refused("empty installed release")
    return h.hexdigest()


def verify_tree(release, expected):
    if tree_digest(release) != expected:
        raise Refused("installed release seal mismatch")
    return {"release": release.sha, "tree": expected}


def http_read(url, accept="text/html", *, host=None):
    # Fixed caller-selected origins only; no proxy/redirect or credential input.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    headers = {"User-Agent": "Entry-owner-release/2",
               "Accept": accept, "Cache-Control": "no-cache"}
    if host is not None:
        if host not in ("entry-agents.dev", "www.entry-agents.dev") or not url.startswith("http://127.0.0.1:"):
            raise Refused("invalid local evidence host")
        headers["Host"] = host
    request = urllib.request.Request(url, headers=headers)
    try:
        with opener.open(request, timeout=8) as res:
            raw = res.read(MAX_HTTP + 1)
            if len(raw) > MAX_HTTP:
                raise Refused("evidence response exceeds bound")
            return res.status, raw
    except urllib.error.HTTPError as exc:
        return exc.code, b""
    except (OSError, ValueError) as exc:
        raise Refused("read-only evidence request unavailable") from exc


def github_checks(plan):
    base = "https://api.github.com/repos/entryagents/entry-agents"
    def get(path):
        status, raw = http_read(base + path, "application/vnd.github+json")
        if status != 200:
            raise Refused("GitHub evidence unavailable")
        return json.loads(raw, object_pairs_hook=_unique)
    head = get("/git/ref/heads/main")
    if head.get("object", {}).get("sha") != plan.intent.target:
        raise Refused("enrolled target not current main")
    checks = get("/commits/" + plan.intent.target + "/check-runs?per_page=100")
    rows = checks.get("check_runs")
    if type(rows) is not list or checks.get("total_count") != len(rows):
        raise Refused("incomplete GitHub checks")
    for name in plan.required_checks:
        matched = [row for row in rows if row.get("name") == name
                   and row.get("app", {}).get("slug") == "github-actions"]
        if (len(matched) != 1 or matched[0].get("head_sha") != plan.intent.target
                or matched[0].get("status") != "completed"
                or matched[0].get("conclusion") != "success"):
            raise Refused("required GitHub check unverified")
    return {"main": plan.intent.target, "checks": list(plan.required_checks)}


def nginx_check(plan):
    if (file_bytes(PROBE_MAP_PATH) != PROBE_MAP
            or file_bytes(ADMISSION_SNIPPET_PATH) != ADMISSION_SNIPPET):
        raise Refused("fixed read-only ingress exception config absent")
    try:
        out = subprocess.run([NGINX, "-T"], stdin=subprocess.DEVNULL,
            capture_output=True, cwd="/", env=ENV, close_fds=True, timeout=10, check=True)
    except (OSError, subprocess.SubprocessError) as exc:
        raise Refused("nginx config cannot be verified") from exc
    if (len(out.stdout) > 4 * 1024 * 1024
            or hashlib.sha256(out.stdout).hexdigest() != plan.nginx_config_sha256
            or out.stdout.count(PROBE_MAP) != 1 or out.stdout.count(ADMISSION_SNIPPET) != 1
            or b"include /etc/nginx/snippets/entry-release-admission.conf;" not in out.stdout):
        raise Refused("nginx configuration not enrolled")


def verify_public(plan, sha):
    # Direct ingress evidence and public CDN evidence are distinct. The exact
    # pre-reviewed nginx map leaves only GET / and GET /api/health readable.
    for origin, host in (("http://127.0.0.1:8080", "entry-agents.dev"), (ORIGIN, None)):
        status, raw = http_read(origin + "/", host=host)
        releases = set(re.findall(rb"(?:[?&]|&amp;)dpl=entry-([0-9a-f]{40})", raw))
        if status != 200 or releases != {sha.encode("ascii")}:
            raise Refused("public/origin release identity not verified")
        status, raw = http_read(origin + "/api/health", "application/json", host=host)
        if status != 200 or json.loads(raw, object_pairs_hook=_unique).get("status") != "ok":
            raise Refused("public/origin liveness unverified")
    return {"public_release": sha, "origin_release": sha, "health": "ok"}


def external_state(plan, closed):
    nginx_check(plan)
    require_flag(plan.external_flag, plan, closed)
    if closed:
        # All are read-only probes. Do not dispatch a mutating request to
        # prove that a maintenance gate is working; exact enrolled nginx
        # config governs all methods/path families, not these samples alone.
        for path in INGRESS_PROBE_PATHS:
            if (http_read(ORIGIN + path)[0] != 503 or
                    http_read("http://127.0.0.1:8080" + path, host="entry-agents.dev")[0] != 503
                    or http_read("http://127.0.0.1:8080" + path, host="www.entry-agents.dev")[0] != 503):
                raise Refused("external admission closure unverified")
    return {"nginx": plan.nginx_config_sha256, "closed": closed}


def unit_inventory(plan):
    expected = {plan.old.unit, plan.target.unit,
                "entry-release-migrate-" + plan.intent.target + ".service",
                BACKUP, *PUBLISHERS, *(x[0].unit for x in plan.retained),
                *plan.other_units}
    actual = set()
    for args in (["list-units", "--all", "--plain"], ["list-unit-files"]):
        output = read_command([SYSTEMCTL, *args, "--no-legend", "--no-pager", "entry-*"])
        for line in output.splitlines():
            if not line.strip():
                continue
            fields = line.split()
            name = fields[0]
            if not UNIT.fullmatch(name):
                raise Refused("unexpected Entry manager unit")
            actual.add(name)
    if expected != actual:
        raise Refused("actual Entry service inventory does not match enrollment")
    for name, rec in plan.other_units.items():
        # Owner registers exact reviewed ancillary units. An inactive prior
        # worker requires the durable legacy condition; an observer must
        # independently have no admission capability at enrollment.
        meta = enrolled_unit(name, rec["sha256"],
                             plan.legacy_flag if rec["mode"] == "inactive" else None)
        if rec["mode"] == "inactive":
            # A failed historical unit may be quiescent, but never infer this
            # from failure alone. Verify its exact disabled identity, no job,
            # no process, and its release cgroup if it has a release name.
            stopped = inactive(meta)
            if (not stopped and meta["ActiveState"] == "failed"
                    and meta["SubState"] == "failed" and meta.get("MainPID") == "0"
                    and meta["UnitFileState"] == "disabled"):
                group = Path("/sys/fs/cgroup/system.slice") / name
                try:
                    events = (group / "cgroup.events").read_text().splitlines()
                    stopped = ("populated 0" in events and "populated 1" not in events
                               and not (group / "cgroup.procs").read_text().strip())
                except FileNotFoundError:
                    stopped = (group.parent.is_dir() and not group.exists()
                               and Path("/sys/fs/cgroup/cgroup.controllers").is_file())
            if not stopped:
                raise Refused("unexpected ancillary writer activity")
    return sorted(actual)


def publisher_state(plan, stopped, *, reopened=False):
    result = {}
    for name, record in plan.publishers.items():
        meta = enrolled_unit(name, record["sha256"], plan.publishers_flag)
        if stopped and not inactive(meta):
            raise Refused("admission publisher still active")
        if not stopped:
            if record["restart"] and meta["ActiveState"] != "active":
                raise Refused("registered publisher not restored")
            if not record["restart"] and not inactive(meta):
                if not reopened or name not in ("entry-daily-cron.service",
                                                "entry-ingress-cleanup.service"):
                    raise Refused("unexpected publisher activity")
        result[name] = [meta["ActiveState"], meta["SubState"]]
    return result


def legacy_state(plan, *, candidate_running=False, publishers_running=False):
    # Full local account process census: no entryapp process outside the
    # selected cgroup. DB observer separately checks remote writer sessions.
    require_flag(plan.legacy_flag, plan)
    unit_inventory(plan)
    evidence = {}
    for release, expected, _, wrapper in ((plan.old, plan.predecessor_unit_sha256,
                                  plan.previous_tree_sha256, plan.predecessor_wrapper_sha256), *plan.retained):
        verify_wrapper(release, wrapper)
        meta = enrolled_unit(release.unit, expected, plan.legacy_flag)
        if not inactive(meta) or not cgroup_empty(release):
            raise Refused("legacy writer remains active")
        if release != plan.old or not candidate_running:
            if listeners(release):
                raise Refused("legacy listener still active")
        evidence[release.unit] = "inactive"
    import pwd
    uid = pwd.getpwnam("entryapp").pw_uid
    try:
        for path in Path("/proc").iterdir():
            if not path.name.isdecimal():
                continue
            try:
                if path.stat().st_uid != uid:
                    continue
                group = (path / "cgroup").read_text().splitlines()
            except FileNotFoundError:
                continue
            allowed = set()
            if candidate_running:
                allowed.add("0::" + plan.target.cgroup)
            if publishers_running:
                allowed.update("0::/system.slice/" + name for name in PUBLISHERS)
            if len(group) != 1 or group[0] not in allowed:
                raise Refused("unregistered application writer process exists")
    except OSError as exc:
        raise Refused("application process census unavailable") from exc
    return evidence


class OwnerAdapter:
    def __init__(self, journal, db, fence, permissions):
        self.journal, self.db, self.fence, self.permissions = journal, db, fence, permissions

    def plan(self, intent, generation=None):
        if not self.journal.held or os.geteuid() != 0:
            raise Refused("real owner release lock required")
        plan = Plan.load(intent)
        if generation is not None and generation != plan.generation:
            raise Refused("registered generation changed")
        return plan

    def pending(self, plan, step, *, allow_preflight=False, completed=False):
        state = self.journal.read()
        if state is None and allow_preflight and step == "preflight":
            return
        if state is None or state["intent"] != asdict(plan.intent) or state["generation"] != plan.generation:
            raise Refused("owner journal identity mismatch")
        if completed:
            return
        key = "recovery_pending" if step in RECOVERY_STEPS else "pending"
        if state[key] != step:
            raise Refused("effect is not the exact pending journal step")

    def effects(self, plan):
        reg = RegisteredUnits(plan.intent, plan.generation, plan.port,
            plan.predecessor_unit_sha256, plan.candidate_unit_sha256,
            plan.migration_unit_sha256, plan.migration_manifest_sha256)
        @contextmanager
        def hold(intent, generation, step):
            current = self.plan(intent, generation)
            if current != plan:
                raise Refused("registered effect plan changed")
            self.pending(plan, step, allow_preflight=True)
            if step != "preflight":
                external_state(plan, True)
                require_flag(plan.publishers_flag, plan)
                publisher_state(plan, True)
                require_flag(plan.legacy_flag, plan)
                if step != "stop_predecessor_web":
                    legacy_state(plan)
                    self.fence.verify_closed(intent, generation)
                    self.db.writer_exclusion(intent, generation)
                    self.db.disposition(intent, generation)
                    self.db.backup(intent, generation, migrated=step == "start_candidate")
            yield
        def run(verb, unit):
            # The fixed component has checked actual loaded unit identity,
            # both old and target stopped, and held preconditions. Admit only
            # the distinct target role immediately before exact service start.
            if verb == "start" and unit == plan.target.unit:
                self.fence.verify_closed(plan.intent, plan.generation)
                # Scoped 0119 grant is an independently verified sub-effect of
                # pending start_candidate. If interrupted, the pending phase
                # is not replayed or auto-recovered, even if grant committed.
                self.permissions.apply(plan.intent,plan.generation)
                self.fence.open_candidate(plan.intent, plan.generation)
                self.fence.verify_candidate(plan.intent, plan.generation)
            effect_command(verb, unit)
        return FixedSystemdEffects(reg, hold, run=run)

    def adoption(self, plan):
        from first_adoption import FirstAdoption
        return FirstAdoption(self,plan)

    def preflight_running(self, plan, *, adopting=False):
        github = github_checks(plan)
        unit_inventory(plan)
        verify_tree(plan.old, plan.previous_tree_sha256)
        verify_tree(plan.target, plan.candidate_tree_sha256)
        verify_wrapper(plan.old, plan.predecessor_wrapper_sha256)
        verify_candidate_runtime(plan)
        enrolled_unit(plan.old.unit, plan.predecessor_unit_sha256, plan.legacy_flag)
        old_evidence=observe(plan.old)
        retained_evidence={}
        for release, sha, tree, wrapper in plan.retained:
            verify_wrapper(release, wrapper)
            verify_tree(release, tree)
            enrolled_unit(release.unit, sha, plan.legacy_flag)
            # Full independently enrolled tree may authenticate a historical
            # release lacking marker. Never synthesize or modify that marker.
            evidence = observe(release, marker_check=lambda r: verify_tree(r, tree))
            if evidence["state"] != "unit-local-listener-present":
                raise Refused("retained release not verified running")
            retained_evidence[release.unit]=evidence
        external_state(plan, False)
        require_flag(plan.publishers_flag, plan, False)
        require_flag(plan.legacy_flag, plan, False)
        publisher_state(plan, False)
        self.effects(plan).check_preflight(plan.intent, plan.generation)
        backup = enrolled_unit(BACKUP, plan.backup_unit_sha256)
        if (backup["Type"] != "oneshot" or backup["Restart"] != "no"
                or backup["UnitFileState"] != "static" or not inactive(backup)):
            raise Refused("paired backup owner service not enrolled")
        self.db.verify_schema(plan.intent, plan.generation, migrated=False)
        if not adopting:
            self.fence.preflight(plan.intent, plan.generation)
        self.permissions.preflight(plan.intent,plan.generation)
        return {"repository": github, "public": verify_public(plan, plan.intent.previous),
                "candidate": plan.candidate_tree_sha256,"previous":old_evidence,
                "retained":retained_evidence}

    def preflight(self,plan):
        if not plan.adoption_sha256:
            return self.preflight_running(plan)
        # First installation has a real, independently prepared maintenance
        # journal. Never start the old DML-only code just to satisfy the
        # ordinary previous-listener check.
        adoption=self.adoption(plan).ready()
        github=github_checks(plan)
        unit_inventory(plan)
        verify_tree(plan.old,plan.previous_tree_sha256)
        verify_tree(plan.target,plan.candidate_tree_sha256)
        verify_wrapper(plan.old,plan.predecessor_wrapper_sha256)
        verify_candidate_runtime(plan)
        for release,_,tree,wrapper in plan.retained:
            verify_wrapper(release,wrapper);verify_tree(release,tree)
        self.effects(plan).check_preflight(plan.intent,plan.generation,already_stopped=True)
        backup=enrolled_unit(BACKUP,plan.backup_unit_sha256)
        if (backup["Type"]!="oneshot" or backup["Restart"]!="no"
                or backup["UnitFileState"]!="static" or not inactive(backup)):
            raise Refused("paired backup owner service not enrolled")
        self.permissions.preflight(plan.intent,plan.generation)
        return {"repository":github,"first_adoption":adoption,
                "candidate":plan.candidate_tree_sha256}

    def acquire_generation(self, intent):
        return self.plan(intent).generation

    def verify_authority(self, intent, generation, step):
        plan = self.plan(intent, generation)
        if step not in STEPS:
            raise Refused("unexpected forward phase")
        if step == "preflight":
            # Supervisor has not necessarily enrolled the journal yet.
            return
        state = self.journal.read()
        if state is None or state["intent"] != asdict(intent) or state["generation"] != generation:
            raise Refused("owner journal identity mismatch")
        if state["pending"] is not None or state["recovery"] or state["recovery_pending"] is not None:
            raise Refused("another release phase is pending")
        if len(state["confirmed"]) >= len(STEPS) or STEPS[len(state["confirmed"])] != step:
            raise Refused("release phase order mismatch")
        unit_inventory(plan)
        if step != "close_admission":
            external_state(plan, True)
            require_flag(plan.publishers_flag, plan)
            publisher_state(plan, True)

    def verify_observation_authority(self, intent, generation, step):
        plan = self.plan(intent, generation)
        self.pending(plan, step)

    def recovery_writer_state(self, plan):
        target = enrolled_unit(plan.target.unit, plan.candidate_unit_sha256)
        if not inactive(target) or not cgroup_empty(plan.target):
            raise Refused("candidate effects require independent reconciliation")
        result = {}
        for release, sha, tree, wrapper in ((plan.old, plan.predecessor_unit_sha256,
                                    plan.previous_tree_sha256, plan.predecessor_wrapper_sha256), *plan.retained):
            verify_wrapper(release, wrapper)
            verify_tree(release, tree)
            enrolled_unit(release.unit, sha, plan.legacy_flag)
            actual = observe(release, marker_check=lambda r: verify_tree(r, tree))
            if actual["state"] not in ("stopped-local", "unit-local-listener-present"):
                raise Refused("predecessor effect ambiguous")
            result[release.unit] = actual
        return result

    def verify_recovery_authority(self, intent, generation, step):
        plan = self.plan(intent, generation)
        if plan.adoption_sha256:
            # The original owner passwords have been deliberately invalidated
            # and the previous releases are not public-compatible with the
            # restricted role. A normal predecessor restart is unsafe.
            raise Refused("first-adoption owner recovery requires independent reconciliation")
        if step not in RECOVERY_STEPS:
            raise Refused("unknown recovery phase")
        state = self.journal.read()
        if state is None or state["intent"] != asdict(intent) or state["generation"] != generation:
            raise Refused("recovery journal mismatch")
        confirmed = {r["step"] for r in state["confirmed"]}
        if state["pending"] in ("migrate", "start_candidate") or "start_candidate" in confirmed:
            raise Refused("candidate or uncertain migration requires independent owner recovery")
        unit_inventory(plan)
        nginx_check(plan)
        # Failed preflight/close/drain may leave no maintenance flag or only
        # a subset. Removing our own flags and restoring the same healthy old
        # services is not a new-release start. Never remove another generation.
        for path in (plan.external_flag, plan.publishers_flag, plan.legacy_flag):
            if flag_read(path) not in (None, flag_bytes(plan)):
                raise Refused("recovery maintenance generation mismatch")
        self.db.recovery_compatible(intent, generation)
        writers = self.recovery_writer_state(plan)
        if any(v["state"] == "stopped-local" for v in writers.values()):
            require_flag(plan.external_flag, plan)
            require_flag(plan.publishers_flag, plan)
            publisher_state(plan, True)
            if step == "restore_predecessor":
                # No candidate start or uncertain migration. The preceding
                # generation remains the only authorized workload owner. If
                # all legacy writers stopped, additionally prove DB absence.
                if all(v["state"] == "stopped-local" for v in writers.values()):
                    self.db.writer_exclusion(intent, generation)
                    self.db.disposition(intent, generation)

    def apply(self, intent, generation, step):
        plan = self.plan(intent, generation)
        self.pending(plan, step)
        if step in STEPS and step not in ("preflight", "close_admission", "drain",
                "verify_legacy_disposition", "verify_schema", "verify_candidate", "verify_public"):
            # Every actual effect revalidates the closed generation under the
            # same real owner lock; a prior authorize response is not enough.
            external_state(plan, True)
            require_flag(plan.publishers_flag, plan)
            publisher_state(plan, True)
        if step == "preflight":
            # Read-only phase; independent observe performs the checks.
            return
        elif step == "close_admission":
            if plan.adoption_sha256:
                # Real closed state is observed again below; never remove or
                # rewrite an already-held maintenance generation.
                return
            unit_inventory(plan)
            publisher_state(plan, False)
            nginx_check(plan)
            set_flag(plan.external_flag, plan, True)
            set_flag(plan.publishers_flag, plan, True)
            # Conditions stop reactivation across process death and reboot.
            for name in PUBLISHERS:
                record = plan.publishers[name]
                meta = enrolled_unit(name, record["sha256"], plan.publishers_flag)
                if not inactive(meta):
                    if not record["restart"]:
                        raise Refused("publisher work in flight; no interruption")
                    fixed_manager("stop", name, plan)
        elif step == "stop_predecessor_web":
            if plan.adoption_sha256:
                # Stopped under the separately journaled adoption boundary.
                # Supervisor observe still verifies actual stop and fence.
                return
            self.db.disposition(intent, generation)
            set_flag(plan.legacy_flag, plan, True)
            self.effects(plan).apply(intent, generation, step)
        elif step == "stop_retained_writers":
            require_flag(plan.legacy_flag, plan)
            for release, sha, tree, wrapper in plan.retained:
                verify_wrapper(release, wrapper)
                verify_tree(release, tree)
                meta = enrolled_unit(release.unit, sha, plan.legacy_flag)
                if not inactive(meta):
                    fixed_manager("stop", release.unit, plan)
            legacy_state(plan)
            self.fence.close(intent, generation)
            self.fence.verify_closed(intent, generation)
        elif step == "verify_backup":
            legacy_state(plan)
            self.fence.verify_closed(intent, generation)
            self.db.writer_exclusion(intent, generation)
            self.db.disposition(intent, generation)
            meta = enrolled_unit(BACKUP, plan.backup_unit_sha256)
            if (meta["Type"] != "oneshot" or meta["Restart"] != "no"
                    or meta["UnitFileState"] != "static" or not inactive(meta)):
                raise Refused("backup service not safely enrolled")
            fixed_manager("start", BACKUP, plan, timeout=900)
        elif step in ("migrate", "start_candidate"):
            if step == "start_candidate":
                verify_tree(plan.target, plan.candidate_tree_sha256)
                verify_candidate_runtime(plan)
            self.db.verify_schema(intent, generation, migrated=step == "start_candidate")
            self.effects(plan).apply(intent, generation, step)
        elif step == "reopen_admission":
            self.inspect(plan, "verify_public")
            # Candidate and public routes verified; retain legacy exclusion.
            set_flag(plan.publishers_flag, plan, False)
            for name in PUBLISHERS:
                record = plan.publishers[name]
                meta = enrolled_unit(name, record["sha256"], plan.publishers_flag)
                if record["restart"] and meta["ActiveState"] != "active":
                    fixed_manager("start", name, plan)
            set_flag(plan.external_flag, plan, False)
        elif step == "restore_predecessor":
            self.db.recovery_compatible(intent, generation)
            writers = self.recovery_writer_state(plan)
            if any(v["state"] == "stopped-local" for v in writers.values()):
                external_state(plan, True)
                require_flag(plan.publishers_flag, plan)
                publisher_state(plan, True)
            self.fence.restore_legacy(intent, generation)
            self.fence.verify_legacy_open(intent, generation)
            set_flag(plan.legacy_flag, plan, False)
            for release, sha, _, wrapper in ((plan.old, plan.predecessor_unit_sha256,
                                      plan.previous_tree_sha256, plan.predecessor_wrapper_sha256), *plan.retained):
                verify_wrapper(release, wrapper)
                enrolled_unit(release.unit, sha, plan.legacy_flag)
                if writers[release.unit]["state"] == "stopped-local":
                    fixed_manager("start", release.unit, plan)
        elif step == "reopen_predecessor":
            self.inspect(plan, "verify_predecessor")
            set_flag(plan.publishers_flag, plan, False)
            for name in PUBLISHERS:
                record = plan.publishers[name]
                meta = enrolled_unit(name, record["sha256"], plan.publishers_flag)
                if record["restart"] and meta["ActiveState"] != "active":
                    fixed_manager("start", name, plan)
            set_flag(plan.external_flag, plan, False)
        elif step in ("drain", "verify_legacy_disposition", "verify_schema",
                      "verify_candidate", "verify_public", "verify_predecessor"):
            # These phases are independently read-only observations.
            return
        else:
            raise Refused("unimplemented or unregistered phase")

    def candidate_evidence(self,p):
        from candidate_permissions import verify_worker_listener
        deadline=time.monotonic()+30.0
        while True:
            try:
                verify_candidate_runtime(p)
                actual=observe(p.target)
                if actual["state"]!="unit-local-listener-present":
                    raise Refused("candidate startup unverified")
                worker=verify_worker_listener(self.db,self.fence,p.intent,p.generation)
                break
            except (Refused,Unknown):
                if time.monotonic()>=deadline:
                    raise Refused("candidate service or worker readiness unavailable") from None
                time.sleep(min(0.5,max(0,deadline-time.monotonic())))
        return {"candidate":actual,"worker":worker,
                "permissions_0119":self.permissions.verify(p.intent,p.generation),
                "database":self.db.candidate_ready(p.intent,p.generation),
                "writer_fence":self.fence.verify_candidate(p.intent,p.generation)}

    def inspect(self, p, step):
        i, g = p.intent, p.generation
        if step == "preflight":
            return self.preflight(p)
        if step == "reopen_admission":
            evidence=self.candidate_evidence(p)
            evidence.update({"external":external_state(p,False),
                "publishers":publisher_state(p,False,reopened=True),
                "legacy":legacy_state(p,candidate_running=True,publishers_running=True),
                "public":verify_public(p,i.target)})
            return evidence
        if step == "reopen_predecessor":
            return {"external": external_state(p, False), "publishers": publisher_state(p, False, reopened=True),
                    "previous": self.previous(p)}
        if step in ("restore_predecessor", "verify_predecessor"):
            return self.previous(p)
        external = external_state(p, True)
        require_flag(p.publishers_flag, p)
        publishers = publisher_state(p, True)
        if step == "close_admission":
            return {"external": external, "publishers": publishers}
        if step == "drain":
            return self.db.disposition(i, g)
        if step == "stop_predecessor_web":
            require_flag(p.legacy_flag, p)
            actual = observe(p.old)
            if actual["state"] != "stopped-local":
                raise Refused("predecessor stop unverified")
            return actual
        if step == "stop_retained_writers":
            return {"local": legacy_state(p), "remote": self.db.writer_exclusion(i, g),
                    "writer_fence": self.fence.verify_closed(i, g)}
        if step in ("verify_legacy_disposition", "verify_backup", "migrate", "verify_schema"):
            local = legacy_state(p)
            self.fence.verify_closed(i, g)
            remote = self.db.writer_exclusion(i, g)
            disposition = self.db.disposition(i, g)
            if step == "verify_legacy_disposition":
                return {"local": local, "remote": remote, "disposition": disposition}
            backup = self.db.backup(i, g, migrated=step != "verify_backup")
            if step == "verify_backup":
                return {"backup": backup, "disposition": disposition}
            return {"backup": backup, "schema": self.db.verify_schema(i, g, migrated=True)}
        if step in ("start_candidate", "verify_candidate", "verify_public"):
            legacy = legacy_state(p, candidate_running=True)
            evidence=self.candidate_evidence(p)
            evidence["legacy"]=legacy
            if step == "verify_public":
                evidence["public"] = verify_public(p, i.target)
            return evidence
        raise Refused("unregistered observation")

    def previous(self, p):
        self.db.recovery_compatible(p.intent, p.generation)
        self.fence.verify_legacy_open(p.intent, p.generation)
        require_flag(p.legacy_flag, p, False)
        evidence = {}
        for release, _, tree, wrapper in ((p.old, p.predecessor_unit_sha256,
                                   p.previous_tree_sha256, p.predecessor_wrapper_sha256), *p.retained):
            verify_wrapper(release, wrapper)
            actual = observe(release, marker_check=lambda r: verify_tree(r, tree))
            if actual["state"] != "unit-local-listener-present":
                raise Refused("previous writer set not restored")
            evidence[release.unit] = actual
        return {"writers": evidence, "public": verify_public(p, p.intent.previous)}

    def observe(self, intent, generation, step):
        plan = self.plan(intent, generation)
        self.pending(plan, step, completed=step in ("reopen_admission", "reopen_predecessor"))
        evidence = self.inspect(plan, step)
        return Receipt(intent, generation, step, Observation.COMPLETE, digest(evidence))

    def verify_completed(self, intent, generation, *, rolled_back):
        plan = self.plan(intent, generation)
        self.inspect(plan, "reopen_predecessor" if rolled_back else "reopen_admission")


def main():
    parser = argparse.ArgumentParser(description="Owner-enrolled Entry same-host release controller")
    parser.add_argument("action", choices=("check", "deploy", "recover-predecessor",
                                           "prepare-adoption", "recover-adoption"))
    args = parser.parse_args()
    try:
        if os.geteuid() != 0:
            raise Refused("owner administrator required")
        protected_path(CONFIG, file=True)
        protected_path(STATE, file=False)
        protected_path(LOCK, file=True)
        protected_path(PLANS, file=False)
        protected_ancestors(FLAGS)
        intent = _read_intent()
        from database_evidence import DatabaseEvidence
        from database_writer_fence import DatabaseWriterFence
        from candidate_permissions import Candidate0119Grant
        db = DatabaseEvidence.load()
        fence = DatabaseWriterFence.load()
        permissions=Candidate0119Grant.load(db,fence)
        journal = OwnerJournal(STATE, lock_path=LOCK)
        adapter = OwnerAdapter(journal, db, fence, permissions)
        if args.action in ("prepare-adoption","recover-adoption"):
            with journal.lock():
                plan=adapter.plan(intent)
                adoption=adapter.adoption(plan)
                result=(adoption.prepare() if args.action=="prepare-adoption"
                        else adoption.recover_before_transition())
            print(result)
            return 0
        if args.action == "check":
            with journal.lock():
                # First enrollment or exact pending preflight check only;
                # never reset/replace an existing different attempt.
                plan = adapter.plan(intent)
                adapter.pending(plan, "preflight", allow_preflight=True)
                adapter.preflight(plan)
            print("Owner preflight checks passed; no deployment performed.")
            return 0
        supervisor = Supervisor(journal, adapter)
        result = (supervisor.run(intent) if args.action == "deploy"
                  else supervisor.recover_predecessor(intent))
        print(result)
        return 0
    except Refused as exc:
        # Refusals intentionally have bounded constant redacted descriptions.
        reason = str(exc)
        if not re.fullmatch(r"[A-Za-z0-9 ._-]{1,120}", reason):
            reason = "evidence unavailable"
        print("Owner release not confirmed: " + reason + ".")
        return 1
    except Exception:
        # Never emit raw exception/command/DB values to the invoking terminal.
        print("Owner release not confirmed; protected journal retained.")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
