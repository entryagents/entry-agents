import { expect, test } from "bun:test";
import {
  classifyReviewDispatchRows,
  resolveReviewConfigIdentity,
} from "./review-config-identity";
const request = { repoOwner: "EntryAgents", repoName: "Entry-Agents" };
const current = {
  id: 1329350074,
  name: "entry-agents",
  owner: { login: "entryagents" },
  full_name: "entryagents/entry-agents",
  permissions: { push: true },
};
test("same path with different case resolves only verified canonical casing", () => {
  expect(resolveReviewConfigIdentity(request, current.id, current)).toEqual({
    repoOwner: "entryagents",
    repoName: "entry-agents",
  });
});
test("transfer, rename, ID mismatch, missing metadata, and lost write authority fail closed", () => {
  for (const data of [
    null,
    { ...current, id: 1 },
    {
      ...current,
      owner: { login: "thirdbase1" },
      full_name: "thirdbase1/entry-agents",
    },
    { ...current, name: "renamed", full_name: "entryagents/renamed" },
    { ...current, full_name: "thirdbase1/entry-agents" },
    { ...current, permissions: { push: false } },
  ]) {
    expect(resolveReviewConfigIdentity(request, current.id, data)).toBeNull();
  }
  // Former owner redirect returns the exact current repo ID but must not carry over settings.
  expect(
    resolveReviewConfigIdentity(
      { ...request, repoOwner: "thirdbase1" },
      current.id,
      current,
    ),
  ).toBeNull();
});

test("dispatch policy holds disabled alias-only, enabled alias-only and mixed rows", () => {
  const exact = { repoOwner: "owner", repoName: "repo", enabled: true };
  const alias = { repoOwner: "Owner", repoName: "Repo", enabled: true };
  for (const rows of [
    [alias],
    [{ ...alias, enabled: false }],
    [exact, alias],
    [{ ...exact, enabled: false }, alias],
  ]) {
    expect(classifyReviewDispatchRows(rows, "owner", "repo")).toEqual({
      configs: [],
      caseAlias: true,
    });
  }
  expect(classifyReviewDispatchRows([], "owner", "repo")).toEqual({
    configs: [],
    caseAlias: false,
  });
  expect(classifyReviewDispatchRows([exact], "owner", "repo")).toEqual({
    configs: [exact],
    caseAlias: false,
  });
});
