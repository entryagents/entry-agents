import { useEffect, useLayoutEffect, useRef } from "react";
import type {
  LinkedPrReview,
  ReviewHistoryPage,
} from "@/lib/github/review-history";

type Input = {
  scope: string;
  history?: ReviewHistoryPage;
  pullRequests: ReadonlyArray<{
    number: number;
    latestReview?: LinkedPrReview | null;
  }>;
  selectedPrNumber: number | null;
  available: boolean;
  refresh: () => Promise<ReviewHistoryPage | undefined>;
};

const MAX_IDS = 512;

function eligible() {
  return document.visibilityState === "visible" && navigator.onLine !== false;
}

function missing(input: Input, attempted: ReadonlySet<string>) {
  const history = input.history;
  if (!history || !input.available) return [];
  const known = new Set(history.runs.map((run) => run.id));
  const boundary = history.runs.at(-1)?.createdAt;
  return input.pullRequests
    .flatMap(({ number, latestReview }) => {
      if (
        !latestReview ||
        (input.selectedPrNumber !== null &&
          number !== input.selectedPrNumber) ||
        known.has(latestReview.runId) ||
        attempted.has(latestReview.runId) ||
        (history.nextCursor && boundary && latestReview.createdAt < boundary)
      )
        return [];
      return [latestReview.runId];
    })
    .slice(0, MAX_IDS);
}

type Discovery = {
  latest?: Input;
  attempted: Set<string>;
  pending: Set<string>;
  inFlight: boolean;
};

function remember(set: Set<string>, id: string) {
  set.add(id);
  if (set.size > MAX_IDS) {
    const first = set.values().next();
    if (!first.done) set.delete(first.value);
  }
}

/** Discover new linked reviews using metadata already fetched by repo overview.
 * Never schedules polling or retry; coalesces new identities during an in-flight refresh.
 */
export function useReviewDiscovery(input: Input) {
  const current = useRef<Discovery | null>(null);
  useLayoutEffect(() => {
    const state: Discovery = {
      attempted: new Set(),
      pending: new Set(),
      inFlight: false,
    };
    current.current = state;
    return () => {
      if (current.current === state) current.current = null;
    };
  }, [input.scope]);

  // Bind availability and scope to the committed render before any passive work.
  useLayoutEffect(() => {
    if (current.current) current.current.latest = input;
  });

  useEffect(() => {
    const committed = current.current;
    if (!committed) return;
    const state: Discovery = committed;
    if (!eligible() || !input.available || !input.history) return;
    for (const id of missing(input, state.attempted))
      remember(state.pending, id);

    function drain() {
      const latest = state.latest;
      if (
        current.current !== state ||
        state.inFlight ||
        !latest ||
        !latest.history ||
        !latest.available ||
        !eligible()
      )
        return;
      const candidates = new Set(missing(latest, state.attempted));
      const ids = [...state.pending].filter((id) => candidates.has(id));
      state.pending.clear();
      if (!ids.length) return;
      for (const id of ids) remember(state.attempted, id);
      state.inFlight = true;
      void (async () => latest.refresh())()
        .then((result) => {
          if (current.current !== state || !result) return;
          // The returned page can already contain a signal observed during this request.
          for (const run of result.runs) {
            if (state.pending.delete(run.id)) remember(state.attempted, run.id);
          }
        })
        .catch(() => {
          // Existing focus/manual refresh remains available. Don't retry the same signal.
        })
        .finally(() => {
          if (current.current !== state) return;
          state.inFlight = false;
          drain();
        });
    }
    drain();
  });
}
