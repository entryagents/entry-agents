/** The Gateway reports how many attempts contributed a complete or partial
 * configured-price estimate. This never certifies an actual provider bill. */
export interface GatewayCostCoverage {
  completeEstimate: number;
  partialLowerBound: number;
  unknown: number;
}

const validCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Omitted/malformed metadata from an older or mixed Gateway is not zero. */
export function parseGatewayCostCoverage(
  requests: unknown,
  coverage: unknown,
): GatewayCostCoverage | undefined {
  if (!validCount(requests) || !coverage || typeof coverage !== "object")
    return undefined;
  const { completeEstimate, partialLowerBound, unknown } = coverage as Record<
    string,
    unknown
  >;
  if (
    !validCount(completeEstimate) ||
    !validCount(partialLowerBound) ||
    !validCount(unknown) ||
    completeEstimate + partialLowerBound + unknown !== requests
  )
    return undefined;
  return { completeEstimate, partialLowerBound, unknown };
}

const dbCount = (value: unknown): number | undefined => {
  const n =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return validCount(n) ? n : undefined;
};

/** Both optional columns must exist and reconcile; partial migrations do not
 * invent a coverage observation. No additional database query is needed. */
export function databaseGatewayCostCoverage(
  requests: unknown,
  priced: unknown,
  partial: unknown,
): GatewayCostCoverage | undefined {
  const total = dbCount(requests);
  const completeEstimate = dbCount(priced);
  const partialLowerBound = dbCount(partial);
  if (
    total === undefined ||
    completeEstimate === undefined ||
    partialLowerBound === undefined ||
    completeEstimate + partialLowerBound > total
  )
    return undefined;
  return {
    completeEstimate,
    partialLowerBound,
    unknown: total - completeEstimate - partialLowerBound,
  };
}
