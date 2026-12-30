export const PROVISIONING_STATE_UNKNOWN_NOTICE =
  "Workspace setup status could not be verified. No replacement workspace was started. Retry shortly.";

/** This admission was not authorized by the current provisioning owner.
 * Do not translate it into a failure that clears the retained claim. */
export class ProvisioningClaimRetainedError extends Error {
  constructor() {
    super(PROVISIONING_STATE_UNKNOWN_NOTICE);
    this.name = "ProvisioningClaimRetainedError";
  }
}
