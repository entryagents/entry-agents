/** Stable application errors for ingress refusal; does not authorize anything. */
export function botDeniedResponse(result: {
  isBot: boolean;
  ingressStatus?: number;
}): Response | null {
  if (!result.isBot) return null;
  const status =
    result.ingressStatus === 429
      ? 429
      : result.ingressStatus === 503
        ? 503
        : 403;
  if (status === 403)
    return Response.json(
      { error: "Access denied" },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  return Response.json(
    {
      error:
        status === 429
          ? "Too many requests"
          : "Request verification unavailable",
    },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        ...(status === 429 ? { "Retry-After": "60" } : {}),
      },
    },
  );
}
