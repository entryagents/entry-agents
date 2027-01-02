"""Offline review of exact pinned Entry table/sequence/queue ACL scope.

This does not connect, grant, alter roles, emit executable SQL or read secrets.
Input must be a separately captured owner metadata snapshot. The table names
come from the three exact Entry source schema declarations, not the broad
owner privilege inventory. A plan does not establish runtime compatibility.
"""
from __future__ import annotations

LEGACY = frozenset("""
accounts auth_sessions auto_decision_observations automatic_pr_review_requests
automation_memory automation_runs automations benchmark_results benchmark_runs
billing_usage_events billing_webhook_events chat_compaction_attempts
chat_compaction_publication_heads chat_continuity_events chat_continuity_heads
chat_diagnostic_events chat_ingress_attempt_heads chat_ingress_attempts
chat_messages chat_reads chat_segment_handoff_intents chat_steering_inbox chats
client_telemetry_events compaction_checkpoints compaction_events
composio_connected_accounts composio_oauth_attempts composio_sessions
composio_shared_account_grants credit_lots credit_operation_hold_lots
credit_operation_holds credit_transactions email_logs feedback github_installations
github_repo_index image_generation_attempts image_model_policies mcp_servers
model_overrides platform_settings pr_review_runs projects repo_review_configs
review_post_leases sandbox_admissions scheduled_automation_occurrences sessions
shares snap_pilot_consents snap_runtime_dispatches snap_sponsor_budgets
usage_events user_image_model_preferences user_plugins user_preferences
user_secrets users vercel_project_links verification workflow_run_steps
workflow_run_telemetry workflow_runs
""".split())
RETAINED = LEGACY - {"scheduled_automation_occurrences"}
NEW = "chat_queue_materialization_bindings"
CANDIDATE = LEGACY | {NEW}
GRAPHILE_RLS = frozenset(("_private_job_queues","_private_jobs","_private_known_crontabs","_private_tasks"))
WORLD_SCHEMAS = frozenset(("workflow","workflow_drizzle","graphile_worker"))
assert len(RETAINED)==64 and len(LEGACY)==65 and len(CANDIDATE)==66

# Fixed metadata query suggestions. No customer rows or passwords.
RELATIONS_SQL = """
SELECT n.nspname AS schema,c.relname AS name,c.relkind AS kind,
       pg_get_userbyid(c.relowner) AS owner,c.relrowsecurity AS rls,
       c.relforcerowsecurity AS force_rls
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname IN ('public','drizzle','workflow','workflow_drizzle','graphile_worker')
  AND c.relkind IN ('r','p','v','m','S')
ORDER BY 1,2
"""
SEQUENCES_SQL = """
SELECT sn.nspname AS sequence_schema,s.relname AS sequence_name,
 tn.nspname AS table_schema,t.relname AS table_name,a.attname AS column_name,
 pg_get_userbyid(s.relowner) AS owner
FROM pg_class s
JOIN pg_namespace sn ON sn.oid=s.relnamespace
JOIN pg_depend d ON d.classid='pg_class'::regclass AND d.objid=s.oid
 AND d.refclassid='pg_class'::regclass AND d.deptype IN ('a','i')
JOIN pg_class t ON t.oid=d.refobjid
JOIN pg_namespace tn ON tn.oid=t.relnamespace
JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid
WHERE s.relkind='S' AND tn.nspname IN ('public','workflow','graphile_worker')
ORDER BY 1,2,3,4,5
"""
ROLE_EDGES_SQL = """
SELECT pg_get_userbyid(roleid) AS granted,pg_get_userbyid(member) AS member,
       pg_get_userbyid(grantor) AS grantor,admin_option,inherit_option,set_option
FROM pg_auth_members ORDER BY 1,2,3
"""
POLICIES_SQL = """
SELECT schemaname AS schema,tablename AS name,policyname,permissive,roles,cmd,qual,with_check
FROM pg_policies WHERE schemaname IN ('public','workflow','workflow_drizzle','graphile_worker')
ORDER BY 1,2,3
"""

