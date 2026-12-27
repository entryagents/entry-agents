import { isCompleteGithubFilePatch } from "@entry-agents/agent/github-pr-patch";

type ManifestFile = {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  previousFilename?: string;
};

type Evidence = {
  action: "head" | "files" | "diff" | "file";
  owner: string;
  repo: string;
  number?: number;
  sha?: string;
  baseSha?: string;
  fileCount?: number;
  paths?: string[];
  path?: string;
  page?: number;
  perPage?: number;
  hasNextPage?: boolean;
  manifest?: ManifestFile[];
  patches?: ManifestFile[];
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
    if (
      part?.type !== "tool-github_read" ||
      part.state !== "output-available" ||
      (part.providerExecuted !== undefined && part.providerExecuted !== false)
    )
      continue;
    const input = record(part.input);
    const output = record(part.output);
    if (
      !input ||
      !output ||
      output.ok !== true ||
      typeof input.owner !== "string" ||
      typeof input.repo !== "string" ||
      // github_read's model output has a 14k character ceiling.
      // An oversized UI result is not complete evidence available to the model.
      JSON.stringify(output).length > 14_000
    )
      continue;
    const scope = { owner: input.owner.trim(), repo: input.repo.trim() };
    const number = typeof input.prNumber === "number" ? input.prNumber : 0;
    switch (input.action) {
      case "get_pr":
        if (
          typeof output.headSha === "string" &&
          /^[a-f0-9]{40}$/i.test(output.headSha) &&
          typeof output.baseSha === "string" &&
          /^[a-f0-9]{40}$/i.test(output.baseSha) &&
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
            baseSha: output.baseSha,
            fileCount: output.changedFiles,
          });
        break;
      case "list_pr_files": {
        if (!Array.isArray(output.files)) break;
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
        const list = {
          ...scope,
          action: "files" as const,
          number,
          fileCount: files.length,
          paths,
        };
        // Old result format: only an explicitly complete single list can
        // contribute to the legacy full-diff proof.
        if (output.page === undefined && output.hasNextPage === undefined) {
          // No legacy single-page receipt can establish approval coverage.
          break;
        }
        const expectedLimit = Math.min(
          40,
          Math.max(
            1,
            Math.trunc(
              typeof input.limit === "number" && Number.isFinite(input.limit)
                ? input.limit
                : 20,
            ),
          ),
        );
        if (
          output.page !== (input.page ?? 1) ||
          output.perPage !== expectedLimit ||
          typeof output.page !== "number" ||
          !Number.isInteger(output.page) ||
          output.page < 1 ||
          typeof output.hasNextPage !== "boolean" ||
          output.truncated !== output.hasNextPage ||
          files.length > expectedLimit ||
          (output.hasNextPage && files.length !== expectedLimit) ||
          output.fileView !== (input.fileView ?? "patches")
        )
          break;
        const manifest: ManifestFile[] = [];
        const patches: ManifestFile[] = [];
        let valid = true;
        for (const f of files) {
          if (
            !f ||
            typeof f.filename !== "string" ||
            !f.filename ||
            typeof f.status !== "string" ||
            typeof f.additions !== "number" ||
            typeof f.deletions !== "number" ||
            !Number.isInteger(f.additions) ||
            !Number.isInteger(f.deletions) ||
            f.additions < 0 ||
            f.deletions < 0
          ) {
            valid = false;
            break;
          }
          const item = {
            filename: f.filename,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            ...(typeof f.previousFilename === "string"
              ? { previousFilename: f.previousFilename }
              : {}),
          };
          manifest.push(item);
          if (
            output.fileView === "patches" &&
            f.patchComplete === true &&
            f.patchTruncated === false &&
            typeof f.patch === "string" &&
            isCompleteGithubFilePatch(f.patch, f.additions, f.deletions)
          )
            patches.push(item);
        }
        if (valid)
          evidence.push({
            ...list,
            page: output.page,
            perPage: expectedLimit,
            hasNextPage: output.hasNextPage,
            manifest,
            patches,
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
          output.encoding === "utf8" &&
          typeof output.size === "number" &&
          Number.isSafeInteger(output.size) &&
          output.size >= 0 &&
          new TextEncoder().encode(output.content).length === output.size &&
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

/** A complete manifest is a contiguous, same-page-size GitHub sequence
 * with a last page, exact changed-file count and no duplicated paths. A
 * page from one traversal cannot fill a different traversal's gap. */
function completeManifest(
  evidence: readonly Evidence[],
  expectedCount: number,
): ManifestFile[] | null {
  const groups = new Map<number, Evidence[]>();
  const observed = new Map<string, string>();
  for (const entry of evidence) {
    if (
      entry.action !== "files" ||
      entry.page === undefined ||
      entry.perPage === undefined ||
      entry.manifest === undefined
    )
      continue;
    for (const file of entry.manifest) {
      const metadata = JSON.stringify(file);
      const prior = observed.get(file.filename);
      if (prior !== undefined && prior !== metadata) return null;
      observed.set(file.filename, metadata);
    }
    const group = groups.get(entry.perPage) ?? [];
    group.push(entry);
    groups.set(entry.perPage, group);
  }
  let candidate: ManifestFile[] | null = null;
  for (const group of groups.values()) {
    const pages = new Map<number, Evidence>();
    for (const entry of group) {
      if (entry.page === undefined) return null;
      const prior = pages.get(entry.page);
      if (
        prior &&
        (prior.hasNextPage !== entry.hasNextPage ||
          JSON.stringify(prior.manifest) !== JSON.stringify(entry.manifest))
      )
        return null;
      pages.set(entry.page, entry);
    }
    const result: ManifestFile[] = [];
    let complete = false;
    for (let page = 1; page <= pages.size; page++) {
      const current = pages.get(page);
      if (!current?.manifest) break;
      result.push(...current.manifest);
      if (current.hasNextPage === false) {
        complete = page === pages.size;
        break;
      }
    }
    if (complete) {
      if (
        result.length !== expectedCount ||
        new Set(result.map((file) => file.filename)).size !== result.length ||
        observed.size !== result.length
      )
        return null;
      candidate = result;
    }
  }
  return candidate;
}

/** Conservative approval prerequisite: observe the same exact head and base
 * before and after complete paginated manifest, validated per-file patches,
 * and whole UTF-8 file reads for non-deleted paths. Raw PR diff text cannot
 * establish per-file completeness. Head/base observations are not a pinned
 * snapshot and cannot detect an intervening change and reversal. This proves
 * evidence was retrieved, not that a model reasoned correctly. */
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
    typeof first.entry.baseSha !== "string" ||
    !/^[a-f0-9]{40}$/i.test(first.entry.baseSha) ||
    heads.some(
      ({ entry }) =>
        entry.sha !== target.headSha ||
        entry.baseSha !== first.entry.baseSha ||
        entry.fileCount !== first.entry.fileCount,
    )
  )
    return false;
  const bracketed = scoped.slice(first.index + 1, last.index);
  const files = new Set(
    bracketed
      .filter(
        (entry) => entry.action === "file" && entry.sha === target.headSha,
      )
      .map((entry) => entry.path),
  );
  const manifest = completeManifest(bracketed, first.entry.fileCount ?? -1);
  if (!manifest || manifest.length === 0) return false;
  const availablePatches = new Set(
    bracketed
      .flatMap((entry) => entry.patches ?? [])
      .map((file) => JSON.stringify(file)),
  );
  return (
    manifest.every((file) => availablePatches.has(JSON.stringify(file))) &&
    manifest
      .filter((file) => file.status !== "removed")
      .every((file) => files.has(file.filename))
  );
}

/** Return the verified observed base only when the complete proof passes. */
export function verifiedReviewCoverageBaseSha(
  evidence: readonly Evidence[],
  target: Parameters<typeof hasVerifiedReviewCoverage>[1],
): string | null {
  if (!hasVerifiedReviewCoverage(evidence, target)) return null;
  return (
    evidence.find(
      (entry) =>
        entry.action === "head" &&
        entry.owner.toLowerCase() === target.repoOwner.toLowerCase() &&
        entry.repo.toLowerCase() === target.repoName.toLowerCase() &&
        entry.number === target.prNumber &&
        entry.sha === target.headSha,
    )?.baseSha ?? null
  );
}
