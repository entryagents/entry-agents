import type { Boxd } from "@boxd-sh/sdk";

/** Only a definitive provider 404 proves absence; never infer it from a timeout. */
export function isBoxdNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const value = error as {
    status?: number;
    statusCode?: number;
    grpcCode?: number;
    response?: { status?: number };
  };
  return (
    value.grpcCode === 5 ||
    value.status === 404 ||
    value.statusCode === 404 ||
    value.response?.status === 404
  );
}
export class BoxdMachineNotFoundError extends Error {
  constructor(public readonly machineId: string) {
    super("Boxd machine not found: " + machineId);
    this.name = "BoxdMachineNotFoundError";
  }
}
export async function getBoxdMachineOrNull(client: Boxd, id: string) {
  try {
    return await client.machines.get(id);
  } catch (error) {
    if (isBoxdNotFound(error)) return null;
    throw error;
  }
}
export function isProtectedHostingMachine(id: string) {
  const hostId = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim();
  return Boolean(hostId && id === hostId);
}
export function assertNotProtectedHostingMachine(id: string) {
  if (isProtectedHostingMachine(id))
    throw new Error("Hosting machine is protected");
}
export async function deleteAndConfirmBoxdMachine(client: Boxd, id: string) {
  assertNotProtectedHostingMachine(id);
  let targetId = id;
  if (process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim()) {
    const observed = await getBoxdMachineOrNull(client, id);
    if (!observed?.id) throw new Error("Boxd machine identity unverified");
    assertNotProtectedHostingMachine(observed.id);
    targetId = observed.id;
  }
  try {
    await client.machines.delete(targetId);
  } catch (error) {
    if (!isBoxdNotFound(error)) {
      if (await getBoxdMachineOrNull(client, targetId)) throw error;
      return;
    }
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    if (!(await getBoxdMachineOrNull(client, targetId))) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Boxd deletion not confirmed; machine handle retained");
}

/** Read-only observation. A point-in-time absent result is NOT proof that a
 * previously dispatched create can never finish. Do not wake or resize here. */
export async function inspectBoxdMachineByName(client: Boxd, name: string) {
  const machine = await getBoxdMachineOrNull(client, name);
  if (!machine) return { found: false as const };
  return {
    found: true as const,
    id: machine.id,
    name: machine.name,
    vcpus: machine.resources?.vcpu,
  };
}

/** Isolated verified-delete canary only. The caller supplies a no-retry
 * client. A lost/failed DELETE acknowledgement is never equivalent to success,
 * even if a later GET returns 404 (permission changes can mask existence). */
export async function deleteVerifiedBoxdMachineOnce(client: Boxd, id: string) {
  assertNotProtectedHostingMachine(id);
  const current = await client.machines.get(id);
  assertNotProtectedHostingMachine(current.id);
  if (current.id !== id) throw new Error("Boxd machine identity changed");
  await client.machines.delete(id);
  for (let attempt = 0; attempt < 6; attempt++) {
    if (!(await getBoxdMachineOrNull(client, id))) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Boxd deletion not confirmed; machine handle retained");
}
