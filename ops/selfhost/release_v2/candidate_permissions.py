"""Narrow post-0119 grant and read-only exact worker listener evidence.

This separate owner-enrolled service identity can grant only SELECT and INSERT
on the exact 0119 lifetime-binding table, to the separately enrolled candidate
role. No role creation, sequence privilege, blanket table grant, other SQL
effect, credential output, or user-controlled SQL is supported.
"""
from dataclasses import asdict
from pathlib import Path
import re
import subprocess
from release_supervisor import Refused
from database_evidence import ROOT, protected, parse

CONFIG = ROOT / "candidate-0119-grant.json"
SERVICE = ROOT / "candidate-0119-grant-services.conf"
NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}\Z")
EXPECTED_HASH = "b6741f167ca31956a8c8b0971ef739dead893666edaa51ff1ddb019d3c489fbd"
EXPECTED_TIMESTAMP = 1798812685195
EXPECTED_CATALOG = "9ddbc8c73df6ffb9e3d5d0289dbed6ea7de0096ad8df79518b54736f22a8349b"
PRIVILEGES = ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN")
ALLOWED = {"SELECT", "INSERT"}


def fail():
    raise Refused("exact candidate 0119 permissions unverified")


def exact(value, keys):
    if type(value) is not dict or set(value) != set(keys):
        fail()


def role(value):
    exact(value, ("name", "oid"))
    if (type(value["name"]) is not str or not NAME.fullmatch(value["name"])
            or type(value["oid"]) is not int or value["oid"] <= 0):
        fail()


def ident(name):
    if type(name) is not str or not NAME.fullmatch(name):
        fail()
    return '"' + name + '"'


# This is the exact migration's relation-specific catalog digest projection.
# The migration source is already pinned by EXPECTED_HASH. Search path is
# fixed to pg_catalog,public before evaluating pg_get_* definitions.
SHAPE = """
WITH binding AS (
  SELECT c.oid,c.relkind,c.relpersistence,c.relispartition,c.relrowsecurity,c.relforcerowsecurity
  FROM pg_catalog.pg_class c WHERE c.oid='public.chat_queue_materialization_bindings'::regclass
), shape AS (
  SELECT jsonb_build_object(
    'table',(SELECT jsonb_build_array(relkind,relpersistence,relispartition,relrowsecurity,relforcerowsecurity) FROM binding),
    'columns',(SELECT jsonb_agg(jsonb_build_array(a.attnum,a.attname,pg_catalog.format_type(a.atttypid,a.atttypmod),a.attnotnull,pg_catalog.pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated,cn.nspname,co.collname) ORDER BY a.attnum)
      FROM binding b JOIN pg_catalog.pg_attribute a ON a.attrelid=b.oid LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum LEFT JOIN pg_catalog.pg_collation co ON co.oid=a.attcollation LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid=co.collnamespace WHERE a.attnum>0 AND NOT a.attisdropped),
    'constraints',(SELECT jsonb_agg(jsonb_build_array(c.conname,c.contype,c.convalidated,c.condeferrable,c.condeferred,pg_catalog.pg_get_constraintdef(c.oid,false)) ORDER BY c.conname COLLATE "C")
      FROM binding b JOIN pg_catalog.pg_constraint c ON c.conrelid=b.oid WHERE c.contype <> 'n'),
    'indexes',(SELECT jsonb_agg(jsonb_build_array(c.relname,i.indisunique,i.indisprimary,i.indisvalid,i.indisready,i.indislive,pg_catalog.pg_get_indexdef(i.indexrelid),pg_catalog.pg_get_expr(i.indpred,i.indrelid)) ORDER BY c.relname COLLATE "C")
      FROM binding b JOIN pg_catalog.pg_index i ON i.indrelid=b.oid JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid),
    'customTriggers',(SELECT count(*) FROM binding b JOIN pg_catalog.pg_trigger t ON t.tgrelid=b.oid WHERE NOT t.tgisinternal),
    'policies',(SELECT count(*) FROM binding b JOIN pg_catalog.pg_policy p ON p.polrelid=b.oid),
    'eventConstraint',(SELECT jsonb_build_array(c.convalidated,pg_catalog.pg_get_constraintdef(c.oid,false)) FROM pg_catalog.pg_constraint c WHERE c.conrelid='public.chat_continuity_events'::regclass AND c.conname='chat_continuity_event_v1_shape'),
    'eventUniqueIndex',(SELECT jsonb_build_array(i.indisunique,i.indisvalid,i.indisready,i.indislive,pg_catalog.pg_get_indexdef(i.indexrelid)) FROM pg_catalog.pg_index i WHERE i.indexrelid='public.chat_continuity_kind_command_idx'::regclass)
  ) AS data
)
SELECT encode(sha256(convert_to(data::text,'UTF8')),'hex') FROM shape
"""

