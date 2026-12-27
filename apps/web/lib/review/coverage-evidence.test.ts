import { expect, test } from "bun:test";
import {
  collectReviewCoverageEvidence,
  hasVerifiedReviewCoverage,
} from "./coverage-evidence";
import { extractPrReviewPayload } from "./publishable-output";

const sha = "a".repeat(40);
const target = {
  repoOwner: "owner",
  repoName: "repo",
  prNumber: 1,
  headSha: sha,
};
function part(
  action: string,
  result: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return {
    type: "tool-github_read",
    state: "output-available",
    input: { action, owner: "owner", repo: "repo", prNumber: 1, ...extra },
    output: { ok: true, ...result },
  };
}
const head = part("get_pr", {
  headSha: sha,
  baseSha: "b".repeat(40),
  changedFiles: 1,
  state: "open",
  number: 1,
});
const list = part("list_pr_files", {
  truncated: false,
  files: [{ filename: "a.ts", status: "modified" }],
});
const diff = part("get_pr_diff", {
  truncated: false,
  diff: "actual diff secret content",
});
const file = part(
  "get_file",
  {
    truncated: false,
    content: "file contents",
    path: "a.ts",
    size: 13,
    encoding: "utf8",
  },
  { ref: sha, path: "a.ts" },
);
const verify = (...parts: unknown[]) =>
  hasVerifiedReviewCoverage(collectReviewCoverageEvidence(parts), target);
test("approval evidence requires exact head/base bracketing and complete modern GitHub reads", () => {
  const changedFile = changed("a.ts");
  const receipt = patchPage(1, false, changedFile);
  expect(verify(head, receipt, file, head)).toBe(true);
  expect(verify(head, receipt, file)).toBe(false);
  expect(verify(head, receipt, head)).toBe(false);
  expect(
    verify(head, receipt, file, {
      ...head,
      output: { ...head.output, headSha: "c".repeat(40) },
    }),
  ).toBe(false);
  expect(
    verify(
      head,
      { ...receipt, output: { ...receipt.output, truncated: true } },
      file,
      head,
    ),
  ).toBe(false);
  expect(
    verify(
      head,
      receipt,
      { ...file, input: { ...file.input, ref: "main" } },
      head,
    ),
  ).toBe(false);
  expect(
    verify(
      head,
      receipt,
      { ...file, input: { ...file.input, repo: "other" } },
      head,
    ),
  ).toBe(false);
  expect(verify(head, receipt, { ...file, state: "output-error" }, head)).toBe(
    false,
  );
  expect(
    verify({ type: "text", text: JSON.stringify([head, receipt, file, head]) }),
  ).toBe(false);
  expect(verify(head, list, diff, file, head)).toBe(false);
});
test("provider-executed GitHub tool results cannot establish independent approval coverage", () => {
  const patch = patchPage(1, false, changed("a.ts"));
  const local = [head, patch, file, head];
  expect(verify(...local)).toBe(true);
  for (let index = 0; index < local.length; index++) {
    const spoofed = local.map((receipt, i) =>
      i === index ? { ...receipt, providerExecuted: true } : receipt,
    );
    expect(verify(...spoofed)).toBe(false);
  }
  expect(
    collectReviewCoverageEvidence(
      local.map((receipt) => ({
        ...receipt,
        providerExecuted: true,
      })),
    ),
  ).toEqual([]);
  expect(
    verify(
      ...local.map((receipt) => ({ ...receipt, providerExecuted: false })),
    ),
  ).toBe(true);
});

