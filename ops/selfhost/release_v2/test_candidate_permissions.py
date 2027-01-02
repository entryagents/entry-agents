"""Pure candidate grant classifier/run-order tests. No host or database."""
import copy
import unittest
from dataclasses import asdict
from unittest.mock import Mock
from release_supervisor import Intent,Refused
from candidate_permissions import (Candidate0119Grant,classify,grant_transaction,
    observation_sql,worker_listener_sql,EXPECTED_CATALOG,PRIVILEGES)

I=Intent("fixture","a"*40,"b"*40,"c"*64)
G="owner-fixture"
CFG={"contract_version":1,"intent":asdict(I),"generation":G,
     "database":{"name":"fixture_db","oid":10},"database_owner":{"name":"fixture_owner","oid":11},
     "table_owner":{"name":"fixture_owner","oid":11},"candidate":{"name":"fixture_candidate","oid":12}}
def row(perms=()):
    return {"identity":{"database":"fixture_db","database_oid":10,"database_owner_oid":11,
                        "user":"fixture_owner","user_oid":11,"table_present":True},
            "shape":EXPECTED_CATALOG,"migration_count":1,"migration_conflicts":0,
            "relation_owner":11,"candidate_name":"fixture_candidate","foreign_grants":0,"column_acl_count":0,
            "direct":[[11,p,False] for p in perms],
            "effective":[[p,p in perms,False] for p in PRIVILEGES]}

class Tests(unittest.TestCase):
    def test_exact_privilege_classification(self):
        self.assertEqual(classify(row(),CFG,completed=False)["permissions"],[])
        self.assertEqual(classify(row(("INSERT","SELECT")),CFG,completed=True)["permissions"],["INSERT","SELECT"])
        with self.assertRaises(Refused):classify(row(("SELECT",)),CFG,completed=True)
    def test_refuses_wrong_owner_acl_or_shape(self):
        for mutation in (
            lambda r:r.update({"shape":"0"*64}),
            lambda r:r.update({"migration_conflicts":1}),
            lambda r:r.update({"migration_count":True}),
            lambda r:r.update({"relation_owner":999}),
            lambda r:r.update({"foreign_grants":1}),
            lambda r:r.update({"column_acl_count":1}),
            lambda r:r["identity"].update({"user":"not-owner"}),
            lambda r:r["direct"].append([11,"UPDATE",False]),
            lambda r:r["direct"][0].__setitem__(2,True),
            lambda r:r["effective"][0].__setitem__(2,True),
            lambda r:r["direct"][0].__setitem__(0,999)
        ):
            v=row(("SELECT","INSERT"));mutation(v)
            with self.assertRaises(Refused):classify(v,CFG,completed=True)
    def test_fixed_sql_scope_and_no_injected_names(self):
        sql=grant_transaction(CFG)
        self.assertIn('GRANT SELECT, INSERT ON TABLE public.chat_queue_materialization_bindings TO "fixture_candidate";',sql)
        self.assertNotIn("GRANT ALL",sql)
        self.assertIn("IN ACCESS EXCLUSIVE MODE NOWAIT",sql)
        bad=copy.deepcopy(CFG);bad["candidate"]["name"]='x";drop table chats;--'
        with self.assertRaises(Refused):grant_transaction(bad)
        with self.assertRaises(Refused):worker_listener_sql("1; DROP TABLE x")
        with self.assertRaises(Refused):observation_sql(True)
    def test_effect_fenced_and_idempotent(self):
        db=Mock();fence=Mock();fence.config={"app":{"database":"fixture_db","oid":10,
            "owner":CFG["database_owner"],"candidate":CFG["candidate"],"trusted":[CFG["table_owner"]]}}
        c=Candidate0119Grant(CFG,db,fence)
        events=[]
        fence.verify_closed.side_effect=lambda *a:events.append("closed")
        c.verify=Mock(side_effect=lambda *a,**kw: (events.append("verify") or
            {"permissions":["SELECT","INSERT"] if kw.get("completed",True) else []}))
        c.run=Mock(side_effect=lambda sql:events.append("grant"))
        self.assertEqual(c.apply(I,G)["permissions"],["SELECT","INSERT"])
        self.assertEqual(events,["closed","verify","grant","closed","verify"])
        events.clear();c.verify=Mock(return_value={"permissions":["SELECT","INSERT"]})
        c.apply(I,G);self.assertEqual(events,["closed","closed"])

if __name__=="__main__":unittest.main()
