import { expect, mock, test } from "bun:test";
import type { Boxd } from "@boxd-sh/sdk";
const host = {
  id: "fixture-host",
  name: "hosting-alias",
  status: "running",
  createdAt: new Date(),
  resources: { vcpu: 1, memoryBytes: 1024 ** 3, diskBytes: 20 * 1024 ** 3 },
};
const workspace = {
  id: "fixture-workspace",
  name: "workspace",
  status: "running",
  createdAt: new Date(),
  resources: {
    vcpu: 4,
    memoryBytes: 16 * 1024 ** 3,
    diskBytes: 30 * 1024 ** 3,
  },
};
let machines = [host, workspace];
const calls: string[] = [];
mock.module("@boxd-sh/sdk", () => ({
  Boxd: class {
    machines = {
      list: async () => machines,
      get: async (id: string) => {
        calls.push("get:" + id);
        return machines.find((m) => m.id === id || m.name === id);
      },
      delete: async (id: string) => {
        calls.push("delete:" + id);
        machines = machines.filter((m) => m.id !== id);
      },
    } as unknown as Boxd["machines"];
  },
}));
const {
  listAllBoxdMachines,
  deleteBoxdMachine,
  deleteAllBoxdMachines,
  prepareVerifiedExistingBoxdDeletion,
} = await import("./connect.ts");
test("SDK authoritative resource units, direct alias/ID and bulk hosting protections", async () => {
  const keys = ["BOXD_API_KEY", "ENTRY_HOSTING_BOXD_MACHINE_ID"] as const;
  const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.BOXD_API_KEY = "fixture-only";
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = host.id;
    expect(await listAllBoxdMachines()).toMatchObject([
      { id: host.id, vcpu: 1, memoryMb: 1024, diskGb: 20 },
      { id: workspace.id, vcpu: 4, memoryMb: 16384, diskGb: 30 },
    ]);
    await expect(deleteBoxdMachine(host.id)).rejects.toThrow(
      "Hosting machine is protected",
    );
    await expect(prepareVerifiedExistingBoxdDeletion(host.id)).rejects.toThrow(
      "Hosting machine is protected",
    );
    expect(calls).toEqual([]);
    await expect(deleteBoxdMachine(host.name)).rejects.toThrow(
      "Hosting machine is protected",
    );
    expect(calls).toEqual(["get:" + host.name]);
    expect(await deleteAllBoxdMachines()).toEqual({
      deletedCount: 1,
      remainingCount: 1,
    });
    expect(calls).toEqual(["get:" + host.name, "delete:" + workspace.id]);
    expect(machines).toEqual([host]);
  } finally {
    for (const k of keys)
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
  }
});
