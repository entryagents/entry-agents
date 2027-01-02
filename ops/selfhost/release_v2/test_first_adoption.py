"""First-adoption source conformance; synthetic host/credential fixtures."""
from dataclasses import asdict
import copy
import hashlib
import json
import subprocess
import tempfile
import time
from pathlib import Path
import unittest
from unittest.mock import Mock,patch
from types import SimpleNamespace

import first_adoption as a
import adoption_consumers as consumers
import owner_host_controller as host
from release_supervisor import Intent,Refused
from test_owner_host_controller import plan_data,I

def config():
    v=plan_data()
    v["adoption_sha256"]="f"*64
    return v

def role_config():
    return {"database":"fixture_db","oid":10,"owner":{"name":"fixture_owner","oid":11},
            "runtime_hosts":["db.example:5432"],"legacy":{"name":"legacy","oid":12},
            "candidate":{"name":"candidate","oid":13}}

def runtime(password="synthetic"):
    u="postgresql://fixture_owner:"+password+"@db.example:5432/fixture_db?sslmode=require"
    app=json.dumps({"POSTGRES_URL":u,"DATABASE_URL":u,"DATABASE_URL_UNPOOLED":u,
                    "GITHUB_APP_PRIVATE_KEY":"fixture\nkey","PROVIDER_API_KEY":"fixture"}).encode()
    world=("WORKFLOW_POSTGRES_URL="+u+"\nWORKFLOW_POSTGRES_ENCRYPTION_KEYS='fixture-only'\n"
           "WORKFLOW_POSTGRES_JOB_PREFIX=fixture\n").encode()
    return app,world,u

