type OwnerReference = {
  userId: string;
  username: string;
  sandboxState: unknown;
};

type OwnerSummary = {
  userId: string;
  username: string;
  exactBoxdIds: number;
  listedExactIds: number | null;
  unlistedExactIds: number | null;
  unresolvedBoxdNames: number;
  unknownBoxdSize: number;
  retiredSessionRefs: number;
  protectedHostingRefs: number;
  conflictingOwnerIds: number;
};

export type RetainedCapacityDiagnostic = OwnerSummary & {
  localMaxVms: number;
  localMaxVcpus: number;
};

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Read-only diagnostic, not capacity authority. An omitted provider-list
 * record, an archival state, or a retired provider does not prove deletion.
 * No identifiers from the provider inventory leave this aggregation. */
export function summarizeRetainedCapacity(
  rows: ReadonlyArray<OwnerReference>,
  inventory: ReadonlyArray<{ id: string }> | null,
  hostingId?: string,
): OwnerSummary[] {
  const owners = new Map<
    string,
    {
      username: string;
      exact: Map<string, boolean>;
      names: Map<string, Set<string>>;
      nameOnly: Map<string, boolean>;
      retired: number;
    }
  >();
  const ownersById = new Map<string, Set<string>>();
  const listed = inventory ? new Set(inventory.map((m) => m.id)) : null;
  for (const row of rows) {
    if (!row.sandboxState || typeof row.sandboxState !== "object") continue;
    const state = row.sandboxState as Record<string, unknown>;
    if (!["boxd", "modal", "novita"].includes(String(state.type))) continue;
    let owner = owners.get(row.userId);
    if (!owner) {
      owner = {
        username: row.username,
        exact: new Map(),
        names: new Map(),
        nameOnly: new Map(),
        retired: 0,
      };
      owners.set(row.userId, owner);
    }
    if (state.type !== "boxd") {
      if (text(state.sandboxId) || text(state.volumeName)) owner.retired++;
      continue;
    }
    const id = text(state.machineId);
    const name = text(state.machineName);
    const knownSize =
      typeof state.allocatedVcpus === "number" &&
      Number.isSafeInteger(state.allocatedVcpus) &&
      state.allocatedVcpus > 0;
    if (id) {
      // Any alias with unknown size is conservatively unknown for diagnostics.
      owner.exact.set(id, (owner.exact.get(id) ?? true) && knownSize);
      const set = ownersById.get(id) ?? new Set<string>();
      set.add(row.userId);
      ownersById.set(id, set);
      if (name) {
        const ids = owner.names.get(name) ?? new Set<string>();
        ids.add(id);
        owner.names.set(name, ids);
      }
    } else if (name) {
      owner.nameOnly.set(name, (owner.nameOnly.get(name) ?? true) && knownSize);
    }
  }
  const result: OwnerSummary[] = [];
  for (const [userId, owner] of owners) {
    let unresolvedBoxdNames = 0;
    let unknownNames = 0;
    for (const [name, sizeKnown] of owner.nameOnly) {
      const ids = owner.names.get(name);
      if (ids?.size === 1) {
        const id = ids.values().next().value!;
        owner.exact.set(id, (owner.exact.get(id) ?? false) && sizeKnown);
      } else {
        unresolvedBoxdNames++;
        if (!sizeKnown) unknownNames++;
      }
    }
    const exact = [...owner.exact].filter(([id]) => id !== hostingId);
    if (
      !exact.length &&
      !unresolvedBoxdNames &&
      !owner.retired &&
      !owner.exact.size
    )
      continue;
    result.push({
      userId,
      username: owner.username,
      exactBoxdIds: exact.length,
      listedExactIds: listed
        ? exact.filter(([id]) => listed.has(id)).length
        : null,
      unlistedExactIds: listed
        ? exact.filter(([id]) => !listed.has(id)).length
        : null,
      unresolvedBoxdNames,
      unknownBoxdSize:
        exact.filter(([, known]) => !known).length + unknownNames,
      retiredSessionRefs: owner.retired,
      protectedHostingRefs: hostingId && owner.exact.has(hostingId) ? 1 : 0,
      conflictingOwnerIds: exact.filter(
        ([id]) => (ownersById.get(id)?.size ?? 0) > 1,
      ).length,
    });
  }
  return result.sort(
    (a, b) =>
      b.exactBoxdIds +
        b.unresolvedBoxdNames -
        a.exactBoxdIds -
        a.unresolvedBoxdNames || a.username.localeCompare(b.username),
  );
}