test("an authorization timeout never substitutes for required evidence or publishes approval", () => {
  const receipt = patchPage(1, false, changed("a.ts"));
  const timedOutFile = {
    ...file,
    output: {
      ok: false,
      error: "GitHub read authorization was interrupted or timed out.",
    },
  };
  const evidence = collectReviewCoverageEvidence([
    head,
    receipt,
    timedOutFile,
    head,
  ]);
  expect(evidence.some((entry) => entry.action === "file")).toBe(false);
  const complete = hasVerifiedReviewCoverage(evidence, target);
  expect(complete).toBe(false);
  // Even a dishonest or mistaken model claiming complete coverage can't
  // produce a GitHub approval without successful required read evidence.
  const declaredApproval =
    "```json\n" +
    JSON.stringify({
      verdict: "approve",
      summary: "No blocking issues.",
      coverage: "complete",
      confidence: 5,
      findings: [],
    }) +
    "\n```";
  expect(extractPrReviewPayload(declaredApproval, complete).verdict).toBe(
    "comment",
  );
  expect(verify(head, receipt, timedOutFile, file, head)).toBe(true);
});
test("deleted files require validated per-file patch, no impossible head file read", () => {
  const deleted = { ...changed("a.ts", "removed"), additions: 0, deletions: 1 };
  const receipt = patchPage(1, false, deleted);
  const removedPatch = {
    ...receipt,
    output: {
      ...receipt.output,
      files: [
        {
          ...deleted,
          patch: "@@ -1 +0,0 @@\n-old",
          patchComplete: true,
          patchTruncated: false,
        },
      ],
    },
  };
  expect(verify(head, removedPatch, head)).toBe(true);
  expect(verify(head, manifestPage(1, 1, false, [deleted]), diff, head)).toBe(
    false,
  );
});
test("coverage evidence is compact and never copies raw code or tool logs", () => {
  const evidence = JSON.stringify(
    collectReviewCoverageEvidence([head, list, diff, file, head]),
  );
  expect(evidence).not.toContain("actual diff secret content");
  expect(evidence).not.toContain("file contents");
});

test("tool results that hit the model-output ceiling or omit nonempty file bytes cannot prove coverage", () => {
  const receipt = patchPage(1, false, changed("a.ts"));
  expect(
    verify(
      head,
      receipt,
      { ...file, output: { ...file.output, content: "x".repeat(14000) } },
      head,
    ),
  ).toBe(false);
  expect(
    verify(
      head,
      receipt,
      { ...file, output: { ...file.output, content: "", size: 12 } },
      head,
    ),
  ).toBe(false);
});

const changed = (filename: string, status = "modified") => ({
  filename,
  status,
  additions: 1,
  deletions: 1,
});
const manifestPage = (
  page: number,
  limit: number,
  hasNextPage: boolean,
  files: ReturnType<typeof changed>[],
) =>
  part(
    "list_pr_files",
    {
      page,
      perPage: limit,
      hasNextPage,
      truncated: hasNextPage,
      fileView: "manifest",
      files,
    },
    { page, limit, fileView: "manifest" },
  );
const patchPage = (
  page: number,
  hasNextPage: boolean,
  file: ReturnType<typeof changed>,
  complete = true,
) =>
  part(
    "list_pr_files",
    {
      page,
      perPage: 1,
      hasNextPage,
      truncated: hasNextPage,
      fileView: "patches",
      files: [
        {
          ...file,
          patch: "@@ -1 +1 @@\n-old\n+new",
          patchComplete: complete,
          patchTruncated: false,
        },
      ],
    },
    { page, limit: 1, fileView: "patches" },
  );
const readPath = (path: string) =>
  part(
    "get_file",
    { truncated: false, content: "contents", path, size: 8, encoding: "utf8" },
    { ref: sha, path },
  );
