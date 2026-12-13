/** boxd's smallest machine class: exactly 1 vCPU, 4 GiB RAM, and 100 GB disk. */
export const BOXD_VCPU = 1;
export const BOXD_MEMORY = "4G" as const;
export const BOXD_DISK = "100G" as const;

export type BoxdSizeId = "1x4" | "2x8" | "4x16";
export type BoxdMemorySize = "4G" | "8G" | "16G";

export interface BoxdSizeSpec {
  id: BoxdSizeId;
  vcpu: 1 | 2 | 4;
  ramGib: 4 | 8 | 16;
  memory: BoxdMemorySize;
  diskGb: 100;
  weight: 1 | 2 | 4;
  overflowCentsPerHour: 12 | 24 | 48;
  label: string;
}

export const BOXD_SIZE_IDS: readonly BoxdSizeId[] = ["1x4", "2x8", "4x16"];

export const BOXD_SIZE_SPECS: Record<BoxdSizeId, BoxdSizeSpec> = {
  "1x4": {
    id: "1x4",
    vcpu: 1,
    ramGib: 4,
    memory: "4G",
    diskGb: 100,
    weight: 1,
    overflowCentsPerHour: 12,
    label: "1 vCPU · 4 GB",
  },
  "2x8": {
    id: "2x8",
    vcpu: 2,
    ramGib: 8,
    memory: "8G",
    diskGb: 100,
    weight: 2,
    overflowCentsPerHour: 24,
    label: "2 vCPU · 8 GB",
  },
  "4x16": {
    id: "4x16",
    vcpu: 4,
    ramGib: 16,
    memory: "16G",
    diskGb: 100,
    weight: 4,
    overflowCentsPerHour: 48,
    label: "4 vCPU · 16 GB",
  },
};

export interface BoxdMachineSize {
  id: BoxdSizeId;
  vcpu: 1 | 2 | 4;
  ramGib: 4 | 8 | 16;
  memory: BoxdMemorySize;
}

export function normalizeBoxdSizeId(
  value: string | null | undefined,
): BoxdSizeId {
  if (value === "4x16") return "4x16";
  if (value === "2x8" || value === "heavy") return "2x8";
  return "1x4";
}

/**
 * Boxd only accepts matching size classes: 1x4 (1 vCPU / 4G), 2x8 (2 vCPU / 8G),
 * or 4x16 (4 vCPU / 16G). Any mismatched pair is refused by the Boxd API.
 */
export function resolveBoxdMachineSize(
  vcpusOrSize?: number | BoxdSizeId | string | null,
): BoxdMachineSize {
  if (typeof vcpusOrSize === "string") {
    const spec = BOXD_SIZE_SPECS[normalizeBoxdSizeId(vcpusOrSize)];
    return {
      id: spec.id,
      vcpu: spec.vcpu,
      ramGib: spec.ramGib,
      memory: spec.memory,
    };
  }
  if (typeof vcpusOrSize === "number" && Number.isFinite(vcpusOrSize)) {
    if (vcpusOrSize >= 4) {
      return { id: "4x16", vcpu: 4, ramGib: 16, memory: "16G" };
    }
    if (vcpusOrSize >= 2) {
      return { id: "2x8", vcpu: 2, ramGib: 8, memory: "8G" };
    }
  }
  return { id: "1x4", vcpu: BOXD_VCPU, ramGib: 4, memory: BOXD_MEMORY };
}

// Persistent 100 GB ext4 disk root under `/home/boxd` (lives on the full
// 100 GB `/` persistent filesystem, never RAM-backed `/tmp`).
export const BOXD_DISK_ROOT = "/home/boxd";
export const BOXD_WORKING_DIRECTORY = `${BOXD_DISK_ROOT}/workspace`;
export const BOXD_TMP_DIR = `${BOXD_DISK_ROOT}/.entry-tmp`;
export const BOXD_CACHE_DIR = `${BOXD_DISK_ROOT}/.entry-caches`;
export const LEGACY_BOXD_WORKING_DIRECTORY = "/var/tmp/entry/workspace";

export function isBoxdConfigured(): boolean {
  return Boolean(process.env.BOXD_API_KEY || process.env.BOXD_TOKEN);
}