IDENTITY = """
SELECT jsonb_build_object('database',current_database(),
 'database_oid',d.oid::bigint,'database_owner_oid',d.datdba::bigint,
 'user',current_user,'user_oid',(SELECT oid::bigint FROM pg_roles WHERE rolname=current_user),
 'table_present',to_regclass('public.chat_queue_materialization_bindings') IS NOT NULL)
 FROM pg_database d WHERE d.datname=current_database()
"""


def observation_sql(candidate_oid):
    if type(candidate_oid) is not int or candidate_oid <= 0:
        fail()
    effective = ",".join(
        "jsonb_build_array('" + name + "',has_table_privilege(" + str(candidate_oid) +
        "::oid,c.oid,'" + name + "'),has_table_privilege(" + str(candidate_oid) +
        "::oid,c.oid,'" + name + " WITH GRANT OPTION'))"
        for name in PRIVILEGES)
    return """
SELECT jsonb_build_object('identity',(""" + IDENTITY + """),
 'shape',(""" + SHAPE + """),
 'migration_count',(SELECT count(*) FROM drizzle.__drizzle_migrations WHERE
  created_at=""" + str(EXPECTED_TIMESTAMP) + """ AND hash='""" + EXPECTED_HASH + """'),
 'migration_conflicts',(SELECT count(*) FROM drizzle.__drizzle_migrations WHERE
  (created_at=""" + str(EXPECTED_TIMESTAMP) + """ OR hash='""" + EXPECTED_HASH + """') AND
  (created_at IS DISTINCT FROM """ + str(EXPECTED_TIMESTAMP) + """ OR hash IS DISTINCT FROM '""" + EXPECTED_HASH + """')),
 'relation_owner',c.relowner::bigint,
 'candidate_name',(SELECT rolname FROM pg_roles WHERE oid=""" + str(candidate_oid) + """::oid),
 'foreign_grants',(SELECT count(*) FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
   WHERE a.grantee NOT IN (c.relowner,""" + str(candidate_oid) + """::oid)),
 'column_acl_count',(SELECT count(*) FROM pg_attribute col
   CROSS JOIN LATERAL aclexplode(col.attacl) acl WHERE col.attrelid=c.oid
   AND col.attnum>0 AND NOT col.attisdropped),
 'direct',coalesce((SELECT jsonb_agg(jsonb_build_array(a.grantor::bigint,
  a.privilege_type,a.is_grantable) ORDER BY a.privilege_type)
  FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
  WHERE a.grantee=""" + str(candidate_oid) + """::oid),'[]'::jsonb),
 'effective',jsonb_build_array(""" + effective + """))
FROM pg_class c WHERE c.oid='public.chat_queue_materialization_bindings'::regclass
"""


def classify(row, config, *, completed):
    exact(row, ("identity","shape","migration_count","migration_conflicts",
                "relation_owner","candidate_name","foreign_grants","column_acl_count","direct","effective"))
    check_identity(row["identity"], config, table_present=True)
    if (row["shape"] != EXPECTED_CATALOG or type(row["migration_count"]) is not int
            or row["migration_count"] != 1 or type(row["migration_conflicts"]) is not int
            or row["migration_conflicts"] != 0
            or row["relation_owner"] != config["table_owner"]["oid"]
            or row["candidate_name"] != config["candidate"]["name"]
            or type(row["foreign_grants"]) is not int or row["foreign_grants"] != 0
            or type(row["column_acl_count"]) is not int or row["column_acl_count"] != 0
            or type(row["direct"]) is not list or type(row["effective"]) is not list):
        fail()
    direct = set()
    for value in row["direct"]:
        if (type(value) is not list or len(value) != 3
                or value[0] != config["table_owner"]["oid"]
                or value[1] not in ALLOWED or value[2] is not False or value[1] in direct):
            fail()
        direct.add(value[1])
    effective = set()
    seen = set()
    for value in row["effective"]:
        if (type(value) is not list or len(value) != 3 or value[0] not in PRIVILEGES
                or value[0] in seen or type(value[1]) is not bool or value[2] is not False):
            fail()
        seen.add(value[0])
        if value[1]:
            effective.add(value[0])
    if seen != set(PRIVILEGES) or effective != direct or not direct <= ALLOWED:
        fail()
    if completed and direct != ALLOWED:
        fail()
    return {"relation": "public.chat_queue_materialization_bindings",
            "shape": EXPECTED_CATALOG, "permissions": sorted(direct)}


