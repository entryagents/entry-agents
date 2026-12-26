/** An interactive Boxd machine already has durable disk identity. Never
 * replace it implicitly to satisfy a project/branch reuse policy. Explicit
 * review isolation is separate: it must boot a clean checkout and leave the
 * original user's machine alone. */
export function mustRetainBoxdWorkspace(input: {
  state:
    | { type?: string; machineId?: unknown; machineName?: unknown }
    | null
    | undefined;
  reuseMode: string;
  reviewIsolation: boolean;
}): boolean {
  return (
    !input.reviewIsolation &&
    input.reuseMode === "detach-and-provision-fresh" &&
    input.state?.type === "boxd" &&
    (Boolean(input.state.machineId) || Boolean(input.state.machineName))
  );
}
