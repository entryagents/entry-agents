"""Read-only systemd web-release observations for the same-host supervisor.

These observations identify one service and its bound loopback listener.
They are not an admission, migration, backup, or recovery authorization.
No service or database mutation is implemented here.
"""
from __future__ import annotations

from dataclasses import dataclass
import os
import pwd
from pathlib import Path
import re
import stat
import subprocess
from typing import Callable

SHA = re.compile(r"[0-9a-f]{40}\Z")
PROPERTIES = ("Id", "LoadState", "ActiveState", "SubState", "MainPID",
              "ControlGroup", "WorkingDirectory", "FragmentPath", "User",
              "KillMode", "InvocationID", "Job")
RELEASES = Path("/opt/entry-app/releases")
SERVICE_ROOT = Path("/etc/systemd/system")
CGROUP_ROOT = Path("/sys/fs/cgroup")
PROC = Path("/proc")
NODE = Path("/opt/entry-node-24.24.0/bin/node")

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
    raw = run(["/usr/bin/systemctl","show","--no-pager","--all",release.unit,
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
            or items["User"] != "entryapp" or items["KillMode"] != "control-group"
            or items["Job"] != ""):
        raise Unknown("unexpected unit identity")
    # An inactive systemd unit may report no ControlGroup. A running one must
    # match the specific unit (never infer from a seven-character SHA alone).
    if items["ControlGroup"] not in ("", release.cgroup):
        raise Unknown("unexpected unit control group")
    return items


def protected_ancestors(path: Path):
    # Only the installed release path, not a path supplied by a request.
    for entry in reversed((path,*path.parents)):
        st=entry.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
            raise Unknown("unsafe release ancestor")


def marker(release: Release):
    try:
        protected_ancestors(release.root)
        path=release.root/"RELEASE_SHA"
        fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
        with os.fdopen(fd,"rb") as file:
            st=os.fstat(file.fileno())
            if (st.st_uid!=0 or st.st_nlink!=1 or not stat.S_ISREG(st.st_mode)
                    or st.st_mode & 0o022 or st.st_size not in (40,41)):
                raise Unknown("unexpected release marker")
            actual=file.read(42)
        if actual not in (release.sha.encode("ascii"),release.sha.encode("ascii")+b"\n"):
            raise Unknown("release marker mismatch")
    except OSError as exc:
        raise Unknown("release marker unavailable") from exc


def process_identity(pid: int, release: Release):
    """A process/member identity snapshot, not proof of JS source execution."""
    if type(pid) is not int or pid<=1:
        return None
    try:
        parent=PROC/str(pid)
        cwd=(parent/"cwd").readlink()
        cgroups=(parent/"cgroup").read_text().splitlines()
        matches=[line.removeprefix("0::") for line in cgroups if line.startswith("0::")]
        uid_rows=[line.split()[1:] for line in (parent/"status").read_text().splitlines()
                  if line.startswith("Uid:")]
        expected_uid=pwd.getpwnam("entryapp").pw_uid
        if (cwd!=release.cwd or matches!=[release.cgroup] or len(uid_rows)!=1
                or len(uid_rows[0])!=4 or not all(int(uid)==expected_uid for uid in uid_rows[0])):
            return None
        protected_ancestors(NODE.parent)
        pinned=NODE.lstat()
        actual=(parent/"exe").stat()
        if (pinned.st_uid!=0 or pinned.st_mode&0o022 or not stat.S_ISREG(pinned.st_mode)
                or (pinned.st_dev,pinned.st_ino)!=(actual.st_dev,actual.st_ino)):
            return None
        # /proc/PID/stat field 22, after the parenthesized command. PID and
        # start time together detect a PID reused between readbacks.
        raw=(parent/"stat").read_text()
        prefix,end,rest=raw.rpartition(")")
        fields=rest.split()
        if not end or not prefix.startswith(str(pid)+" (") or len(fields)<20:
            return None
        started=int(fields[19])
        if started<=0: return None
        return (pid,started,actual.st_dev,actual.st_ino,expected_uid)
    except (OSError,ValueError,KeyError,Unknown):
        return None


def cgroup_empty(release: Release) -> bool:
    # Do not mistake a missing/inaccessible cgroup2 mount for an empty unit.
    try:
        mounts=(PROC/"self/mountinfo").read_text().splitlines()
        valid=any(
            len(left.split())>=5 and left.split()[4]==str(CGROUP_ROOT)
            and right.split()[0]=="cgroup2"
            for line in mounts for left,sep,right in (line.partition(" - "),)
            if sep and right.split()
        )
        if not valid or not (CGROUP_ROOT/"cgroup.controllers").is_file():
            return False
        path=CGROUP_ROOT/release.cgroup.lstrip("/")
        try:
            path.lstat()
        except FileNotFoundError:
            # The systemd slice parent must actually exist.
            return path.parent.is_dir()
        events=(path/"cgroup.events").read_text().splitlines()
        if events.count("populated 0")!=1 or "populated 1" in events:
            return False
        return not (path/"cgroup.procs").read_text().strip()
    except OSError:
        return False


def listeners(release: Release, run: Callable = read_command) -> list[str]:
    raw=run(["/usr/bin/ss","-Hltnpe",f"( sport = :{release.port} )"])
    return [line for line in raw.splitlines() if line.strip()]


def listener_owners(lines: list[str],port: int) -> tuple[tuple[int,int,int],...]:
    # Every reported listener must match the loopback endpoint and expose an
    # actual socket inode plus owning pid/fd pair.
    owners=set()
    for line in lines:
        fields=line.split()
        if len(fields)<6 or fields[0]!="LISTEN" or fields[3]!=f"127.0.0.1:{port}":
            raise Unknown("unexpected release listener")
        pairs=re.findall(r"\bpid=([0-9]+),fd=([0-9]+)\b",line)
        inodes=re.findall(r"\bino:([0-9]+)\b",line)
        if not pairs or len(inodes)!=1 or int(inodes[0])<=0 or any(int(p)<=1 for p,_ in pairs):
            raise Unknown("listener ownership unavailable")
        owners.update((int(p),int(fd),int(inodes[0])) for p,fd in pairs)
    return tuple(sorted(owners))


def socket_owned(owner: tuple[int,int,int]) -> bool:
    pid,fd,inode=owner
    try:
        return str((PROC/str(pid)/"fd"/str(fd)).readlink())==f"socket:[{inode}]"
    except OSError:
        return False


def observe(release: Release, *, run=read_command, marker_check=marker,
            process_check=process_identity, empty_check=cgroup_empty, socket_check=socket_owned) -> dict:
    marker_check(release)
    first=unit_state(release,run)
    lines=listeners(release,run)
    if first["ActiveState"]=="active" and first["SubState"]=="running":
        try:
            pid=int(first["MainPID"])
        except ValueError as exc:
            raise Unknown("invalid main PID") from exc
        owners=listener_owners(lines,release.port)
        pids=tuple(sorted({p for p,_,_ in owners}))
        identities={p:process_check(p,release) for p in set((pid,*pids))}
        if (first["ControlGroup"]!=release.cgroup or not pids
                or not re.fullmatch(r"[0-9a-f]{32}",first["InvocationID"])
                or first["InvocationID"]=="0"*32 or not all(identities.values())
                or not all(socket_check(owner) for owner in owners)):
            raise Unknown("running unit or listener identity unverified")
        # This is deliberately not a serving-release or readiness assertion:
        # it has no application attestation and does not observe ingress.
        result={"state":"unit-local-listener-present","release":release.sha,"port":release.port,
                "unit":release.unit,"main_pid":pid,"listener_pids":list(pids)}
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
    if result["state"]=="unit-local-listener-present":
        if (any(process_check(p,release)!=identity for p,identity in identities.items())
                or not all(socket_check(owner) for owner in owners)):
            raise Unknown("listener process changed during observation")
    elif not empty_check(release):
        raise Unknown("unit cgroup changed during observation")
    return result


def main():
    import argparse,json
    parser=argparse.ArgumentParser(description="Read-only Entry local unit observation")
    parser.add_argument("sha")
    parser.add_argument("port",type=int)
    args=parser.parse_args()
    try:
        print(json.dumps(observe(Release(args.sha,args.port)),sort_keys=True))
    except (Unknown,ValueError):
        print("Local unit identity not verified.")
        return 1
    return 0


if __name__=="__main__":
    raise SystemExit(main())
