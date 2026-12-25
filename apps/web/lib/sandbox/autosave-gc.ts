import "server-only";
import { createHash } from "node:crypto";
import { db } from "@/lib/db/client";
import { sessions } from "@/lib/db/schema";
import { isNotNull } from "drizzle-orm";
import { extractR2KeyFromSnapshotUrl, isR2SnapshotUrl } from "./r2-sandbox-io";
import {
  getR2Config,
  r2DeleteObject,
  r2HeadObject,
  r2ListObjects,
  r2PutObject,
} from "./r2-workspace";
import { autosaveGcPlan, AUTOSAVE_GC_GRACE_MS } from "./autosave-gc-core";

async function currentReferences(): Promise<Set<string>> {
  const rows = await db
    .select({ snapshotUrl: sessions.snapshotUrl })
    .from(sessions)
    .where(isNotNull(sessions.snapshotUrl));
  return new Set(
    rows.flatMap((r) =>
      r.snapshotUrl && isR2SnapshotUrl(r.snapshotUrl)
        ? [extractR2KeyFromSnapshotUrl(r.snapshotUrl)]
        : [],
    ),
  );
}
function markerKey(key: string): string {
  return (
    "autosave-gc-candidates/" +
    createHash("sha256").update(key).digest("hex") +
    ".json"
  );
}
/** Two-pass GC: must remain unreferenced and non-retained for a full grace
 * period, with strong-consistency HEAD and fresh DB reference check. Default
 * disabled pending an isolated bucket canary. Never touches final archives. */
export async function sweepSupersededAutosaves(): Promise<{
  candidates: number;
  deleted: number;
  candidateBytes: number;
}> {
  const config = getR2Config();
  if (!config || process.env.ENTRY_ENABLE_AUTOSAVE_GC !== "isolated-canary")
    return { candidates: 0, deleted: 0, candidateBytes: 0 };
  const now = Date.now();
  const plan = autosaveGcPlan(
    await r2ListObjects(config, "workspaces/", 100),
    await currentReferences(),
    now,
  );
  const markers = new Set(
    (await r2ListObjects(config, "autosave-gc-candidates/", 100)).map(
      (o) => o.key,
    ),
  );
  for (const key of plan.protectedKeys)
    if (markers.has(markerKey(key)))
      await r2DeleteObject(config, markerKey(key));
  let deleted = 0;
  for (const obj of plan.candidates) {
    const mark = markerKey(obj.key);
    const head = await r2HeadObject(config, mark);
    if (!head.exists) {
      await r2PutObject(
        config,
        mark,
        Buffer.from(JSON.stringify({ key: obj.key })),
        "application/json",
      );
      continue;
    }
    const observedAt = Date.parse(head.lastModified ?? "");
    if (!Number.isFinite(observedAt) || now - observedAt < AUTOSAVE_GC_GRACE_MS)
      continue;
    if ((await currentReferences()).has(obj.key)) {
      await r2DeleteObject(config, mark);
      continue;
    }
    await r2DeleteObject(config, obj.key);
    // Verify absence before removing tombstone.
    if (!(await r2HeadObject(config, obj.key)).exists) {
      await r2DeleteObject(config, mark);
      deleted++;
    }
  }
  return {
    candidates: plan.candidates.length,
    deleted,
    candidateBytes: plan.candidates.reduce((sum, o) => sum + o.bytes, 0),
  };
}
