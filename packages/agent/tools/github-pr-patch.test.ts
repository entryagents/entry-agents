import { expect, test } from "bun:test";
import { isCompleteGithubFilePatch } from "./github-pr-patch";

test("complete unified patches require hunk and aggregate line counts to agree", () => {
  const patch = "@@ -1,3 +1,3 @@\n unchanged\n-old\n+new\n more";
  expect(isCompleteGithubFilePatch(patch, 1, 1)).toBe(true);
  expect(isCompleteGithubFilePatch(patch, 2, 1)).toBe(false);
  expect(
    isCompleteGithubFilePatch(patch.split("\n").slice(0, -1).join("\n"), 1, 1),
  ).toBe(false);
  expect(isCompleteGithubFilePatch(patch + "\n+injected", 2, 1)).toBe(false);
  expect(isCompleteGithubFilePatch("Binary files differ", 0, 0)).toBe(false);
  expect(isCompleteGithubFilePatch(undefined, 0, 0)).toBe(false);
  expect(isCompleteGithubFilePatch("", 0, 0)).toBe(false);
});

test("valid multiple hunks and no-newline markers work; missing latter hunk fails count", () => {
  const first =
    "@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file";
  const second = "@@ -9,0 +10,2 @@\n+more\n+lines";
  expect(isCompleteGithubFilePatch(first + "\n" + second, 3, 1)).toBe(true);
  expect(isCompleteGithubFilePatch(first, 3, 1)).toBe(false);
  expect(isCompleteGithubFilePatch(first + "\n" + first, 2, 2)).toBe(false);
  expect(isCompleteGithubFilePatch("@@ -1,1 +0,0 @@\n-removed", 0, 1)).toBe(
    true,
  );
});
