import { expect, mock, test } from "bun:test";

const previous = {
  host: process.env.ENTRY_HOSTING_BOXD_MACHINE_ID,
  org: process.env.ENTRY_BOXD_BILLING_ORG_ID,
  endpoint: process.env.BOXD_BASE_URL,
};
const sessions = new Proxy(
  { id: "id", userId: "userId", sandboxState: "sandboxState" },
  { get: (_, key) => String(key) },
);
const chats = new Proxy({}, { get: (_, key) => String(key) });
let queried = 0;
let bound = 0;
let grouped = false;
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
  // One physical VM has more aliases than the entire candidate window.
  ...Array.from({ length: 12 }, (_, index) => ({
    ...one,
    sessionId: `z-alias-${index}`,
  })),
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
  sql: (s: TemplateStringsArray, ...x: unknown[]) =>
    Object.assign([s, x], { as: (name: string) => name }),
}));
mock.module("@/lib/db/schema", () => ({ chats, sessions }));
mock.module("@/lib/db/client", () => ({
  db: {
    selectDistinctOn: (keys: unknown[], fields: Record<string, unknown>) => {
      expect(keys[0]).toBe(sessions.userId);
      expect(keys).toHaveLength(2);
      const expression = keys[1] as [TemplateStringsArray, unknown[]];
      expect(expression[0].join("")).toBe("->>'machineId'");
      expect(expression[1]).toEqual([sessions.sandboxState]);
      return {
        from: () => ({
          where: () => ({
            orderBy: (...keys: unknown[]) => {
              expect(keys[0]).toBe(sessions.userId);
              expect(keys[2]).toBe(sessions.id);
              return {
                as: () => {
                  grouped = true;
                  return fields;
                },
              };
            },
          }),
        }),
      };
    },
    select: (fields: Record<string, unknown>) => {
      queried++;
      expect(Object.keys(fields).sort()).toEqual([
        "lifecycleVersion",
        "machineId",
        "machineName",
        "sessionId",
        "userId",
      ]);
      const orderBy = () => ({
        limit: async (n: number) => {
          bound = n;
          // The old query limits before deduplication, filling its window
          // with aliases. Model SQL DISTINCT ON before LIMIT here.
          const rows = grouped
            ? selected.filter(
                (row, index, all) =>
                  all.findIndex(
                    (other) =>
                      other.userId === row.userId &&
                      other.machineId === row.machineId,
                  ) === index,
              )
            : selected;
          grouped = false;
          return rows.slice(0, n);
        },
      });
      return {
        from: () => ({
          orderBy,
          where: () => ({ orderBy }),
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
    expect(start.mock.calls.map((call) => call[1][0])).toEqual(["one", "two"]);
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
