// Deliberately no environment switch. App/World start protocol, deployment
// compatibility and ingress recovery must be verified before activation.
export function durableSegmentHandoffEnabled(): boolean {
  return false;
}
