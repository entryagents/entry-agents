import contextlib
import hashlib
import unittest
from unittest.mock import patch
import subprocess
import os
import stat
from types import SimpleNamespace

from release_supervisor import Intent, Refused
from systemd_observation import Release
from systemd_effects import (RegisteredUnits, FixedSystemdEffects,
                             migration_unit_source, effect_command, SYSTEMCTL,
                             SHOW_KEYS, UNIT_ROOT, NODE, migration_executor_access, capsule_directory, _verify_capsule)

INTENT = Intent("fixture", "1"*40, "2"*40, "3"*64)
GEN = "fixture-1"
PORT = 30301


class Fixture:
    def __init__(self):
        self.prev = Release(INTENT.previous, PORT)
        self.target = Release(INTENT.target, PORT)
        self.migration = "entry-release-migrate-" + INTENT.target + ".service"
        self.digests = {
            self.prev.unit: "4"*64, self.target.unit: "5"*64,
            self.migration: hashlib.sha256(migration_unit_source(self.target)).hexdigest(),
        }
        self.reg = RegisteredUnits(INTENT, GEN, PORT, *self.digests.values(), "8"*64)
        self.meta = {r.unit: self.web_meta(r) for r in (self.prev, self.target)}
        self.meta[self.migration] = dict(self.meta[self.target.unit],
            Id=self.migration, FragmentPath=str(UNIT_ROOT / self.migration),
            User="993", Group="984", Type="oneshot", Restart="no", WorkingDirectory=str(capsule_directory(self.target)),
            UnitFileState="static", RemainAfterExit="no")
        self.states = {self.prev.sha: "unit-local-listener-present",
                       self.target.sha: "stopped-local"}
        self.effects = []
        self.events = []
        self.guard_denied = False
        self.held = False
        self.raise_effect = False
        self.empty_cgroup = True
        self.env_ok = True
        self.access_ok = True
        self.capsule_ok = True
        self.boundary = FixedSystemdEffects(self.reg, self.hold,
             digest=self.digest, show=self.show, observation=self.observe,
             run=self.run, marker_check=self.marker, empty_check=self.empty, env_check=self.env_check, access_check=self.access_check, capsule_check=self.capsule_check)

    def web_meta(self, r):
        return dict(Id=r.unit, LoadState="loaded", FragmentPath=str(UNIT_ROOT / r.unit),
            DropInPaths="", NeedDaemonReload="no", ActiveState="inactive",
            SubState="dead", MainPID="0", WorkingDirectory=str(r.cwd),
            User="entryapp", Group="entryapp", Type="simple", Restart="on-failure",
            KillMode="control-group", UnitFileState="disabled", RemainAfterExit="no", Job="")

    @contextlib.contextmanager
    def hold(self, intent, generation, step):
        if self.guard_denied:
            raise Refused("fixture fence unavailable")
        self.events.append(("guard", intent, generation, step))
        self.held = True
        try:
            yield
        finally:
            self.held = False
            self.events.append(("released", step))

    def digest(self, unit):
        assert self.held
        return self.digests[unit]

    def show(self, unit):
        under_guard = self.held
        assert under_guard
        return self.meta[unit]

    def marker(self, release):
        assert self.held

    def env_check(self, release):
        assert self.held
        if not self.env_ok:
            raise Refused("unsafe migration env metadata")

    def access_check(self, release):
        assert self.held
        if not self.access_ok:
            raise Refused("migration executor access unavailable")

    def capsule_check(self, release, digest):
        assert self.held
        assert release == self.target and digest == self.reg.migration_manifest_sha256
        if not self.capsule_ok:
            raise Refused("migration capsule unavailable")

    def empty(self, release):
        assert self.held
        return self.empty_cgroup

    def observe(self, release):
        assert self.held
        return {"state": self.states[release.sha], "release": release.sha,
                "port": release.port, "unit": release.unit}

    def run(self, verb, unit):
        assert self.held
        self.effects.append((verb, unit))
        if self.raise_effect:
            raise Refused("lost acknowledgement")

    def apply(self, step):
        return self.boundary.apply(INTENT, GEN, step)