class Credentials(unittest.TestCase):
    def test_exact_identity_and_negative_auth_not_timeout(self):
        rec=role_config();_,_,url=runtime()
        valid=SimpleNamespace(returncode=0,stderr=b"",stdout=json.dumps({
            "db":"fixture_db","db_oid":10,"owner_oid":11,"user":"fixture_owner","user_oid":11}).encode())
        denied=SimpleNamespace(returncode=2,stdout=b"",stderr=b'psql: FATAL: password authentication failed for user "fixture_owner"')
        timed=SimpleNamespace(returncode=2,stdout=b"",stderr=b"connection timed out")
        with patch.object(a.subprocess,"run",return_value=valid) as run:
            self.assertEqual(a.credential_observation(url,rec),"authenticated-owner")
            self.assertNotIn("synthetic",repr(run.call_args.args))
            self.assertEqual(run.call_args.kwargs["env"]["PGUSER"],"fixture_owner")
            with self.assertRaises(Refused):a.credential_observation(url,rec,invalid=True)
        with patch.object(a.subprocess,"run",return_value=denied):
            self.assertEqual(a.credential_observation(url,rec,invalid=True),"password-authentication-refused")
            with self.assertRaises(Refused):a.credential_observation(url,rec)
        with patch.object(a.subprocess,"run",return_value=timed):
            with self.assertRaises(Refused):a.credential_observation(url,rec,invalid=True)

    def test_preserves_non_database_settings(self):
        old_app,old_world,_=runtime("synthetic")
        new_app,new_world,_=runtime("rotated")
        a.preserve_runtime(old_app,old_world,new_app,new_world)
        changed=json.loads(new_app);changed["PROVIDER_API_KEY"]="different"
        with self.assertRaises(Refused):a.preserve_runtime(old_app,old_world,json.dumps(changed).encode(),new_world)
        with self.assertRaises(Refused):a.preserve_runtime(old_app,old_world,new_app,new_world.replace(b"fixture-only",b"changed"))
        changed=json.loads(new_app);changed["DATABASE_URL"]=changed["DATABASE_URL"].replace("db.example","other.example")
        with self.assertRaises(Refused):a.preserve_runtime(old_app,old_world,json.dumps(changed).encode(),new_world)

    def test_candidate_continuity_checked_before_and_after_install(self):
        original=runtime("synthetic")[:2]
        legacy=runtime("fixture123")[:2]
        candidate=runtime("fixture456")[:2]
        obj=object.__new__(a.FirstAdoption)
        obj.p=host.Plan.parse(I,config())
        obj.runtime=Mock(side_effect=lambda name:original if name=="original" else legacy)
        for installed in (False,True):
            for candidate_files in (
                candidate,
                (candidate[0],candidate[1].replace(b"fixture-only",b"wrong-key")),
                (candidate[0],candidate[1].replace(b"JOB_PREFIX=fixture",b"JOB_PREFIX=wrong")),
                (candidate[0].replace(b'"PROVIDER_API_KEY": "fixture"',b'"PROVIDER_API_KEY": "wrong"'),candidate[1]),
            ):
                cfg={"runtime":{f"{kind}_{part}_sha256":a.raw_hash(raw)
                    for kind,files in (("legacy",legacy),("candidate",candidate_files))
                    for part,raw in zip(("app","world"),files,strict=True)}}
                obj.config={k:v for k,v in cfg["runtime"].items() if k.startswith("legacy")}
                obj.a=SimpleNamespace(fence=SimpleNamespace(config=cfg))
                def read(path,limit):
                    return (legacy if str(path).startswith("/etc/entry-app/") else candidate_files)[path.name=="workflow.env"]
                with patch.object(host,"file_bytes",side_effect=read),patch.object(a,"bind_dormant_passwords"):
                    if candidate_files==candidate:
                        obj.writer_password_binding(installed=installed)
                    else:
                        with self.assertRaises(Refused):obj.writer_password_binding(installed=installed)
        with self.assertRaises(Refused):
            a.preserve_runtime(*original,*candidate,allowed_app_changes=frozenset({"PROVIDER_API_KEY"}))

    def test_dormant_passwords_and_owner_password_rotation_exact(self):
        rec=role_config();rec["candidate"]={"name":"candidate","oid":13}
        cfg={"app":rec,"world":rec}
        good="postgresql://candidate:"+"a"*64+"@db.example:5432/fixture_db?sslmode=require"
        bad=good.replace("a"*64,"b"*64)
        urls={"app":[good,good,good],"world":[good]}
        a.bind_dormant_passwords(urls,cfg,"candidate",lambda name:b"a"*64+b"\n")
        with self.assertRaises(Refused):
            a.bind_dormant_passwords({**urls,"world":[bad]},cfg,"candidate",lambda name:b"a"*64+b"\n")
        old_app,old_world,_=runtime("synthetic")
        new_app,new_world,_=runtime("rotated")
        a.distinct_passwords(a.urls_from(old_app,old_world),a.urls_from(new_app,new_world))
        with self.assertRaises(Refused):a.distinct_passwords(a.urls_from(old_app,old_world),a.urls_from(old_app,old_world))

    def test_live_env_requires_exact_relevant_values(self):
        app,world,_=runtime()
        expected=a.prior_listener_values(app,world)
        raw=b"\x00".join(k.encode()+b"="+v.encode() for k,v in expected.items())+b"\x00UNRELATED=fixture\x00"
        a.verify_env_values(raw,expected)
        with self.assertRaises(Refused):a.verify_env_values(raw+b"POSTGRES_URL=wrong\x00",expected)
        with self.assertRaises(Refused):a.verify_env_values(raw.replace(b"fixture-only",b"changed"),expected)
        with self.assertRaises(Refused):a.verify_env_values(raw.replace(b"POSTGRES_URL=",b"OTHER_URL="),expected)

