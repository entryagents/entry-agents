/** Distinguish absent measurements from a successful empty result. A refresh
 * failure with cached measurements is stale, not a reason to erase the data. */
export function deriveUsagePresentation(input: {
  hasSelectedData: boolean;
  loadingSelected: boolean;
  selectedError: boolean;
  hasFullData: boolean;
  loadingFull: boolean;
}) {
  return {
    unavailable: !input.hasSelectedData && !input.loadingSelected,
    stale: input.hasSelectedData && input.selectedError,
    activityUnavailable: !input.hasFullData && !input.loadingFull,
  };
}