def check_identity(observed, config, *, table_present):
    exact(observed, ("database","database_oid","database_owner_oid","user","user_oid","table_present"))
    if (observed["database"] != config["database"]["name"]
            or observed["database_oid"] != config["database"]["oid"]
            or observed["database_owner_oid"] != config["database_owner"]["oid"]
            or observed["user"] != config["table_owner"]["name"]
            or observed["user_oid"] != config["table_owner"]["oid"]
            or observed["table_present"] is not table_present):
        fail()


def grant_transaction(config):
    """Preconditions are re-evaluated under exact relation lock in one xact."""
    candidate = config["candidate"]
    role(candidate)
    # Embed only exact owner-enrolled IDs and fixed SQL. Every interpolated
    # textual role/name is separately validated as a restricted identifier.
    for key in ("database", "database_owner", "table_owner"):
        role(config[key])
    obs = observation_sql(candidate["oid"])
    role_name = ident(candidate["name"])
    # Recheck the same SQL evidence before and after the exact GRANT within
    # the transaction. No other relation or privilege can be selected.
    allowed_sql = "'SELECT','INSERT'"
    validation = """
IF evidence IS NULL OR evidence->>'shape' IS DISTINCT FROM '""" + EXPECTED_CATALOG + """'
 OR (evidence->>'migration_count')::int IS DISTINCT FROM 1
 OR (evidence->>'migration_conflicts')::int IS DISTINCT FROM 0
 OR evidence->'identity'->>'database' IS DISTINCT FROM '""" + config["database"]["name"] + """'
 OR (evidence->'identity'->>'database_oid')::bigint IS DISTINCT FROM """ + str(config["database"]["oid"]) + """
 OR (evidence->'identity'->>'database_owner_oid')::bigint IS DISTINCT FROM """ + str(config["database_owner"]["oid"]) + """
 OR evidence->'identity'->>'user' IS DISTINCT FROM '""" + config["table_owner"]["name"] + """'
 OR (evidence->'identity'->>'user_oid')::bigint IS DISTINCT FROM """ + str(config["table_owner"]["oid"]) + """
 OR (evidence->>'relation_owner')::bigint IS DISTINCT FROM """ + str(config["table_owner"]["oid"]) + """
 OR evidence->>'candidate_name' IS DISTINCT FROM '""" + candidate["name"] + """'
 OR (evidence->>'foreign_grants')::bigint IS DISTINCT FROM 0
 OR (evidence->>'column_acl_count')::bigint IS DISTINCT FROM 0
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(evidence->'direct') a WHERE
   (a->>0)::bigint IS DISTINCT FROM """ + str(config["table_owner"]["oid"]) + """
   OR a->>1 NOT IN (""" + allowed_sql + """) OR a->2 IS DISTINCT FROM 'false'::jsonb)
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(evidence->'effective') a WHERE
   a->2 IS DISTINCT FROM 'false'::jsonb
   OR (a->1='true'::jsonb AND (a->>0 NOT IN (""" + allowed_sql + """) OR
       NOT EXISTS(SELECT 1 FROM jsonb_array_elements(evidence->'direct') d WHERE d->>1=a->>0)))
   OR (a->1='false'::jsonb AND EXISTS(SELECT 1 FROM jsonb_array_elements(evidence->'direct') d WHERE d->>1=a->>0)))
THEN RAISE EXCEPTION 'candidate grant scope unverified'; END IF;
"""
    return """BEGIN; SET LOCAL search_path=pg_catalog,public;
LOCK TABLE public.chat_queue_materialization_bindings IN ACCESS EXCLUSIVE MODE NOWAIT;
DO $entry_0119_grant$ DECLARE evidence jsonb; BEGIN
SELECT v INTO evidence FROM (""" + obs + """) AS x(v);
""" + validation + """
GRANT SELECT, INSERT ON TABLE public.chat_queue_materialization_bindings TO """ + role_name + """;
SELECT v INTO evidence FROM (""" + obs + """) AS x(v);
""" + validation + """
IF jsonb_array_length(evidence->'direct') IS DISTINCT FROM 2 THEN
 RAISE EXCEPTION 'candidate grant incomplete'; END IF;
END $entry_0119_grant$;
COMMIT;"""


