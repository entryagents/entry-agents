"""Read-only systemd web-release observations for the same-host supervisor.

These observations identify one service and its bound loopback listener.
They are not an admission, migration, backup, or recovery authorization.
No service or database mutation is implemented here.
"""
from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
import re
import stat
import subprocess
from typing import Callable

SHA = re.compile(r"[0-9a-f]{40}\Z")
PROPERTIES = ("Id", "LoadState", "ActiveState", "SubState", "MainPID",
              "ControlGroup", "WorkingDirectory", "FragmentPath", "User",
              "KillMode")
RELEASES = Path("/opt/entry-app/releases")
SERVICE_ROOT = Path("/etc/systemd/system")
CGROUP_ROOT = Path("/sys/fs/cgroup")
PROC = Path("/proc")

class Unknown(RuntimeError):
    """The live identity could not be established."""


@dataclass(frozen=True)
class Release:
    sha: str
    port: int

    def __post_init__(self):
        if type(self.sha) is not str or not SHA.fullmatch(self.sha):
            raise ValueError("expected full release SHA")
        if type(self.port) is not int or not 1024 <= self.port <= 65535:
            raise ValueError("expected an unprivileged release port")

    @property
    def unit(self):
        return "entry-app-release-" + self.sha[:7] + ".service"

    @property
    def root(self):
        return RELEASES / ("manual-" + self.sha)

    @property
    def cwd(self):
        return self.root / "apps/web"

    @property
    def cgroup(self):
        return "/system.slice/" + self.unit


def read_command(args: list[str]) -> str:
    """Only fixed systemd/ss read-only commands selected by the caller below."""
    try:
        r = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True,
                           text=True, env={"PATH":"/usr/sbin:/usr/bin:/sbin:/bin","LANG":"C"},
                           timeout=5, check=True)
    except (OSError, subprocess.SubprocessError) as exc:
        raise Unknown("host observation unavailable") from exc
    if len(r.stdout) > 32768:
        raise Unknown("host observation exceeds bound")
    return r.stdout


def unit_state(release: Release, run: Callable = read_command) -> dict[str,str]:
    raw = run(["/usr/bin/systemctl","show","--no-pager",release.unit,
               *[f"--property={key}" for key in PROPERTIES]])
    items = {}
    for line in raw.splitlines():
        key, sep, value = line.partition("=")
        if not sep or key not in PROPERTIES or key in items:
            raise Unknown("malformed unit observation")
        items[key] = value
    if set(items) != set(PROPERTIES):
        raise Unknown("incomplete unit observation")
    if (items["Id"] != release.unit or items["LoadState"] != "loaded"
            or items["WorkingDirectory"] != str(release.cwd)
            or items["FragmentPath"] != str(SERVICE_ROOT / release.unit)
            or items["User"] != "entryapp" or items["KillMode"] != "control-group"):
        raise Unknown("unexpected unit identity")
    # An inactive systemd unit may report no ControlGroup. A running one must
    # match the specific unit (never infer from a seven-character SHA alone).
    if items["ControlGroup"] not in ("", release.cgroup):
        raise Unknown("unexpected unit control group")
    return items


def marker(release: Release):
    try:
        root = release.root.lstat()
        if not stat.S_ISDIR(root.st_mode) or root.st_uid != 0 or root.st_mode & 0o022:
            raise Unknown("unexpected staged release directory")
        path = release.root / "RELEASE_SHA"
        fd = os.open(path, os.O_RDONLY|os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as file:
            s=os.fstat(file.fileno())
            if s.st_uid != 0 or s.st_nlink != 1 or not stat.S_ISREG(s.st_mode) or s.st_mode & 0o022:
                raise Unknown("unexpected release marker")
            actual = file.read(128).decode("ascii").strip()
        if actual != release.sha:
            raise Unknown("release marker mismatch")
    except (OSError, UnicodeError) as exc:
        raise Unknown("release marker unavailable") from exc


def process_in_release(pid: int, release: Release) -> bool:
    if type(pid) is not int or pid <= 1:
        return False
    try:
        parent=PROC/str(pid)
        cwd=parent.joinpath("cwd").readlink()
        cgroups=parent.joinpath("cgroup").read_text().splitlines()
        matches=[line.removeprefix("0::") for line in cgroups if line.startswith("0::")]
        return cwd == release.cwd and matches == [release.cgroup]
    except OSError:
        return False


def cgroup_empty(release: Release) -> bool:
    path=CGROUP_ROOT/release.cgroup.lstrip("/")
    try:
        path.lstat()
    except FileNotFoundError:
        return True
    except OSError:
        return False
    def raise_walk_error(exc):
        raise exc
    try:
        # Check the complete cgroup subtree, with directory read errors
        # treated as unknown rather than silently skipped.
        for directory, _, files in os.walk(path,onerror=raise_walk_error):
            if "cgroup.procs" not in files or (Path(directory)/"cgroup.procs").read_text().strip():
                return False
        return True
    except OSError:
        return False


def listeners(release: Release, run: Callable = read_command) -> list[str]:
    raw=run(["/usr/bin/ss","-Hltnp",f"( sport = :{release.port} )"])
    return [line for line in raw.splitlines() if line.strip()]


def listener_pids(lines: list[str], port: int) -> tuple[int,...]:
    # Every reported listener must be on the exact local IPv4 endpoint, with
    # visible PID ownership. Wildcard, nonlocal and PID-less lines fail closed.
    pids=set()
    for line in lines:
        fields=line.split()
        if len(fields)<6 or fields[0]!="LISTEN" or fields[3]!=f"127.0.0.1:{port}":
            raise Unknown("unexpected release listener")
        owners=re.findall(r"\bpid=([0-9]+)\b",line)
        if not owners or any(int(pid)<=1 for pid in owners):
            raise Unknown("listener ownership unavailable")
        pids.update(map(int,owners))
    return tuple(sorted(pids))


def observe(release: Release, *, run=read_command, marker_check=marker,
            process_check=process_in_release, empty_check=cgroup_empty) -> dict:
    marker_check(release)
    first=unit_state(release,run)
    lines=listeners(release,run)
    if first["ActiveState"]=="active" and first["SubState"]=="running":
        try:
            pid=int(first["MainPID"])
        except ValueError as exc:
            raise Unknown("invalid main PID") from exc
        pids=listener_pids(lines,release.port)
        if (first["ControlGroup"]!=release.cgroup or not pids or not process_check(pid,release)
                or not all(process_check(p,release) for p in pids)):
            raise Unknown("running unit or listener identity unverified")
        result={"state":"serving-local","release":release.sha,"port":release.port,"unit":release.unit,
                "main_pid":pid,"listener_pids":list(pids)}
    elif first["ActiveState"]=="inactive" and first["SubState"]=="dead" and first["MainPID"]=="0":
        if lines or not empty_check(release):
            raise Unknown("stopped unit still has processes or port ownership")
        result={"state":"stopped-local","release":release.sha,"port":release.port,"unit":release.unit}
    else:
        raise Unknown("unit transitioning or failed")
    marker_check(release)
    if first!=unit_state(release,run):
        raise Unknown("unit changed during observation")
    if listeners(release,run)!=lines:
        raise Unknown("listener changed during observation")
    return result