const withCount = (changedFiles: number) => ({
  ...head,
  output: { ...head.output, changedFiles },
});
test("large overall diff can be verified via contiguous paginated manifest, all complete patches, pinned full-file reads", () => {
  const files = Array.from({ length: 45 }, (_, i) => changed(`src/f${i}.ts`));
  const h = withCount(files.length);
  const pages = [
    manifestPage(1, 40, true, files.slice(0, 40)),
    manifestPage(2, 40, false, files.slice(40)),
  ];
  const patches = files.map((file, i) =>
    patchPage(i + 1, i < files.length - 1, file),
  );
  const reads = files.map((file) => readPath(file.filename));
  const oversizedDiff = {
    ...diff,
    output: { ...diff.output, truncated: true },
  };
  expect(verify(h, ...pages, oversizedDiff, ...patches, ...reads, h)).toBe(
    true,
  );
  expect(
    verify(h, ...pages, oversizedDiff, ...patches.slice(1), ...reads, h),
  ).toBe(false);
  expect(
    verify(h, ...pages, oversizedDiff, ...patches, ...reads.slice(1), h),
  ).toBe(false);
  expect(
    verify(h, ...pages, oversizedDiff, ...patches, ...reads, {
      ...h,
      output: { ...h.output, headSha: "b".repeat(40) },
    }),
  ).toBe(false);
});
test("manifest proof fails closed on skipped pages, duplicate paths, inconsistent repeat, wrong metadata, and incomplete patches", () => {
  const a = changed("a.ts");
  const b = changed("b.ts");
  const h = withCount(2);
  const p1 = manifestPage(1, 1, true, [a]);
  const p2 = manifestPage(2, 1, false, [b]);
  const patches = [patchPage(1, true, a), patchPage(2, false, b)];
  const reads = [readPath(a.filename), readPath(b.filename)];
  expect(verify(h, p1, p2, ...patches, ...reads, h)).toBe(true);
  expect(verify(h, p1, manifestPage(3, 1, false, [b]), ...reads, diff, h)).toBe(
    false,
  );
  expect(verify(h, p1, manifestPage(2, 1, false, [a]), ...reads, diff, h)).toBe(
    false,
  );
  expect(
    verify(
      h,
      p1,
      p2,
      manifestPage(2, 1, false, [changed("c.ts")]),
      ...reads,
      diff,
      h,
    ),
  ).toBe(false);
  expect(
    verify(
      h,
      p1,
      p2,
      patches[0],
      patchPage(2, false, { ...b, additions: 2 }),
      ...reads,
      h,
    ),
  ).toBe(false);
  expect(
    verify(h, p1, p2, patches[0], patchPage(2, false, b, false), ...reads, h),
  ).toBe(false);
  expect(verify(h, p1, p2, ...patches, ...reads.slice(0, 1), h)).toBe(false);
});

test("raw nonempty text is not a complete changed-file patch, even with a correct pinned whole-file receipt", () => {
  const a = changed("a.ts");
  const h = withCount(1);
  expect(
    verify(h, manifestPage(1, 1, false, [a]), diff, readPath("a.ts"), h),
  ).toBe(false);
});
test("missing or unsupported file encoding and byte count cannot establish whole-file coverage", () => {
  const a = changed("a.ts");
  const h = withCount(1);
  const pages = [manifestPage(1, 1, false, [a]), patchPage(1, false, a)];
  const invalid = part(
    "get_file",
    { path: "a.ts", content: "", truncated: false },
    { path: "a.ts", ref: sha },
  );
  expect(verify(h, ...pages, invalid, h)).toBe(false);
});
test("same head and changed file count do not prove coverage if base SHA moves", () => {
  const a = changed("a.ts");
  const h = {
    ...withCount(1),
    output: { ...withCount(1).output, baseSha: "b".repeat(40) },
  };
  expect(
    verify(
      h,
      manifestPage(1, 1, false, [a]),
      patchPage(1, false, a),
      readPath("a.ts"),
      { ...h, output: { ...h.output, baseSha: "c".repeat(40) } },
    ),
  ).toBe(false);
});

test("actual patch counts are independently checked and empty file needs explicit encoding and size", () => {
  const a = changed("a.ts");
  const receipt = patchPage(1, false, a);
  const wrong = {
    ...receipt,
    output: {
      ...receipt.output,
      files: [
        {
          ...a,
          patch: "@@ -1 +1 @@\n-old\n+new\n+extra",
          patchComplete: true,
          patchTruncated: false,
        },
      ],
    },
  };
  expect(verify(head, wrong, readPath("a.ts"), head)).toBe(false);
  const empty = part(
    "get_file",
    { path: "a.ts", content: "", truncated: false, size: 0, encoding: "utf8" },
    { path: "a.ts", ref: sha },
  );
  expect(verify(head, receipt, empty, head)).toBe(true);
});
test("missing base SHA and unsupported encoding fail closed", () => {
  const receipt = patchPage(1, false, changed("a.ts"));
  const withoutBase = {
    ...head,
    output: { ...head.output, baseSha: undefined },
  };
  expect(verify(withoutBase, receipt, file, withoutBase)).toBe(false);
  expect(
    verify(
      head,
      receipt,
      { ...file, output: { ...file.output, encoding: "none" } },
      head,
    ),
  ).toBe(false);
});

test("older serialized coverage evidence without base SHA cannot bypass collector", () => {
  const receipt = patchPage(1, false, changed("a.ts"));
  const evidence = collectReviewCoverageEvidence([
    head,
    receipt,
    file,
    head,
  ]).map((entry) => ({ ...entry, baseSha: undefined }));
  expect(hasVerifiedReviewCoverage(evidence, target)).toBe(false);
});
