// Server-side only. These credentials are deployment-scoped, never user tool arguments.
const PARALLEL_URL = "https://api.parallel.ai/v1/search";
const EXA_URL = "https://api.exa.ai/search";
const TIMEOUT_MS = 15_000;
const MAX_EXCERPT_CHARS = 500;
const MAX_TOTAL_EXCERPT_CHARS = 4_000;
const MAX_QUERY_CHARS = 1_024;
const MAX_OBJECTIVE_CHARS = 4_096;
export const MAX_RESULTS = 8;

type Route = "parallel" | "exa-lite" | "exa-auto";
type Policy = Route | "dynamic";
type SearchInput = { queries: string[]; objective?: string };
type SearchConfig = {
  policy: Policy;
  maxCostMicroUsd: number;
  parallelKey?: string;
  exaKey?: string;
};
type SearchResult = {
  url: string;
  title: string | null;
  publish_date: string | null;
  excerpts: string[];
};
type SearchFetch = (url: string, options: RequestInit) => Promise<Response>;
type SearchOutput =
  | { success: true; results: SearchResult[] }
  | { success: false; error: string };

// Public list prices, not a credit balance or invoice. Charge the *attempt* to
// our per-call budget even when the request fails (the provider may bill it).
// https://docs.parallel.ai/search/modes and https://exa.ai/pricing/
const ROUTE_COST: Record<Route, number> = {
  parallel: 1_000,
  "exa-lite": 4_000,
  "exa-auto": 7_000,
};
const MAX_COST_MICRO_USD = 8_000;

export function readWebSearchConfig(
  env: Record<string, string | undefined>,
): SearchConfig {
  const requested = env.WEB_SEARCH_POLICY;
  const policy: Policy =
    requested === "dynamic" ||
    requested === "exa-lite" ||
    requested === "exa-auto"
      ? requested
      : "parallel";
  const budget = env.WEB_SEARCH_MAX_COST_MICRO_USD;
  const maxCostMicroUsd =
    budget && /^\d+$/.test(budget) && Number.isSafeInteger(Number(budget))
      ? Math.min(Number(budget), MAX_COST_MICRO_USD)
      : ROUTE_COST.parallel;
  return {
    policy,
    maxCostMicroUsd,
    parallelKey: env.PARALLEL_API_KEY?.trim() || undefined,
    // Explicit admin opt-in to a new third-party processor is required.
    exaKey:
      policy === "parallel" ? undefined : env.EXA_API_KEY?.trim() || undefined,
  };
}

function supportsRoute(route: Route, config: SearchConfig): boolean {
  return Boolean(route === "parallel" ? config.parallelKey : config.exaKey);
}

export function planWebSearch(
  input: SearchInput,
  config: SearchConfig,
): Route[] {
  const affordable = (route: Route) =>
    supportsRoute(route, config) && ROUTE_COST[route] <= config.maxCostMicroUsd;
  if (config.policy === "parallel") {
    return affordable("parallel") ? ["parallel"] : [];
  }

  const text = [...input.queries, input.objective ?? ""]
    .join(" ")
    .toLowerCase();
  // Conservative deterministic routing hypothesis, not a measured quality claim.
  // Keep fresh and general lookup on the established cheap default. Use Exa
  // semantic retrieval for technical sources or explicit multi-source research.
  const fresh =
    /\b(today|latest|breaking|current(?:ly)?|live|news|weather|stock price|exchange rate)\b/.test(
      text,
    );
  const research =
    /\b(compare|comparison|benchmarks?|literature|research papers?|multi[- ]source|systematic review)\b/.test(
      text,
    );
  const technical =
    /\b(api|sdk|documentation|docs|github|changelog|typescript|javascript|python|rust|postgres|reference|repository)\b/.test(
      text,
    );
  let preference: Route[];
  if (config.policy === "exa-auto") {
    preference = ["exa-auto", "exa-lite", "parallel"];
  } else if (config.policy === "exa-lite") {
    preference = ["exa-lite", "parallel"];
  } else if (!fresh && research) {
    preference = ["exa-auto", "exa-lite", "parallel"];
  } else if (!fresh && technical) {
    preference = ["exa-lite", "parallel"];
  } else {
    preference = ["parallel", "exa-lite"];
  }

  const primary = preference.find(affordable);
  if (!primary) return [];
  const alternate: Route = primary === "parallel" ? "exa-lite" : "parallel";
  // Never retry the same provider or fan out multiple paid Exa calls.
  return affordable(alternate) &&
    ROUTE_COST[primary] + ROUTE_COST[alternate] <= config.maxCostMicroUsd
    ? [primary, alternate]
    : [primary];
}

