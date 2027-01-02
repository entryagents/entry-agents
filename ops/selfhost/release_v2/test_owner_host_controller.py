"""Source-only native contract tests; no root, network or host operation."""
import copy
from dataclasses import asdict
import tempfile
from pathlib import Path
from types import SimpleNamespace
import stat
import unittest
from unittest.mock import patch, Mock
import owner_host_controller as c
from release_supervisor import Intent, Refused

I = Intent("fixture", "a"*40, "b"*40, "c"*64)

def plan_data():
    result = {"contract_version": 2, "intent": asdict(I), "port": 3005,
              "retained": [{"sha":"d"*40,"port":3004,"unit_sha256":"e"*64,"tree_sha256":"f"*64,"wrapper_sha256":"e"*64}],
              "publishers": {name: {"sha256":"b"*64, "restart": name in c.RESTARTABLE}
                             for name in c.PUBLISHERS},
              "other_units": {"entry-workflow-probe.service":{"sha256":"a"*64,"mode":"observer"}},
              "required_checks":["Workflow unit tests (bun)", "lint-and-typecheck"]}
    for name in ("predecessor_unit_sha256", "candidate_unit_sha256", "migration_unit_sha256",
                 "migration_manifest_sha256", "predecessor_wrapper_sha256", "candidate_wrapper_sha256", "candidate_hosting_sha256", "ingress_config_sha256", "candidate_tree_sha256", "previous_tree_sha256",
                 "nginx_config_sha256", "backup_unit_sha256"):
        result[name] = "a"*64
    return result

class EnrollmentTests(unittest.TestCase):
    def test_exact_plan_generation(self):
        v = plan_data()
        p = c.Plan.parse(I, v)
        self.assertEqual(p.generation, "owner-" + c.digest(v))
        self.assertEqual(p.generation, c.Plan.parse(I, copy.deepcopy(v)).generation)
        v["candidate_tree_sha256"] = "2"*64
        self.assertNotEqual(p.generation, c.Plan.parse(I, v).generation)
        self.assertEqual(p.legacy_flag.name, "legacy-fixture.closed")

    def test_refuse_unenrolled_routing(self):
        cases = []
        for mutate in (
            lambda v: v.update({"arbitrary_command":"bad"}),
            lambda v: v["publishers"].pop("entry-release-broker.service"),
            lambda v: v["publishers"]["entry-app.service"].update({"restart": True}),
            lambda v: v["retained"][0].update({"sha":"b"*40}),
            lambda v: v["retained"][0].update({"port":3005}),
            lambda v: v["other_units"].update({"entry-app-release-1234567.service":
                                                 {"mode":"observer","sha256":"a"*64}}),
            lambda v: v.update({"required_checks":["same","same"]}),
            lambda v: v.update({"contract_version":True}),
        ):
            v=plan_data(); mutate(v); cases.append(v)
        for v in cases:
            with self.assertRaises((Refused, ValueError)):
                c.Plan.parse(I,v)

    def test_fixed_effect_allowlist(self):
        p = c.Plan.parse(I,plan_data())
        with patch.object(c.subprocess, "run") as run:
            for verb, unit in (("restart", p.old.unit), ("start", "ssh.service"),
                               ("stop", "entry-random.service"), ("start","--force")):
                with self.assertRaises(Refused):
                    c.fixed_manager(verb,unit,p)
            run.assert_not_called()
            c.fixed_manager("stop",p.old.unit,p)
            run.assert_called_once()
            self.assertEqual(run.call_args.args[0],[c.SYSTEMCTL,"stop",p.old.unit])

    def test_durable_direct_lock(self):
        with tempfile.TemporaryDirectory() as t:
            root=Path(t); lock=root/"lock"
            j=c.OwnerJournal(root,lock_path=lock)
            self.assertFalse(j.held)
            with j.lock():
                self.assertTrue(j.held)
                with self.assertRaises(Refused):
                    with j.lock(): pass
            self.assertFalse(j.held)

    def test_runtime_group_and_ancestor_access_before_outage(self):
        target=Path("/etc/entry-release-v2/runtime/fixture/app-runtime.json")
        gid=987
        metadata={parent:SimpleNamespace(st_mode=stat.S_IFDIR|0o711,st_uid=0,st_gid=0)
                  for parent in target.parents}
        metadata[target]=SimpleNamespace(st_mode=stat.S_IFREG|0o640,st_uid=0,st_gid=gid,
                                         st_size=64,st_nlink=1)
        access=lambda: c.candidate_runtime_access(target,gid,lstat=metadata.__getitem__,
                                                  listxattr=lambda *a,**kw:[])
        access()
        metadata[target].st_gid=0
        with self.assertRaises(Refused): access()
        metadata[target].st_gid=gid
        metadata[target].st_mode=stat.S_IFREG|0o600
        with self.assertRaises(Refused): access()
        metadata[target].st_mode=stat.S_IFREG|0o640
        parent=Path("/etc/entry-release-v2")
        metadata[parent].st_mode=stat.S_IFDIR|0o700
        with self.assertRaises(Refused): access()
        metadata[parent].st_mode=stat.S_IFDIR|0o750
        metadata[parent].st_gid=gid
        access()
        with self.assertRaises(Refused):
            c.candidate_runtime_access(target,gid,lstat=metadata.__getitem__,
                listxattr=lambda p,**kw:["system.posix_acl_access"] if p==target else [])

    def test_unit_inventory_requires_all_known_units(self):
        p=c.Plan.parse(I, plan_data())
        expected={p.old.unit,p.target.unit,c.BACKUP,*c.PUBLISHERS,
                  "entry-release-migrate-"+I.target+".service",p.retained[0][0].unit,*p.other_units}
        output="\n".join(x+" loaded active running" for x in sorted(expected))
        with patch.object(c,"read_command",return_value=output), patch.object(c,"enrolled_unit",return_value={}):
            self.assertEqual(set(c.unit_inventory(p)),expected)
        with patch.object(c,"read_command",return_value=output+"\nentry-unknown.service loaded active running"):
            with self.assertRaises(Refused): c.unit_inventory(p)

