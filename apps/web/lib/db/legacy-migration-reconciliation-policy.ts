// Historical individual DDL statements may have already been applied by
// legacy deployments without migration history.
const LEGACY_IGNORABLE_ERROR_CODES = new Set([
  "42P01", // undefined_table
  "42P06", // duplicate_schema
  "42P07", // duplicate_table / duplicate_relation
  "42701", // duplicate_column
  "42703", // undefined_column
  "42710", // duplicate_object
]);

/** Skip only SQL trivia outside quoted bodies. PostgreSQL block comments nest. */
function skipTrivia(sql: string, start = 0): number {
  let index = start;
  while (index < sql.length) {
    if (/\s/.test(sql[index]!)) {
      index++;
    } else if (sql.startsWith("--", index)) {
      const end = sql.indexOf("\n", index + 2);
      index = end < 0 ? sql.length : end + 1;
    } else if (sql.startsWith("/*", index)) {
      let depth = 1;
      index += 2;
      while (index < sql.length && depth > 0) {
        if (sql.startsWith("/*", index)) {
          depth++;
          index += 2;
        } else if (sql.startsWith("*/", index)) {
          depth--;
          index += 2;
        } else {
          index++;
        }
      }
    } else {
      break;
    }
  }
  return index;
}

/**
 * A whole migration which consists of one standalone dollar-quoted DO block
 * is an atomic DDL unit, not a collection of replayable statements. If it
 * raises *any* error, all of its effects may have rolled back. Neither a
 * duplicate-object error nor an undefined-table error proves completion.
 *
 * Older migrations may include small DO blocks with independent statements
 * before/after them, even in the same breakpoint chunk. Keep their original
 * per-statement reconciliation policy intact.
 */
export function isWholeAtomicDoMigration(
  statements: readonly string[],
): boolean {
  const nonempty = statements.filter(
    (statement) => skipTrivia(statement) < statement.length,
  );
  if (nonempty.length !== 1) return false;
  const sql = nonempty[0]!;
  const start = skipTrivia(sql);
  if (!/^DO\b/i.test(sql.slice(start))) return false;
  let body = skipTrivia(sql, start + 2);
  const skipLanguage = (offset: number): number => {
    if (!/^LANGUAGE\b/i.test(sql.slice(offset))) return offset;
    const nameStart = skipTrivia(sql, offset + "LANGUAGE".length);
    const name = /^(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)/.exec(
      sql.slice(nameStart),
    );
    return name ? skipTrivia(sql, nameStart + name[0].length) : offset;
  };
  body = skipLanguage(body);
  const opening = /^(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)/.exec(sql.slice(body));
  if (!opening) return false;
  const delimiter = opening[1]!;
  const close = sql.indexOf(delimiter, body + delimiter.length);
  if (close < 0) return false;
  let end = skipTrivia(sql, close + delimiter.length);
  // PostgreSQL also allows LANGUAGE after the quoted DO body.
  end = skipLanguage(end);
  while (sql[end] === ";") end = skipTrivia(sql, end + 1);
  return end === sql.length;
}

export function shouldIgnoreLegacyMigrationError(
  code: string | undefined,
  statements: readonly string[],
): boolean {
  return (
    code !== undefined &&
    LEGACY_IGNORABLE_ERROR_CODES.has(code) &&
    !isWholeAtomicDoMigration(statements)
  );
}