class StateTests(unittest.TestCase):
    def test_real_private_journal_and_prior_digest(self):
        p=host.Plan.parse(I,config())
        with tempfile.TemporaryDirectory() as t:
            j=host.OwnerJournal(Path(t),lock_path=Path(t)/"lock")
            st=a.AdoptionState(j,p)
            evidence={"verified":"fixture"}
            value={"version":1,"intent":asdict(p.intent),"generation":p.generation,
                   "prior":a.digest(evidence),"prior_evidence":evidence,"confirmed":[],
                   "pending":None,"recovery":None}
            with self.assertRaises(Refused):st.read()
            with j.lock():
                self.assertIsNone(st.read())
                st.write(value)
                self.assertEqual(st.read(),value)
                invalid=copy.deepcopy(value);invalid["prior_evidence"]["verified"]="forged"
                with self.assertRaises(Refused):st.write(invalid)
                invalid=copy.deepcopy(value);invalid["confirmed"]=[{"step":"stop_retained","evidence":"a"*64}]
                with self.assertRaises(Refused):st.write(invalid)
                self.assertEqual(st.read(),value)

    def new_adoption(self):
        p=host.Plan.parse(I,config())
        # No host/config reads in state-machine fixture, only exact state.
        obj=object.__new__(a.FirstAdoption)
        obj.p=p;obj.require_no_main=Mock()
        obj.initial=Mock(return_value={"prior":"verified","consumers":{},"access_scope":{}})
        obj.actual_original=Mock();obj.dormant_stage=Mock();obj.stopped=Mock(return_value={"stopped":"verified"})
        obj.require_original_catalog=Mock();obj.consumer_scope=Mock(return_value={})
        state=Mock();current=None
        def write(v):
            nonlocal current
            current=copy.deepcopy(v)
        state.write.side_effect=write
        state.read.side_effect=lambda:copy.deepcopy(current)
        obj.state=state
        return obj

    def test_uncertain_effect_never_replayed(self):
        obj=self.new_adoption()
        calls=[]
        obj.apply=Mock(side_effect=lambda step:calls.append(step))
        def inspect(step):
            if step=="stop_predecessor":
                raise Refused("fixture stop unknown")
            return {"step":step}
        obj.inspect=Mock(side_effect=inspect)
        with self.assertRaises(Refused):obj.prepare()
        self.assertEqual(calls,["close_admission","drain","stop_predecessor"])
        with self.assertRaises(Refused):obj.prepare()
        self.assertEqual(calls,["close_admission","drain","stop_predecessor"])
        obj.inspect.side_effect=lambda step:{"step":step}
        self.assertIn("prepared",obj.prepare())
        self.assertEqual(calls,["close_admission","drain","stop_predecessor","stop_retained","verify_stopped"])

    def test_prior_dormant_preflight_blocks_before_any_journal_effect(self):
        obj=self.new_adoption()
        obj.initial.side_effect=Refused("fixture dormant password incomplete")
        obj.apply=Mock()
        with self.assertRaises(Refused):obj.prepare()
        obj.apply.assert_not_called();obj.state.write.assert_not_called()

class IntegrationTests(unittest.TestCase):
    def test_adoption_preflight_observes_stopped_path(self):
        p=host.Plan.parse(I,config())
        adapter=host.OwnerAdapter(Mock(),Mock(),Mock(),Mock())
        adapter.adoption=Mock()
        adapter.adoption.return_value.ready.return_value={"stopped":True}
        adapter.effects=Mock()
        with patch.object(host,"github_checks",return_value={}),patch.object(host,"unit_inventory"), \
                patch.object(host,"verify_tree"),patch.object(host,"verify_wrapper"), \
                patch.object(host,"verify_candidate_runtime"), \
                patch.object(host,"enrolled_unit",return_value={"Type":"oneshot","Restart":"no",
                    "UnitFileState":"static","ActiveState":"inactive","SubState":"dead","MainPID":"0"}):
            result=adapter.preflight(p)
        self.assertEqual(result["first_adoption"],{"stopped":True})
        adapter.effects.return_value.check_preflight.assert_called_once_with(I,p.generation,already_stopped=True)

    def test_adoption_no_second_stop_or_external_close(self):
        p=host.Plan.parse(I,config())
        adapter=host.OwnerAdapter(Mock(),Mock(),Mock(),Mock())
        adapter.plan=Mock(return_value=p);adapter.pending=Mock()
        with patch.object(host,"external_state"),patch.object(host,"require_flag"),patch.object(host,"publisher_state"), \
                patch.object(host,"set_flag") as flag,patch.object(host,"fixed_manager") as manager:
            adapter.apply(I,p.generation,"close_admission")
            adapter.apply(I,p.generation,"stop_predecessor_web")
            flag.assert_not_called();manager.assert_not_called()
        with self.assertRaises(Refused):adapter.verify_recovery_authority(I,p.generation,"restore_predecessor")