class PhaseTests(unittest.TestCase):
    def setUp(self):
        self.p=c.Plan.parse(I,plan_data())
        self.j=Mock(held=True)
        self.db=Mock()
        self.fence=Mock()
        self.permissions=Mock()
        self.a=c.OwnerAdapter(self.j,self.db,self.fence,self.permissions)
        self.a.plan=Mock(return_value=self.p)
        self.a.pending=Mock()

    def test_read_only_apply_has_no_effect(self):
        for step in ("preflight","drain","verify_schema","verify_public"):
            with patch.object(c,"fixed_manager") as run, patch.object(c,"set_flag") as flag:
                self.a.apply(I,self.p.generation,step)
                run.assert_not_called(); flag.assert_not_called()
        self.db.assert_not_called()

    def test_retained_stop_then_role_fence(self):
        events=[]
        with patch.object(c,"require_flag"), patch.object(c,"external_state"), patch.object(c,"publisher_state"), patch.object(c,"verify_tree"), patch.object(c,"verify_wrapper"), \
             patch.object(c,"enrolled_unit",return_value={"ActiveState":"active","SubState":"running","MainPID":"12"}), \
             patch.object(c,"fixed_manager",side_effect=lambda *a,**k:events.append("stop")), \
             patch.object(c,"legacy_state",side_effect=lambda *a,**k:events.append("local-excluded")):
            self.fence.close.side_effect=lambda *a:events.append("close-db")
            self.fence.verify_closed.side_effect=lambda *a:events.append("verify-db")
            self.a.apply(I,self.p.generation,"stop_retained_writers")
        self.assertEqual(events,["stop","local-excluded","close-db","verify-db"])

    def test_exact_post_migration_grant_precedes_candidate_open(self):
        events=[]
        self.fence.verify_closed.side_effect=lambda *a:events.append("closed")
        self.permissions.apply.side_effect=lambda *a:events.append("grant")
        self.fence.open_candidate.side_effect=lambda *a:events.append("open")
        self.fence.verify_candidate.side_effect=lambda *a:events.append("verify")
        with patch.object(c,"FixedSystemdEffects") as effects, patch.object(c,"effect_command",side_effect=lambda *a:events.append("start")):
            self.a.effects(self.p)
            run=effects.call_args.kwargs["run"]
            run("start",self.p.target.unit)
        self.assertEqual(events,["closed","grant","open","verify","start"])

    def test_grant_failure_keeps_candidate_connection_closed(self):
        self.permissions.apply.side_effect=Refused("fixture exact grant refused")
        with patch.object(c,"FixedSystemdEffects") as effects, patch.object(c,"effect_command") as command:
            self.a.effects(self.p)
            run=effects.call_args.kwargs["run"]
            with self.assertRaises(Refused):
                run("start",self.p.target.unit)
            command.assert_not_called()
        self.fence.open_candidate.assert_not_called()

    def test_recovery_forbids_candidate_start_even_pending(self):
        self.j.read.return_value={"intent":asdict(I),"generation":self.p.generation,
            "confirmed":[],"pending":"start_candidate"}
        with self.assertRaises(Refused):
            self.a.verify_recovery_authority(I,self.p.generation,"restore_predecessor")
        self.db.assert_not_called()

    def test_failed_close_restores_only_stopped_prior_units(self):
        old=self.p.old.unit; retained=self.p.retained[0][0].unit
        self.a.recovery_writer_state=Mock(return_value={old:{"state":"unit-local-listener-present"},
                                                         retained:{"state":"stopped-local"}})
        with patch.object(c,"set_flag"), patch.object(c,"external_state"), patch.object(c,"publisher_state"), patch.object(c,"require_flag"), patch.object(c,"enrolled_unit"), patch.object(c,"verify_wrapper"), patch.object(c,"fixed_manager") as run:
            self.a.apply(I,self.p.generation,"restore_predecessor")
            run.assert_called_once_with("start",retained,self.p)
        self.fence.restore_legacy.assert_called_once_with(I,self.p.generation)

if __name__=="__main__":
    unittest.main()
