export type AutosaveObject = {
  key: string;
  bytes: number;
  lastModified: string | null;
};
export const AUTOSAVE_GC_GRACE_MS = 24 * 60 * 60_000;
export const AUTOSAVE_KEEP_GENERATIONS = 2;
/** Only generated autosave keys; native snapshots and final cleanup archives are never candidates. */
export function autosaveGcPlan(
  objects: readonly AutosaveObject[],
  references: ReadonlySet<string>,
  now: number,
) {
  const groups = new Map<string, AutosaveObject[]>();
  for (const obj of objects) {
    const match =
      /^(workspaces\/[a-zA-Z0-9_-]+\/(?:sessions|projects)\/[a-zA-Z0-9_-]+\/verified\/autosave\/[^/]+)\/[a-f0-9-]{36}\.tar\.gz$/.exec(
        obj.key,
      );
    if (!match) continue;
    const group = groups.get(match[1]!) ?? [];
    group.push(obj);
    groups.set(match[1]!, group);
  }
  const candidates: AutosaveObject[] = [];
  const protectedKeys: string[] = [];
  for (const group of groups.values()) {
    group.sort(
      (a, b) =>
        (Date.parse(b.lastModified ?? "") || 0) -
        (Date.parse(a.lastModified ?? "") || 0),
    );
    for (let i = 0; i < group.length; i++) {
      const obj = group[i]!;
      const at = Date.parse(obj.lastModified ?? "");
      if (
        i < AUTOSAVE_KEEP_GENERATIONS ||
        references.has(obj.key) ||
        !Number.isFinite(at) ||
        now - at < AUTOSAVE_GC_GRACE_MS
      )
        protectedKeys.push(obj.key);
      else candidates.push(obj);
    }
  }
  return { candidates, protectedKeys };
}
