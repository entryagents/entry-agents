import { expect, test } from "bun:test";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isWholeAtomicDoMigration,
  shouldIgnoreLegacyMigrationError,
} from "./legacy-migration-reconciliation-policy";

const migrations = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const codes = ["42P01", "42P06", "42P07", "42701", "42703", "42710"];
test("protect whole atomic DO but preserve historical chunks with independent DDL", () => {
  const isolated = [
    "-- whole block\n/* outer /* nested */ comment */ DO $unit$ BEGIN NULL; END $unit$; -- trailing",
  ];
  expect(isWholeAtomicDoMigration(isolated)).toBe(true);
  for (const code of codes) {
    expect(shouldIgnoreLegacyMigrationError(code, isolated)).toBe(false);
    expect(
      shouldIgnoreLegacyMigrationError(code, [
        "CREATE TABLE old_table (id int)",
      ]),
    ).toBe(true);
    expect(
      shouldIgnoreLegacyMigrationError(code, [
        "DO $$ BEGIN NULL; END $$; CREATE INDEX old_idx ON old_table(id);",
      ]),
    ).toBe(true);
    expect(
      shouldIgnoreLegacyMigrationError(code, [
        "CREATE TABLE old_table (id int)",
        "DO $$ BEGIN NULL; END $$;",
      ]),
    ).toBe(true);
  }
  expect(
    isWholeAtomicDoMigration(["DO LANGUAGE plpgsql $$BEGIN NULL; END$$;"]),
  ).toBe(true);
  expect(
    isWholeAtomicDoMigration(["DO $$BEGIN NULL; END$$ LANGUAGE plpgsql;"]),
  ).toBe(true);
  expect(
    isWholeAtomicDoMigration(["DO $$BEGIN NULL; END$$; -- x", "/* ignored */"]),
  ).toBe(true);
  expect(
    shouldIgnoreLegacyMigrationError("XX000", [
      "CREATE TABLE old_table(id int)",
    ]),
  ).toBe(false);
  expect(shouldIgnoreLegacyMigrationError(undefined, isolated)).toBe(false);
  expect(
    isWholeAtomicDoMigration([
      'DO/* note */LANGUAGE "plpgsql" $tag$BEGIN NULL; END$tag$;',
    ]),
  ).toBe(true);
  expect(
    isWholeAtomicDoMigration(['DO $$BEGIN NULL; END$$ LANGUAGE "plpgsql";']),
  ).toBe(true);
});

test("actual exact migration journal protects modern atomic foundations without changing historical DO replay", () => {
  const journal = JSON.parse(
    readFileSync(join(migrations, "meta/_journal.json"), "utf8"),
  ) as { entries: { tag: string; when: number }[] };
  const byWhen = new Map(journal.entries.map((e) => [e.when, e.tag]));
  const files = readMigrationFiles({ migrationsFolder: migrations });
  const protectedTags = files
    .filter((file) => isWholeAtomicDoMigration(file.sql))
    .map((file) => byWhen.get(file.folderMillis));
  expect(
    protectedTags.filter(
      (tag) => tag !== undefined && tag.slice(0, 4) <= "0108",
    ),
  ).toEqual([
    "0104_assistant_terminal_continuity",
    "0106_ingress_attempt_foundation",
    "0107_compaction_publication_foundation",
    "0108_image_generation_attempts",
  ]);
  for (const tag of [
    "0056_compaction_telemetry",
    "0057_github_repo_index",
    "0072_add_chat_steering_inbox",
    "0073_jittery_beyonder",
    "0074_regular_scourge",
    "0084_empty_warpath",
    "0087_past_paibok",
  ]) {
    const file = files.find((file) => byWhen.get(file.folderMillis) === tag);
    expect(file).toBeDefined();
    expect(shouldIgnoreLegacyMigrationError("42P07", file!.sql)).toBe(true);
  }
});
