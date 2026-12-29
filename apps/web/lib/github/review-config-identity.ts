/** Review configs are currently name-keyed. A transfer/rename redirect is not
 * authority to carry paid review settings to another path. Canonical casing
 * of the same path is safe only with current write permission and exact id. */
export function resolveReviewConfigIdentity(
  requested: { repoOwner: string; repoName: string },
  repositoryId: number,
  repo: {
    id?: number;
    name?: string;
    owner?: { login?: string } | null;
    full_name?: string;
    permissions?: { admin?: boolean; maintain?: boolean; push?: boolean };
  } | null,
): { repoOwner: string; repoName: string } | null {
  const owner = repo?.owner?.login;
  const name = repo?.name;
  if (
    !Number.isSafeInteger(repositoryId) ||
    repositoryId <= 0 ||
    repo?.id !== repositoryId ||
    typeof owner !== "string" ||
    !owner ||
    typeof name !== "string" ||
    !name ||
    repo.full_name !== `${owner}/${name}` ||
    owner.toLowerCase() !== requested.repoOwner.toLowerCase() ||
    name.toLowerCase() !== requested.repoName.toLowerCase() ||
    ![
      repo.permissions?.admin,
      repo.permissions?.maintain,
      repo.permissions?.push,
    ].some((p) => p === true)
  ) {
    return null;
  }
  return { repoOwner: owner, repoName: name };
}

/** Matches from the normalized DB lookup never inherit settings. */
export function classifyReviewDispatchRows<
  T extends { repoOwner: string; repoName: string },
>(
  rows: T[],
  repoOwner: string,
  repoName: string,
): { configs: T[]; caseAlias: boolean } {
  const caseAlias = rows.some(
    (row) => row.repoOwner !== repoOwner || row.repoName !== repoName,
  );
  return { configs: caseAlias ? [] : rows, caseAlias };
}
