import "server-only";
import { createHmac } from "node:crypto";
import postgres from "postgres";
import { type IngressConfig, isDedicatedIngressUrl } from "./ingress-config";
import type { IngressIdentity } from "./ingress-session";
import { isBotAction, type BotAction } from "./manifest";

const LIMITS: Record<BotAction, number> = {
  chat: 30,
  generate_pr: 6,
  generate_title: 30,
  commit_message: 12,
  sandbox_create: 10,
  sandbox_delete: 10,
  sandbox_extend: 12,
  session_create: 20,
  child_chat_create: 20,
  transcribe: 12,
  transcribe_token: 10,
  tts: 12,
};
type IngressClient = ReturnType<typeof postgres>;
let store: { url: string; client: IngressClient } | undefined;
const MAX_PENDING = 24;
let pending = 0;
const LIMIT_REACHED = new Error("Ingress limit reached");
export type IngressOutcome = "allowed" | "limited" | "unavailable";
function ingressClient(url: string): IngressClient {
  if (!isDedicatedIngressUrl(url)) throw new Error("Invalid ingress store");
  if (store) {
    if (store.url !== url)
      throw new Error("Ingress store changed; restart required");
    return store.client;
  }
  const parsed = new URL(url);
  const client = postgres({
    host: "127.0.0.1",
    port: Number(parsed.port),
    database: "entry_ingress",
    username: "entry_ingress",
    password: decodeURIComponent(parsed.password),
    ssl: false,
    fetch_types: false,
    target_session_attrs: "read-write",
    max: 2,
    connect_timeout: 3,
    idle_timeout: 15,
    prepare: false,
    connection: { statement_timeout: 3000, lock_timeout: 3000 },
    debug: false,
    onnotice: () => undefined,
  });
  store = { url, client };
  return client;
}
/** Read-only startup preflight. Every admission independently fails closed. */
export async function validateIngressStore(
  config: IngressConfig,
): Promise<void> {
  const client = ingressClient(config.url);
  const pendingCheck = client.begin(async (tx) => {
    const [row] = await tx`select current_user as role,current_database() as db,
      has_table_privilege(current_user,'entry_ingress.request_limits','SELECT') as can_read,
      has_table_privilege(current_user,'entry_ingress.request_limits','INSERT') as can_insert,
      has_column_privilege(current_user,'entry_ingress.request_limits','window_start','UPDATE') as can_window,
      has_column_privilege(current_user,'entry_ingress.request_limits','request_count','UPDATE') as can_count,
      has_column_privilege(current_user,'entry_ingress.request_limits','expires_at','UPDATE') as can_expiry,
      has_table_privilege(current_user,'entry_ingress.request_limits','DELETE') as can_delete,
      has_schema_privilege(current_user,'entry_ingress','CREATE') as can_create,
      (select rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls from pg_roles where rolname=current_user) as privileged,
      exists(select 1 from pg_auth_members m join pg_roles r on m.member=r.oid where r.rolname=current_user) as member`;
    if (
      !row ||
      row.role !== "entry_ingress" ||
      row.db !== "entry_ingress" ||
      !row.can_read ||
      !row.can_insert ||
      !row.can_window ||
      !row.can_count ||
      !row.can_expiry ||
      row.can_delete ||
      row.can_create ||
      row.privileged ||
      row.member
    )
      throw new Error("Invalid ingress role or grants");
    await tx`select scope_digest,window_start,request_count,expires_at from entry_ingress.request_limits limit 0`;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pendingCheck,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Ingress store unavailable")),
          5000,
        );
      }),
    ]);
  } catch {
    throw new Error("Self-host ingress store unavailable or invalid");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
/** Bounded, owner-first atomic minute windows. No partial reservation, no
 * fail-open or process-memory fallback. Late commit after timeout is denied. */
export async function admitIngress(
  config: IngressConfig,
  identity: IngressIdentity,
  action: BotAction,
): Promise<IngressOutcome> {
  if (
    !isBotAction(action) ||
    !identity.userId ||
    !identity.sessionId ||
    identity.userId.length > 256 ||
    identity.sessionId.length > 256 ||
    pending >= MAX_PENDING
  )
    return "unavailable";
  const digest = (parts: string[]) =>
    createHmac("sha256", config.scopeKey)
      .update(JSON.stringify(["entry-ingress-v1", ...parts]))
      .digest("hex");
  const scopes = [
    [digest(["owner", identity.userId]), 120],
    [digest(["session", identity.userId, identity.sessionId]), 60],
    [digest(["action", identity.userId, action]), LIMITS[action]],
  ] as const;
  pending++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const task = (async () => {
    try {
      return await ingressClient(config.url).begin(async (tx) => {
        for (const [key, limit] of scopes) {
          const rows =
            await tx`insert into entry_ingress.request_limits(scope_digest,window_start,request_count,expires_at)
          values(${key},date_trunc('minute',transaction_timestamp()),1,date_trunc('minute',transaction_timestamp())+interval '5 minutes')
          on conflict(scope_digest) do update set window_start=excluded.window_start,
          request_count=case when request_limits.window_start<excluded.window_start then 1 else request_limits.request_count+1 end,
          expires_at=excluded.expires_at where request_limits.window_start<excluded.window_start or
          (request_limits.window_start=excluded.window_start and request_limits.request_count<${limit}) returning scope_digest`;
          if (rows.length !== 1) throw LIMIT_REACHED;
        }
        return "allowed" as const;
      });
    } catch (error) {
      return error === LIMIT_REACHED
        ? ("limited" as const)
        : ("unavailable" as const);
    } finally {
      pending--;
    }
  })();
  try {
    return await Promise.race([
      task,
      new Promise<"unavailable">((resolve) => {
        timer = setTimeout(() => resolve("unavailable"), 5000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
