import { beforeEach, expect, mock, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

let actor: string | null;
let admin: boolean;
let readCount: number;
let receiptFilters: { sql: string; params: unknown[] }[];
let lookupCount: number;
let conflict: boolean;
let race: boolean;
let missing: boolean;
let status: "waiting" | "reserved" | "uncertain";
let provider:
  | { found: false }
  | { found: true; id: string; name: string; vcpus?: number }
  | Error;
const original = () => ({
  receipt: {
    id: "receipt",
    ownerToken: "private-owner-token",
    machineName: "entry-exact",
    status,
    requestedVcpus: 2,
    updatedAt: new Date(0),
  },
  session: {
    lifecycleVersion: race && readCount > 1 ? 2 : 1,
    status: "running",
    sandboxProvisioningRunId: "private-run",
    snapshotPointerPresent: true,
    updatedAt: new Date(0),
    sandboxState: null,
  },
});
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => (actor ? { user: { id: actor } } : null),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => admin }));
mock.module("@/lib/rate-limit", () => ({
  checkRateLimit: async () => null,
  rateLimitKey: () => "fixture",
}));
mock.module("@entry-agents/sandbox", () => ({
  inspectExistingBoxdMachine: async (name: string) => {
    expect(name).toBe("entry-exact");
    lookupCount++;
    if (provider instanceof Error) throw provider;
    return provider;
  },
}));
mock.module("@/lib/db/client", () => ({
  db: {
    select: (selection: object) => {
      const isReceipt = "receipt" in selection;
      const query = {
        from: () => query,
        innerJoin: () => query,
        where: (filter: SQL) => {
          if (isReceipt)
            receiptFilters.push(new PgDialect().sqlToQuery(filter));
          return query;
        },
        limit: async () => {
          if (!isReceipt) return conflict ? [{ exists: true }] : [];
          readCount++;
          return missing ? [] : [original()];
        },
      };
      return query;
    },
  },
}));
const { GET } = await import("./route");
const request = () =>
  new Request("https://fixture.invalid/?userId=owner&sessionId=session");

beforeEach(() => {
  actor = "admin";
  admin = true;
  readCount = 0;
  lookupCount = 0;
  receiptFilters = [];
  conflict = false;
  race = false;
  missing = false;
  status = "uncertain";
  provider = { found: false };
});
test("non-admin cannot query DB or provider", async () => {
  admin = false;
  expect((await GET(request())).status).toBe(401);
  expect(readCount).toBe(0);
  expect(lookupCount).toBe(0);
});
test("missing exact receipt does not probe provider", async () => {
  missing = true;
  expect((await GET(request())).status).toBe(404);
  expect(lookupCount).toBe(0);
});
test("waiting receipt does not probe provider", async () => {
  status = "waiting";
  expect(await (await GET(request())).json()).toEqual({
    state: "waiting",
    recoveryRequired: false,
  });
  expect(lookupCount).toBe(0);
});
test("404/absence is an observation only, not release proof", async () => {
  const res = await GET(request());
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const body = await res.json();
  expect(body).toMatchObject({
    observation: "absent-at-lookup-only",
    safeToRelease: false,
    safeToPublish: false,
    dispatchProofAvailable: false,
  });
  expect(JSON.stringify(body)).not.toContain("private-");
});
test("provider outage remains uncertain without raw exception", async () => {
  provider = new Error("private-credential");
  const body = await (await GET(request())).json();
  expect(body).toMatchObject({
    observation: "lookup-unavailable",
    safeToRelease: false,
  });
  expect(JSON.stringify(body)).not.toContain("private-credential");
});
test("matching VM cannot imply completed restore", async () => {
  provider = {
    found: true,
    id: "private-machine-id",
    name: "entry-exact",
    vcpus: 2,
  };
  const body = await (await GET(request())).json();
  expect(body).toMatchObject({
    observation: "matching-provider-object-initialization-unverified",
    safeToPublish: false,
  });
  expect(JSON.stringify(body)).not.toContain("private-machine-id");
});
test("mismatched size or alias remains quarantined", async () => {
  provider = {
    found: true,
    id: "private-machine-id",
    name: "entry-exact",
    vcpus: 4,
  };
  expect(await (await GET(request())).json()).toMatchObject({
    observation: "identity-or-size-mismatch",
    safeToRelease: false,
  });
  conflict = true;
  expect(await (await GET(request())).json()).toMatchObject({
    observation: "alias-conflict",
    safeToRelease: false,
  });
});
test("concurrent change invalidates diagnostic rather than reporting stale receipt", async () => {
  race = true;
  const res = await GET(request());
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({
    observation: "changed-during-lookup",
    retry: true,
  });
});

test("both initial and post-lookup reads require exact owner and session", async () => {
  expect((await GET(request())).status).toBe(200);
  expect(receiptFilters).toHaveLength(2);
  for (const filter of receiptFilters) {
    expect(filter.sql).toContain('"sandbox_admissions"."user_id" =');
    expect(filter.sql).toContain('"sandbox_admissions"."session_id" =');
    expect(filter.params).toEqual(["owner", "session"]);
  }
});
