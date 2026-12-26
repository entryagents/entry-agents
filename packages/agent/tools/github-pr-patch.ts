/** Verify that a GitHub REST file patch actually contains every changed line
 * reported by the API. GitHub may omit or truncate patch text for large/binary
 * files. Never treat an omitted patch, partial hunk or fabricated counts as
 * complete, even when the REST response itself was successful. */
export function isCompleteGithubFilePatch(
  patch: unknown,
  additions: unknown,
  deletions: unknown,
): boolean {
  if (
    typeof patch !== "string" ||
    !patch ||
    typeof additions !== "number" ||
    typeof deletions !== "number" ||
    !Number.isSafeInteger(additions) ||
    !Number.isSafeInteger(deletions) ||
    additions < 0 ||
    deletions < 0
  )
    return false;
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let remainingOld = 0;
  let remainingNew = 0;
  let added = 0;
  let removed = 0;
  let hunks = 0;
  let priorLine = false;
  let previousOldEnd = 0;
  let previousNewEnd = 0;
  for (const line of lines) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(
      line,
    );
    if (header) {
      if (remainingOld !== 0 || remainingNew !== 0) return false;
      const oldStart = Number(header[1]);
      const newStart = Number(header[3]);
      remainingOld = Number(header[2] ?? 1);
      remainingNew = Number(header[4] ?? 1);
      const oldEnd = oldStart + remainingOld;
      const newEnd = newStart + remainingNew;
      if (
        !Number.isSafeInteger(oldEnd) ||
        !Number.isSafeInteger(newEnd) ||
        (remainingOld > 0 && oldStart < 1) ||
        (remainingNew > 0 && newStart < 1) ||
        (remainingOld === 0 && remainingNew === 0) ||
        oldStart < previousOldEnd ||
        newStart < previousNewEnd
      )
        return false;
      previousOldEnd = oldEnd;
      previousNewEnd = newEnd;
      hunks++;
      priorLine = false;
      continue;
    }
    if (!hunks) return false;
    if (line === "\\ No newline at end of file") {
      if (!priorLine) return false;
      priorLine = false;
      continue;
    }
    switch (line[0]) {
      case " ":
        remainingOld--;
        remainingNew--;
        break;
      case "+":
        remainingNew--;
        added++;
        break;
      case "-":
        remainingOld--;
        removed++;
        break;
      default:
        return false;
    }
    if (remainingOld < 0 || remainingNew < 0) return false;
    priorLine = true;
  }
  return (
    hunks > 0 &&
    remainingOld === 0 &&
    remainingNew === 0 &&
    added === additions &&
    removed === deletions
  );
}