class Candidate0119Grant:
    def __init__(self, config, db, fence):
        exact(config, ("contract_version","intent","generation","database","database_owner",
                       "candidate","table_owner"))
        if type(config["contract_version"]) is not int or config["contract_version"] != 1:
            fail()
        for key in ("database","database_owner","candidate","table_owner"):
            role(config[key])
        if config["candidate"] == config["table_owner"]:
            fail()
        self.config, self.db, self.fence = config, db, fence

    @classmethod
    def load(cls, db, fence):
        protected(SERVICE, metadata_only=True)
        return cls(parse(protected(CONFIG,65536)), db, fence)

    def bind(self, intent, generation):
        intent.validate()
        c = self.config
        if c["intent"] != asdict(intent) or c["generation"] != generation:
            fail()
        app = self.fence.config["app"]
        if (c["database"] != {"name":app["database"],"oid":app["oid"]}
                or c["database_owner"] != app["owner"] or c["candidate"] != app["candidate"]
                or c["table_owner"] not in app["trusted"]):
            fail()

    def run(self, sql):
        # No public caller chooses SQL. All call sites use fixed projection
        # and exact grant transaction above, bound to private owner enrollment.
        env={"PATH":"/usr/bin:/bin","LANG":"C","PGSERVICEFILE":str(SERVICE),
             "PGCONNECT_TIMEOUT":"10",
             "PGOPTIONS":"-c statement_timeout=10000 -c lock_timeout=1000 -c search_path=pg_catalog,public"}
        try:
            p=subprocess.run(["/usr/bin/psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1",
                              "-d","service=candidate_0119_grant"],
                             input=sql.encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=env,timeout=25,check=True)
        except (OSError,subprocess.SubprocessError):
            fail()
        if len(p.stdout)>65536:
            fail()
        return p.stdout

    def preflight(self,intent,generation):
        self.bind(intent,generation)
        self.db.verify_schema(intent,generation,migrated=False)
        row=parse(self.run("BEGIN READ ONLY;" + IDENTITY + ";COMMIT;"))
        check_identity(row,self.config,table_present=False)
        return {"scope":"0119 SELECT,INSERT", "owner":"verified"}

    def verify(self,intent,generation,*,completed=True):
        self.bind(intent,generation)
        self.db.verify_schema(intent,generation,migrated=True)
        row=parse(self.run("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;"
                           + observation_sql(self.config["candidate"]["oid"])+";COMMIT;"))
        return classify(row,self.config,completed=completed)

    def apply(self,intent,generation):
        self.bind(intent,generation)
        self.fence.verify_closed(intent,generation)
        current=self.verify(intent,generation,completed=False)
        if set(current["permissions"]) != ALLOWED:
            self.run(grant_transaction(self.config))
        self.fence.verify_closed(intent,generation)
        return self.verify(intent,generation)


def worker_listener_sql(oid):
    if type(oid) is not int or oid <= 0:
        fail()
    # Graphile Worker in pinned Workflow World 5.9.0 opens a dedicated idle
    # connection with this exact LISTEN statement. Read aggregate count only.
    return """
SELECT jsonb_build_object('database',current_database(),'user',current_user,
 'oid',(SELECT oid::bigint FROM pg_database WHERE datname=current_database()),
 'stats_visible',pg_has_role(current_user,'pg_read_all_stats','USAGE'),
 'listeners',(SELECT count(*) FROM pg_stat_activity WHERE
 datid=(SELECT oid FROM pg_database WHERE datname=current_database())
 AND usesysid=""" + str(oid) + """::oid AND backend_type='client backend'
 AND client_addr='127.0.0.1'::inet AND state='idle'
 AND query='LISTEN "jobs:insert"; LISTEN "worker:migrate";'))
"""


def verify_worker_listener(db, fence, intent, generation):
    fence.verify_candidate(intent,generation)
    expected=fence.config["world"]["candidate"]["oid"]
    service = ROOT / "db-services.conf"
    protected(service, metadata_only=True)
    env={"PATH":"/usr/bin:/bin","LANG":"C","PGSERVICEFILE":str(service),
         "PGCONNECT_TIMEOUT":"10","PGOPTIONS":"-c statement_timeout=10000 -c lock_timeout=1000 -c search_path=pg_catalog"}
    sql="BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;"+worker_listener_sql(expected)+";COMMIT;"
    try:
        proc=subprocess.run(["/usr/bin/psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1",
            "-d","service=world"],input=sql.encode(),stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,env=env,timeout=20,check=True)
    except (OSError,subprocess.SubprocessError):
        raise Refused("candidate worker observation unavailable") from None
    if len(proc.stdout)>16384:
        fail()
    observed=parse(proc.stdout)
    identity=db.config["world"]
    if type(observed) is not dict or any(observed.get(k)!=value for k,value in identity.items()):
        fail()
    row={k:v for k,v in observed.items() if k not in identity}
    exact(row,("stats_visible","listeners"))
    if row["stats_visible"] is not True or type(row["listeners"]) is not int or row["listeners"] < 1:
        raise Refused("candidate Graphile worker listener not verified")
    # This is actual connection/notification readiness, not successful
    # dispatch of a synthetic job or proof of every Workflow capability.
    return {"graphile_listeners":row["listeners"]}
