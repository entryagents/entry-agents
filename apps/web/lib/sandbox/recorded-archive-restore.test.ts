import { expect, test } from "bun:test";
import {
  DISCOVERED_ARCHIVE_UNVERIFIED,
  RECORDED_ARCHIVE_UNAVAILABLE,
  requireRecordedArchive,
  restoreDiscoveredArchive,
} from "./recorded-archive-restore";

test("verified successful restoration retains its actual byte count", async () => {
  expect(
    await requireRecordedArchive(
      async () => ({ restored: true, bytes: 45 }),
      (result) => result.restored,
    ),
  ).toEqual({ restored: true, bytes: 45 });
});
test("a missing or empty recorded backup cannot publish a blank workspace", async () => {
  await expect(
    requireRecordedArchive(
      async () => ({ restored: false, bytes: 0 }),
      (result) => result.restored,
    ),
  ).rejects.toThrow(RECORDED_ARCHIVE_UNAVAILABLE);
});
test("unavailable provider cannot leak internal details or masquerade as success", async () => {
  await expect(
    requireRecordedArchive(
      async () => {
        throw new Error("secret provider detail");
      },
      () => false,
    ),
  ).rejects.toThrow(RECORDED_ARCHIVE_UNAVAILABLE);
});

test("availability preflight does not claim the archive has been restored", async () => {
  expect(
    await requireRecordedArchive(
      async () => ({ available: true }),
      (result) => result.available,
    ),
  ).toEqual({ available: true });
  await expect(
    requireRecordedArchive(
      async () => ({ available: false }),
      (result) => result.available,
    ),
  ).rejects.toThrow(RECORDED_ARCHIVE_UNAVAILABLE);
});

test("optional discovery preserves genuine absence and positive restore results", async () => {
  for (const expected of [
    { restored: false, bytes: 0 },
    { restored: true, bytes: 45 },
  ]) {
    expect(await restoreDiscoveredArchive(async () => expected)).toEqual(
      expected,
    );
  }
});

test("optional discovery errors are sanitized rather than converted to absence", async () => {
  await expect(
    restoreDiscoveredArchive(async () => {
      throw new Error("internal provider detail");
    }),
  ).rejects.toThrow(DISCOVERED_ARCHIVE_UNVERIFIED);
});