class EffectsTests(unittest.TestCase):
    def test_preflight_proves_registered_inputs_without_effects(self):
        f = Fixture()
        f.boundary.check_preflight(INTENT, GEN)
        self.assertEqual(f.effects, [])
        self.assertEqual(f.events[0][-1], "preflight")
        for field in ("capsule_ok", "access_ok", "env_ok", "empty_cgroup"):
            f = Fixture(); setattr(f, field, False)
            with self.subTest(field=field):
                with self.assertRaises(Refused): f.boundary.check_preflight(INTENT, GEN)
                self.assertEqual(f.effects, [])
        f = Fixture(); f.guard_denied = True
        with self.assertRaises(Refused): f.boundary.check_preflight(INTENT, GEN)
        self.assertEqual(f.events, [])
        with self.assertRaises(Refused): f.boundary.check_preflight(INTENT, "wrong")

    def test_effects_use_exact_fixed_commands_in_guard_order(self):
        f = Fixture()
        f.apply("stop_predecessor_web")
        f.states[f.prev.sha] = "stopped-local"
        f.apply("migrate")
        f.apply("start_candidate")
        self.assertEqual(f.effects, [("stop", f.prev.unit), ("start", f.migration),
                                    ("start", f.target.unit)])
        self.assertFalse(f.held)
        self.assertEqual(len(f.events), 6)

    def test_denied_guard_never_reads_or_effects(self):
        f = Fixture(); f.guard_denied = True
        with self.assertRaises(Refused): f.apply("stop_predecessor_web")
        self.assertEqual(f.effects, []); self.assertEqual(f.events, [])

    def test_unsupported_or_wrong_intent_never_effects(self):
        f = Fixture()
        for i,g,s in ((INTENT,"other","migrate"), (Intent("other",INTENT.previous,INTENT.target,INTENT.artifact),GEN,"migrate"),
                      (INTENT,GEN,"restore_predecessor")):
            with self.subTest(step=s):
                with self.assertRaises(Refused): f.boundary.apply(i,g,s)
        self.assertEqual(f.effects, []); self.assertEqual(f.events, [])

    def test_target_not_ready_prevents_predecessor_stop(self):
        for bad in ({"LoadState":"not-found"}, {"DropInPaths":"/tmp/dropin"},
                    {"NeedDaemonReload":"yes"}, {"FragmentPath":"/tmp/unit"},
                    {"WorkingDirectory":"/tmp/elsewhere"}, {"User":"root"}):
            f=Fixture(); f.meta[f.target.unit].update(bad)
            with self.subTest(bad=bad):
                with self.assertRaises(Refused): f.apply("stop_predecessor_web")
                self.assertEqual(f.effects, [])

    def test_candidate_must_be_inactive_and_cgroup_empty_before_stop(self):
        for field,value in (("ActiveState","active"),("SubState","failed"),("MainPID","42")):
            f=Fixture(); f.meta[f.target.unit][field]=value
            with self.assertRaises(Refused): f.apply("stop_predecessor_web")
            self.assertEqual(f.effects,[])
        f=Fixture(); f.empty_cgroup=False
        with self.assertRaises(Refused): f.apply("stop_predecessor_web")
        self.assertEqual(f.effects,[])

    def test_predecessor_must_be_verified_stopped_before_migrate_or_start(self):
        f=Fixture()
        for step in ("migrate","start_candidate"):
            with self.subTest(step=step):
                with self.assertRaises(Refused): f.apply(step)
        self.assertEqual(f.effects, [])

    def test_target_must_be_verified_stopped_for_migrate_or_start(self):
        f=Fixture(); f.states[f.prev.sha]="stopped-local"
        f.states[f.target.sha]="unit-local-listener-present"
        for step in ("migrate","start_candidate"):
            with self.subTest(step=step):
                with self.assertRaises(Refused): f.apply(step)
        self.assertEqual(f.effects, [])

    def test_mutated_or_mismatched_units_never_effect(self):
        f=Fixture(); f.digests[f.target.unit]="6"*64
        with self.assertRaises(Refused): f.apply("stop_predecessor_web")
        self.assertEqual(f.effects, [])
        f=Fixture(); f.states[f.prev.sha]="stopped-local"; f.digests[f.migration]="7"*64
        with self.assertRaises(Refused): f.apply("migrate")
        self.assertEqual(f.effects, [])

    def test_migration_requires_fixed_dedicated_inactive_oneshot(self):
        for bad in ({"User":"root"}, {"Group":"root"}, {"Type":"simple"},
                    {"Restart":"always"}, {"UnitFileState":"enabled"},
                    {"RemainAfterExit":"yes"}, {"ActiveState":"active"},
                    {"SubState":"failed"}, {"MainPID":"42"}):
            f=Fixture(); f.states[f.prev.sha]="stopped-local"
            f.meta[f.migration].update(bad)
            with self.subTest(bad=bad):
                with self.assertRaises(Refused): f.apply("migrate")
                self.assertEqual(f.effects, [])

    def test_queued_job_is_not_stopped_or_ready(self):
        for step in ("stop_predecessor_web", "migrate", "start_candidate"):
            for unit_kind in ("prev", "target", "migration"):
                f=Fixture()
                if step!="stop_predecessor_web": f.states[f.prev.sha]="stopped-local"
                unit=f.migration if unit_kind=="migration" else getattr(f,unit_kind).unit
                f.meta[unit]["Job"]="123"
                with self.subTest(unit=unit, step=step), self.assertRaises(Refused):
                    f.apply(step)
                self.assertEqual(f.effects, [])

    def test_missing_or_mismatched_capsule_never_effects(self):
        f=Fixture(); f.capsule_ok=False
        with self.assertRaises(Refused): f.apply("stop_predecessor_web")
        self.assertEqual(f.effects, [])
        f.states[f.prev.sha]="stopped-local"
        with self.assertRaises(Refused): f.apply("migrate")
        self.assertEqual(f.effects, [])

    def test_migration_access_failure_keeps_predecessor_running(self):
        f=Fixture(); f.access_ok=False
        with self.assertRaises(Refused): f.apply("stop_predecessor_web")
        self.assertEqual(f.effects, [])
        f.states[f.prev.sha]="stopped-local"
        with self.assertRaises(Refused): f.apply("migrate")
        self.assertEqual(f.effects, [])

    def test_native_mode_owner_group_mismatch_and_acl(self):
        r=Release(INTENT.target, PORT)
        def fixture(group=996, acl=False, groups=(984,)):
            def lstat(p):
                # Native os.stat_result and stat mode semantics for the actual
                # staged root:entryapp 0750 shape (dedicated UID/GID 993/984).
                is_file = str(p)==NODE or p.name in ("migrate.ts","_journal.json")
                mode=(stat.S_IFREG|0o755) if is_file else (stat.S_IFDIR|0o755)
                gid=0
                if p==capsule_directory(r):
                    mode=stat.S_IFDIR|0o750
                    gid=group
                return os.stat_result((mode,0,0,1,0,gid,0,0,0,0))
            return dict(lstat=lstat, listxattr=lambda p, **kw: ["system.posix_acl_access"] if acl and p==capsule_directory(r) else [],
                        getpwuid=lambda uid: SimpleNamespace(pw_uid=993,pw_gid=984,pw_name="fixture-executor"),
                        getgrouplist=lambda name,gid: groups)
        with self.assertRaisesRegex(Refused,"cannot read/traverse"):
            migration_executor_access(r, **fixture())
        migration_executor_access(r, **fixture(group=984))
        with self.assertRaises(Refused):
            migration_executor_access(r, **fixture(group=984,acl=True))
        with self.assertRaises(Refused):
            migration_executor_access(r, **fixture(group=984,groups=(984,996)))

    def test_unsafe_migration_environment_blocks_effect(self):
        f=Fixture(); f.states[f.prev.sha]="stopped-local"; f.env_ok=False
        with self.assertRaises(Refused): f.apply("migrate")
        self.assertEqual(f.effects,[])

    def test_ambiguous_acknowledgement_not_replayed_within_call(self):
        f=Fixture(); f.raise_effect=True
        with self.assertRaises(Refused): f.apply("stop_predecessor_web")
        self.assertEqual(f.effects,[("stop",f.prev.unit)])
        self.assertFalse(f.held)

    def test_migration_source_has_fixed_command_and_no_direct_secret_value(self):
        f=Fixture(); unit=migration_unit_source(f.target).decode()
        self.assertIn("WorkingDirectory="+str(capsule_directory(f.target))+"\n",unit)
        self.assertIn("ExecStart="+NODE+" lib/db/migrate.ts\n",unit)
        self.assertIn("Environment=ENTRY_BOUNDED_RELEASE_MIGRATION=1\n",unit)
        self.assertIn("EnvironmentFile=/etc/entry-release-v2/migration-"+INTENT.target+".env\n",unit)
        self.assertIn("User=993\nGroup=984\n", unit)
        self.assertIn("Type=oneshot\n",unit)
        self.assertNotIn("postgres://",unit)
        self.assertNotIn("[Install]",unit)

    def test_systemctl_call_has_clean_environment_and_one_attempt(self):
        f=Fixture()
        with patch("systemd_effects.subprocess.run", side_effect=subprocess.TimeoutExpired("systemctl",125)) as run:
            with self.assertRaises(Refused): effect_command("start",f.migration)
            self.assertEqual(run.call_count,1)
            args,kw=run.call_args
            self.assertEqual(args[0], [SYSTEMCTL,"start",f.migration])
            self.assertEqual(set(kw["env"]), {"PATH","LANG"})
            self.assertTrue(kw["close_fds"])
            self.assertEqual(kw["timeout"],125)

    def test_effect_command_refuses_arbitrary_service_or_option(self):
        with patch("systemd_effects.subprocess.run") as run:
            for unit in ("--force", "other.service", "entry-app-release-../abc.service"):
                with self.assertRaises(Refused): effect_command("start",unit)
            run.assert_not_called()

    def test_same_short_sha_collision_refused(self):
        bad=Intent("fixture","1234567"+"1"*33,"1234567"+"2"*33,"3"*64)
        with self.assertRaises(Refused): RegisteredUnits(bad,GEN,PORT,"4"*64,"5"*64,"6"*64,"8"*64)


if __name__ == "__main__":
    unittest.main()
