type Evidence = {
  action: "head" | "files" | "diff" | "file";
  owner: string;
  repo: string;
  number?: number;
  sha?: string;
  fileCount?: number;
  paths?: string[];
  path?: string;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Compact evidence from actual completed tool calls, never assistant prose.
 * No repository content is copied into the workflow finalizer argument. */
export function collectReviewCoverageEvidence(
  parts: readonly unknown[],
): Evidence[] {
  const evidence: Evidence[] = [];
  for (const raw of parts) {
    const part = record(raw);
    if (part?.type !== "tool-github_read" || part.state !== "output-available")
      continue;
    const input = record(part.input);
    const output = record(part.output);
    if (
      !input ||
      !output ||
      output.ok !== true ||
      typeof input.owner !== "string" ||
      typeof input.repo !== "string" ||
      // github_read's toModelOutput slices serialized JSON at 14k chars.
      // If that would truncate any tool output, the model did not receive
      // the complete evidence even when the underlying UI result is intact.
      JSON.stringify(output).length > 14_000
    )
      continue;
    const scope = { owner: input.owner.trim(), repo: input.repo.trim() };
    const number = typeof input.prNumber === "number" ? input.prNumber : 0;
    switch (input.action) {
      case "get_pr":
        if (
          typeof output.headSha === "string" &&
          Number.isInteger(output.changedFiles) &&
          typeof output.changedFiles === "number" &&
          output.changedFiles >= 0 &&
          output.state === "open" &&
          output.number === number
        )
          evidence.push({
            ...scope,
            action: "head",
            number,
            sha: output.headSha,
            fileCount: output.changedFiles,
          });
        break;
      case "list_pr_files": {
        if (output.truncated !== false || !Array.isArray(output.files)) break;
        const files = output.files.map(record);
        if (
          !files.every(
            (f) =>
              f &&
              typeof f.filename === "string" &&
              typeof f.status === "string",
          )
        )
          break;
        const paths = files
          .filter((f) => f?.status !== "removed")
          .map((f) => f?.filename as string);
        evidence.push({
          ...scope,
          action: "files",
          number,
          fileCount: files.length,
          paths,
        });
        break;
      }
      case "get_pr_diff":
        if (
          output.truncated === false &&
          typeof output.diff === "string" &&
          output.diff.trim().length > 0
        )
          evidence.push({ ...scope, action: "diff", number });
        break;
      case "get_file":
        if (
          output.truncated === false &&
          typeof input.path === "string" &&
          input.path === output.path &&
          typeof output.content === "string" &&
          (typeof output.size !== "number" ||
            new TextEncoder().encode(output.content).length === output.size) &&
          typeof input.ref === "string"
        )
          evidence.push({
            ...scope,
            action: "file",
            path: input.path,
            sha: input.ref,
          });
        break;
    }
  }
  return evidence;
}

/** Conservative approval prerequisite: exact-head bracketing, complete list
 * and diff, and whole-file reads for all non-deleted changed paths. This
 * proves evidence was retrieved, not that a model reasoned correctly. */
export function hasVerifiedReviewCoverage(
  evidence: readonly Evidence[],
  target: {
    repoOwner: string;
    repoName: string;
    prNumber: number;
    headSha: string;
  },
): boolean {
  const scoped = evidence.filter(
    (entry) =>
      entry.owner.toLowerCase() === target.repoOwner.toLowerCase() &&
      entry.repo.toLowerCase() === target.repoName.toLowerCase() &&
      (entry.action === "file" || entry.number === target.prNumber),
  );
  const heads = scoped
    .map((entry, index) => ({ entry, index }))
    .filter((x) => x.entry.action === "head");
  const first = heads[0];
  const last = heads.at(-1);
  if (
    !first ||
    !last ||
    first.index === last.index ||
    heads.some(
      ({ entry }) =>
        entry.sha !== target.headSha ||
        entry.fileCount !== first.entry.fileCount,
    )
  )
    return false;
  const bracketed = scoped.slice(first.index + 1, last.index);
  const list = bracketed.find(
    (entry) =>
      entry.action === "files" && entry.fileCount === first.entry.fileCount,
  );
  if (!list?.paths || !bracketed.some((entry) => entry.action === "diff"))
    return false;
  const files = new Set(
    bracketed
      .filter(
        (entry) => entry.action === "file" && entry.sha === target.headSha,
      )
      .map((entry) => entry.path),
  );
  return list.paths.every((path) => files.has(path));
}
