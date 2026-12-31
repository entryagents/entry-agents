import { expect, mock, test } from "bun:test";

const previous = {
  host: process.env.ENTRY_HOSTING_BOXD_MACHINE_ID,
  org: process.env.ENTRY_BOXD_BILLING_ORG_ID,
  endpoint: process.env.BOXD_BASE_URL,
};
const sessions = new Proxy({}, { get: (_, key) => String(key) });
const chats = new Proxy({}, { get: (_, key) => String(key) });
let queried = 0;
let bound = 0;
const one = {
  sessionId: "one",
  userId: "owner",
  machineId: "vm-one",
  machineName: "entry-one",
  lifecycleVersion: 3,
};
const selected = [
  { ...one, machineId: "host" },
  one,
  { ...one, sessionId: "alias" },
  { ...one, sessionId: "two", machineId: "vm-two", machineName: "entry-two" },
  {
    ...one,
    sessionId: "three",
    machineId: "vm-three",
    machineName: "entry-three",
  },
];
const start = mock(async (_workflow: unknown, _args: unknown[]) => ({
  runId: "fixture",
}));
mock.module("drizzle-orm", () => ({
  and: (...x: unknown[]) => x,
  sql: (s: TemplateStringsArray, ...x: unknown[]) => [s, x],
}));
mock.module("@/lib/db/schema", () => ({ chats, sessions }));
mock.module("@/lib/db/client", () => ({
  db: {
    select: (fields: Record<string, unknown>) => {
      queried++;
      expect(Object.keys(fields).sort()).toEqual([
        "lifecycleVersion",
        "machineId",
        "machineName",
        "sessionId",
        "userId",
      ]);
      return {
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async (n: number) => {
                bound = n;
                return selected;
              },
            }),
          }),
        }),
      };
    },
  },
}));
mock.module("@/app/workflows/archive-sandbox-stop", () => ({
  archiveSandboxStopWorkflow: () => {
    throw new Error("unexpected inline workflow");
  },
}));
mock.module("workflow/api", () => ({ start }));
const { scheduleLegacyDeletedReferences } =
  await import("./legacy-deleted-reference-schedule");
test("legacy reconciliation requires explicit provider scope and uses bounded exact durable dispatch without inline fallback", async () => {
  try {
    delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    expect(await scheduleLegacyDeletedReferences()).toBe(0);
    expect(queried).toBe(0);
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "host";
    process.env.ENTRY_BOXD_BILLING_ORG_ID = "org";
    process.env.BOXD_BASE_URL = "https://fixture.invalid";
    expect(await scheduleLegacyDeletedReferences()).toBe(2);
    expect(bound).toBe(8);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[0]![1]).toEqual([
      "one",
      "[Legacy deletion reconciliation]",
      { ...one, kind: "legacy-deleted-reference" },
    ]);
    start.mockClear();
    start.mockImplementation(async () => {
      throw new Error("unknown workflow acknowledgement");
    });
    expect(await scheduleLegacyDeletedReferences()).toBe(0);
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    for (const [key, value] of [
      ["ENTRY_HOSTING_BOXD_MACHINE_ID", previous.host],
      ["ENTRY_BOXD_BILLING_ORG_ID", previous.org],
      ["BOXD_BASE_URL", previous.endpoint],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