def require(condition, reason):
    if not condition:
        raise ValueError(reason)

def app_scope(relations,sequences,owner,*,migrated=False):
    """Input is only metadata. Return exact DML and associated sequences."""
    wanted=CANDIDATE if migrated else LEGACY
    rows={}
    for r in relations:
        key=(r["schema"],r["name"])
        require(key not in rows,"duplicate relation")
        rows[key]=r
    for name in wanted:
        r=rows.get(("public",name))
        require(r and r["kind"] in ("r","p") and r["owner"]==owner,
                "required Entry table missing or different owner: "+name)
        require(not r["rls"] and not r["force_rls"],"unverified RLS on Entry table: "+name)
    require(migrated or ("public",NEW) not in rows,"unexpected 0119 table before migration")
    sequence_names=[]
    for s in sequences:
        if s["table_schema"]=="public" and s["table_name"] in wanted:
            require(s["sequence_schema"]=="public" and s["owner"]==owner,
                    "unexpected Entry sequence owner/scope")
            r=rows.get((s["sequence_schema"],s["sequence_name"]))
            require(r and r["kind"]=="S" and r["owner"]==owner,"missing associated sequence")
            sequence_names.append(s["sequence_name"])
    require(len(sequence_names)==len(set(sequence_names)),"ambiguous sequence ownership")
    return dict(
        legacy_tables=sorted(LEGACY),candidate_tables=sorted(wanted),
        retained_subset=sorted(RETAINED),
        candidate_only_after_migration=[NEW],
        sequences=sorted(sequence_names),
        ignored_public_relations=sorted(name for (schema,name),r in rows.items()
            if schema=="public" and r["kind"] in ("r","p") and name not in wanted),
        runtime_privileges=["SELECT","INSERT","UPDATE","DELETE"],
        sequence_privileges=["USAGE","SELECT"],
        no_runtime_ddl=True,
    )

def world_scope(relations,policies,owner):
    """Report observed Graphile scope only if the pinned four RLS tables match."""
    rows={}
    for r in relations:
        key=(r["schema"],r["name"])
        require(key not in rows,"duplicate relation")
        rows[key]=r
    found=set()
    for (schema,name),r in rows.items():
        if schema not in WORLD_SCHEMAS:
            continue
        require(r["owner"]==owner,"unverified Workflow relation owner")
        require(not r["force_rls"],"unexpected FORCE RLS")
        if r["rls"]:
            require(schema=="graphile_worker" and name in GRAPHILE_RLS,"unexpected Workflow RLS relation")
            found.add(name)
        require(not (schema=="workflow" and name=="_pgboss_pending_jobs"),"staged legacy queue migration unresolved")
    require(found==GRAPHILE_RLS,"incomplete Graphile RLS shape")
    require(not any(p["schema"]=="graphile_worker" and p["name"] in GRAPHILE_RLS for p in policies),
            "existing Graphile policies require separate reconciliation")
    return dict(
        schema_scope=sorted(WORLD_SCHEMAS),graphile_role_policy_tables=sorted(found),
        requires_exact_world_39_and_graphile_history=True,
        requires_no_pgboss_schema=True,
        runtime_role_policy="role-specific FOR ALL with USING(true), WITH CHECK(true); not PUBLIC",
        no_global_bypassrls=True,
    )

def role_shape(edges,writer,owner,creator_grantor):
    """Only creator's exact inbound admin-only membership is tolerated."""
    relevant=[e for e in edges if writer in (e["granted"],e["member"])]
    require(len(relevant)<=1,"multiple writer memberships")
    for e in relevant:
        require(e==dict(granted=writer,member=owner,grantor=creator_grantor,
                        admin_option=True,inherit_option=False,set_option=False),
                "writer role membership is not isolated admin-only creator edge")
    return True
