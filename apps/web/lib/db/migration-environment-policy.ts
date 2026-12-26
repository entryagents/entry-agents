/**
 * Preview deployments can point at production's database (including cloned
 * Vercel projects). Never apply schema changes as a side effect of a preview
 * build unless its operator explicitly enabled migrations on an isolated DB.
 */
export function shouldApplyBuildMigrations(env: {
  VERCEL_ENV?: string;
  ENTRY_ALLOW_PREVIEW_DB_MIGRATIONS?: string;
}): boolean {
  return (
    env.VERCEL_ENV !== "preview" ||
    env.ENTRY_ALLOW_PREVIEW_DB_MIGRATIONS === "true"
  );
}