class ConsumerEvidenceTests(unittest.TestCase):
    def setup_values(self):
        cfg={"app":role_config(),"world":role_config()}
        roles=[{"name":"desktop_role","oid":21},{"name":"auth_role","oid":22},
               {"name":"decision_role","oid":23}]
        cfg["app"]["trusted"]=roles
        cfg["world"]["trusted"]=[]
        items=[]
        for index,(name,scope) in enumerate(consumers.REQUIRED.items()):
            distinct=index<3
            items.append({"consumer":name,"scope":scope,
                "status":"distinct-role" if distinct else ("disabled" if name=="vercel-old-deploy" else "no-owner-credential"),
                "role":roles[index] if distinct else None,"runtime_sha256":"a"*64,
                "authority_receipt_sha256":"b"*64,"maintenance":"no-entry-writes"})
        row={"contract_version":1,"intent":asdict(I),"generation":"owner-fixture","phase":"before",
             "policy":consumers.POLICY,"observed_at":int(time.time()),"consumers":items}
        return cfg,row
    def test_signed_inventory_rejects_owner_or_incomplete_scope(self):
        cfg,row=self.setup_values()
        good=consumers.verify_receipt(row,I,"owner-fixture","before",cfg)
        bad=copy.deepcopy(row);bad["consumers"][0]["role"]=cfg["app"]["owner"]
        with self.assertRaises(Refused):consumers.verify_receipt(bad,I,"owner-fixture","before",cfg)
        bad=copy.deepcopy(row);bad["consumers"].pop()
        with self.assertRaises(Refused):consumers.verify_receipt(bad,I,"owner-fixture","before",cfg)
        bad=copy.deepcopy(row);bad["generation"]="wrong"
        with self.assertRaises(Refused):consumers.verify_receipt(bad,I,"owner-fixture","before",cfg)
        changed=copy.deepcopy(good);changed["desktop-backend"]["runtime_sha256"]="c"*64
        with self.assertRaises(Refused):consumers.same_consumers(good,changed)
    def test_real_signature_rejects_tamper(self):
        cfg,row=self.setup_values()
        with tempfile.TemporaryDirectory() as t:
            root=Path(t)/"attempt";root.mkdir()
            key=Path(t)/"consumer-verifier.pub";private=Path(t)/"private.pem"
            subprocess.run(["/usr/bin/openssl","genpkey","-algorithm","RSA","-pkeyopt","rsa_keygen_bits:2048",
                            "-out",str(private)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            subprocess.run(["/usr/bin/openssl","pkey","-in",str(private),"-pubout","-out",str(key)],
                           check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            receipt=root/"consumers-before.json";sig=root/"consumers-before.sig"
            receipt.write_text(json.dumps(row))
            subprocess.run(["/usr/bin/openssl","dgst","-sha256","-sign",str(private),"-out",str(sig),str(receipt)],
                           check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            h=hashlib.sha256(key.read_bytes()).hexdigest()
            with patch.object(consumers,"protected",side_effect=lambda p,*a:p.read_bytes()),patch.object(consumers,"actual_roles"):
                self.assertEqual(len(consumers.signed_receipt(root,h,I,"owner-fixture","before",cfg,
                    {"app":{},"world":{}})),len(consumers.REQUIRED))
                receipt.write_text(json.dumps(row)+" ")
                with self.assertRaises(Refused):
                    consumers.signed_receipt(root,h,I,"owner-fixture","before",cfg,{"app":{},"world":{}})

if __name__=="__main__":unittest.main()
