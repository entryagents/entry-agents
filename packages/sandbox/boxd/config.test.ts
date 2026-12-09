import { describe, expect, test } from "bun:test";
import { BOXD_MEMORY, BOXD_VCPU, resolveBoxdMachineSize } from "./config.ts";

describe("resolveBoxdMachineSize", () => {
  test("defaults to 1 vCPU / 4G memory when vcpus is omitted", () => {
    expect(resolveBoxdMachineSize()).toEqual({
      id: "1x4",
      vcpu: BOXD_VCPU,
      ramGib: 4,
      memory: BOXD_MEMORY,
    });
  });

  test("maps 2 vCPUs to Boxd 2vCPU / 8G class", () => {
    expect(resolveBoxdMachineSize(2)).toEqual({
      id: "2x8",
      vcpu: 2,
      ramGib: 8,
      memory: "8G",
    });
  });

  test("maps 4+ vCPUs to Boxd 4vCPU / 16G class", () => {
    expect(resolveBoxdMachineSize(4)).toEqual({
      id: "4x16",
      vcpu: 4,
      ramGib: 16,
      memory: "16G",
    });
  });
});