function nullableText(value: unknown, maxChars: number): string | null {
  return typeof value === "string" ? value.slice(0, maxChars) : null;
}

function normalizeResults(data: unknown, route: Route): SearchResult[] | null {
  if (
    !data ||
    typeof data !== "object" ||
    !("results" in data) ||
    !Array.isArray(data.results)
  ) {
    return null;
  }
  const results: SearchResult[] = [];
  let remaining = MAX_TOTAL_EXCERPT_CHARS;
  const seen = new Set<string>();
  for (const result of data.results) {
    if (
      !result ||
      typeof result !== "object" ||
      typeof result.url !== "string" ||
      result.url.length > 2_048
    )
      continue;
    try {
      const url = new URL(result.url);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password
      )
        continue;
    } catch {
      continue;
    }
    if (seen.has(result.url)) continue;
    seen.add(result.url);
    const snippets: unknown =
      route === "parallel" ? result.excerpts : result.highlights;
    const excerpts: string[] = [];
    if (Array.isArray(snippets)) {
      for (const snippet of snippets) {
        if (remaining <= 0) break;
        if (typeof snippet !== "string" || !snippet.trim()) continue;
        const limit = Math.min(MAX_EXCERPT_CHARS, remaining);
        const bounded =
          snippet.length > limit
            ? snippet.slice(0, Math.max(0, limit - 1)) + "…"
            : snippet;
        excerpts.push(bounded);
        remaining -= bounded.length;
      }
    }
    results.push({
      url: result.url,
      title: nullableText(result.title, 500),
      publish_date: nullableText(
        route === "parallel" ? result.publish_date : result.publishedDate,
        64,
      ),
      excerpts,
    });
    if (results.length >= MAX_RESULTS) break;
  }
  return results;
}

function requestBody(route: Route, input: SearchInput) {
  const queries = input.queries
    .slice(0, 3)
    .map((q) => q.slice(0, MAX_QUERY_CHARS));
  const objective = input.objective?.slice(0, MAX_OBJECTIVE_CHARS);
  if (route === "parallel") {
    return {
      search_queries: queries,
      objective: objective ?? null,
      mode: "fast",
      max_chars_total: MAX_TOTAL_EXCERPT_CHARS,
    };
  }
  // Exa Lite and Auto accept one query string, unlike Parallel's query array.
  // Keep every query's terms; do not use additionalQueries (deep-only/extra cost).
  return {
    query: queries.join("; "),
    ...(objective ? { objective } : {}),
    type: route === "exa-lite" ? "lite" : "auto",
    numResults: MAX_RESULTS,
    contents: { highlights: true },
  };
}

export async function executeWebSearch(
  input: SearchInput,
  config: SearchConfig,
  abortSignal?: AbortSignal,
  fetcher: SearchFetch = fetch,
): Promise<SearchOutput> {
  const routes = planWebSearch(input, config);
  if (routes.length === 0) {
    return {
      success: false,
      error:
        "Web search is not configured or its search budget is unavailable.",
    };
  }

  // A single shared deadline, including the optional fallback. Do not restart
  // the 15-second window or fan out if the caller cancels.
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const signal = abortSignal
    ? AbortSignal.any([abortSignal, deadline])
    : deadline;
  let lastError = "Search failed; try again later.";
  for (const route of routes) {
    if (signal.aborted) break;
    try {
      const response = await fetcher(
        route === "parallel" ? PARALLEL_URL : EXA_URL,
        {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            "x-api-key":
              (route === "parallel" ? config.parallelKey : config.exaKey) ?? "",
          },
          body: JSON.stringify(requestBody(route, input)),
          signal,
        },
      );
      if (signal.aborted) break;
      if (!response.ok) {
        // Never return provider bodies/errors: they can echo credentials or queries.
        lastError = `Search failed (HTTP ${response.status}).`;
        void response.body?.cancel().catch(() => undefined);
        if (
          ![402, 408, 429].includes(response.status) &&
          response.status < 500
        ) {
          return { success: false, error: lastError };
        }
        continue;
      }
      const results = normalizeResults(await response.json(), route);
      if (signal.aborted) break;
      if (results === null) {
        lastError = "Search returned an invalid response.";
        continue;
      }
      if (results.length > 0 || route === routes.at(-1)) {
        return { success: true, results };
      }
      // Empty valid results: try the alternative once, within the same budget.
      lastError = "Search returned no results.";
    } catch {
      // Do not expose the raw exception message (it may contain sensitive data).
      lastError = "Search request failed.";
    }
  }
  return signal.aborted
    ? {
        success: false,
        error: abortSignal?.aborted
          ? "Search was cancelled."
          : "Search timed out.",
      }
    : { success: false, error: lastError };
}
