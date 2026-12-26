import { expect, test } from "bun:test";
import type { Boxd } from "@boxd-sh/sdk";
import {
  deleteAndConfirmBoxdMachine,
  getBoxdMachineOrNull,
} from "./machine-identity.ts";
test("provider not-found is definitive; transport failures never imply absence", async () => {
  const absent = {
    machines: {
      get: async () => {
        throw { grpcCode: 5 };
      },
      delete: async () => {
        throw { grpcCode: 5 };
      },
    },
  } as unknown as Boxd;
  expect(await getBoxdMachineOrNull(absent, "vm")).toBeNull();
  await deleteAndConfirmBoxdMachine(absent, "vm");
  const uncertain = {
    machines: {
      get: async () => {
        throw { grpcCode: 14 };
      },
      delete: async () => {
        throw { grpcCode: 14 };
      },
    },
  } as unknown as Boxd;
  await expect(getBoxdMachineOrNull(uncertain, "vm")).rejects.toBeDefined();
  await expect(
    deleteAndConfirmBoxdMachine(uncertain, "vm"),
  ).rejects.toBeDefined();
});

test("inspection performs only get by exact name and returns authoritative resources", async () => {
  const calls: string[] = [];
  const client = {
    machines: {
      get: async (name: string) => {
        calls.push(name);
        return { id: "fixture-id", name, resources: { vcpu: 2 } };
      },
    },
  } as unknown as Boxd;
  const { inspectBoxdMachineByName } = await import("./machine-identity.ts");
  expect(await inspectBoxdMachineByName(client, "entry-fixture")).toEqual({
    found: true,
    id: "fixture-id",
    name: "entry-fixture",
    vcpus: 2,
  });
  expect(calls).toEqual(["entry-fixture"]);
});
