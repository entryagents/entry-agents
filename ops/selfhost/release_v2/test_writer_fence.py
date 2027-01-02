import copy
import unittest
from types import SimpleNamespace
from database_writer_fence import classify,digest,DatabaseWriterFence,Refused,OBSERVE
from dataclasses import dataclass

@dataclass
class Intent:
    attempt:str="fixture"
    def validate(self): pass

def role(name,oid,connect=True,login=True,**kw):
    r=dict(name=name,oid=oid,login=login,super=False,createrole=False,createdb=False,replication=False,bypassrls=False,connect=connect,membership=0)
    return dict(r,**kw)

def fixture(phase="legacy"):
    baseline=[[1,1,"CONNECT",False],[1,1,"CREATE",False],[1,1,"TEMPORARY",False],[1,4,"CONNECT",False]]
    rec=dict(database="fixture",oid=100,owner={"name":"owner","oid":1},legacy={"name":"legacy","oid":2},candidate={"name":"candidate","oid":3},trusted=[{"name":"owner","oid":1},{"name":"observer","oid":4}],baseline_acl_sha256=digest(baseline),runtime_hosts=["db.example:5432"])
    acl=sorted(baseline+([[1,2,"CONNECT",False]] if phase=="legacy" else [[1,3,"CONNECT",False]] if phase=="candidate" else []))
    row=dict(database="fixture",user="owner",oid=100,owner_oid=1,owner="owner",stats_visible=True,acl=acl,roles=[role("owner",1),role("legacy",2,connect=phase=="legacy"),role("candidate",3,connect=phase=="candidate"),role("observer",4),role("denied",5,connect=False)],sessions=[])
    return rec,row

class Tests(unittest.TestCase):
    def test_phases(self):
        for phase in ("legacy","closed","candidate"):
            rec,row=fixture(phase)
            self.assertEqual(classify(rec,row)[0],phase)
    def test_unsafe(self):
        cases=[
            lambda r,o:o["acl"].append([1,0,"CONNECT",False]),
            lambda r,o:o["roles"][1].update(super=True),
            lambda r,o:o["roles"][1].update(membership=1),
            lambda r,o:o["roles"][4].update(connect=True),
            lambda r,o:o["roles"][1].update(connect=False),
            lambda r,o:o["acl"].append([4,2,"CONNECT",False]),
            lambda r,o:o["acl"].append([1,4,"CREATE",False]),
            lambda r,o:o["sessions"].append([3,"candidate","client backend"]),
            lambda r,o:o.update(stats_visible=False),
            lambda r,o:r.update(candidate=r["owner"]),
            lambda r,o:o["roles"][1].update(oid=20),
            lambda r,o:o["roles"][2].update(connect=True),
            lambda r,o:o["sessions"].append([5,"denied","client backend"]),
        ]
        for mutate in cases:
            rec,row=fixture()
            mutate(rec,row)
            with self.assertRaises(Refused):
                classify(rec,row)
    def test_existing_legacy_connection_preflight_only(self):
        rec,row=fixture()
        row["sessions"].append([2,"legacy","client backend"])
        self.assertEqual(classify(rec,row)[1][2],1)
        with self.assertRaises(Refused): classify(rec,row,before=True)
    def test_transition(self):
        class Memory(DatabaseWriterFence):
            def __init__(self):
                rec,row=fixture()
                super().__init__(dict(intent={"attempt":"fixture"},generation="g",app=rec,world=rec,runtime={k:"a"*64 for k in ("legacy_app_sha256","legacy_world_sha256","candidate_app_sha256","candidate_world_sha256")}),verify_runtime=False)
                self.rows={"app":copy.deepcopy(row),"world":copy.deepcopy(row)};self.calls=[]
            def _observe(self,scope): return self.rows[scope]
            def _run(self,scope,sql):
                self.calls.append((scope,sql))
                phase,_=classify(self.config[scope],self.rows[scope])
                want={"legacy":"closed","closed":"candidate" if 'TO "candidate"' in sql else "legacy"}[phase]
                self.rows[scope]=fixture(want)[1]
                return b""
        i=Intent(); f=Memory()
        f.preflight(i,"g"); f.close(i,"g"); f.verify_closed(i,"g")
        f.open_candidate(i,"g"); f.verify_candidate(i,"g")
        with self.assertRaises(Refused): f.restore_legacy(i,"g")
        self.assertEqual(len(f.calls),4)
        f=Memory();f.rows["app"]=fixture("closed")[1]
        f.restore_legacy(i,"g"); self.assertEqual(len(f.calls),1)
        f.verify_legacy_open(i,"g")
        f=Memory();f.rows["app"]["sessions"].append([2,"legacy","client backend"])
        f.restore_legacy(i,"g"); self.assertEqual(f.calls,[])
        with self.assertRaises(Refused): f.preflight(i,"wrong")
    def test_no_effect_when_either_scope_bad(self):
        from unittest.mock import MagicMock
        rec,row=fixture()
        f=DatabaseWriterFence(dict(intent={"attempt":"fixture"},generation="g",app=rec,world=rec,runtime={k:"a"*64 for k in ("legacy_app_sha256","legacy_world_sha256","candidate_app_sha256","candidate_world_sha256")}),verify_runtime=False)
        broken=copy.deepcopy(row);broken["stats_visible"]=False
        f._observe=MagicMock(side_effect=[row,broken]);f._run=MagicMock()
        with self.assertRaises(Refused): f.close(Intent(),"g")
        f._run.assert_not_called()

if __name__=="__main__": unittest.main()
