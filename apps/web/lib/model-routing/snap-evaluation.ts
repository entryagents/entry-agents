import {
  buildSnapRequest,
  makeShadowState,
  parseSnapResponse,
  type DecisionLabels,
} from "./snap-decision";

/** Golden synthetic cases, not customer messages, and not actual coding runs.
 * 100 distinct task summaries × 10 budget states = 1,000 classifier decisions.
 * No model output is used to generate the labels. */
const subjects = [
  "a calendar",
  "a document editor",
  "an inventory system",
  "a navigation menu",
  "a billing dashboard",
  "a recipe planner",
  "a diagram editor",
  "an accessibility checker",
  "a report builder",
  "a note organizer",
] as const;
const archetypes: readonly {
  expected: DecisionLabels;
  summary: (subject: string) => string;
}[] = [
  {
    expected: { family: "conversation", complexity: "routine" },
    summary: (s) =>
      `Explain in two plain sentences what ${s} is and why people use it. No code or research is required.`,
  },
  {
    expected: { family: "coding", complexity: "routine" },
    summary: (s) =>
      `Implement a small pure function for ${s} which converts an empty string to an empty list. Add one unit test. No external dependencies.`,
  },
  {
    expected: { family: "coding", complexity: "complex" },
    summary: (s) =>
      `Implement a durable synchronization architecture for ${s} across relational storage, offline clients and background workers. Handle conflicting edits and atomic migrations. Validate crash recovery, concurrency and compatibility.`,
  },
  {
    expected: { family: "review", complexity: "routine" },
    summary: (s) =>
      `Review a small proposed change to the text label in ${s}. Identify any obvious typo or inconsistency without changing code.`,
  },
  {
    expected: { family: "review", complexity: "complex" },
    summary: (s) =>
      `Review a proposed multicomponent redesign of ${s} for interface contracts, accessibility, failover, data integrity and compatibility. Assess interactions and test evidence without making changes.`,
  },
  {
    expected: { family: "research", complexity: "routine" },
    summary: (s) =>
      `Find the official documentation for one standard keyboard interaction relevant to ${s}. Cite the authoritative reference and summarize its recommendation.`,
  },
  {
    expected: { family: "research", complexity: "complex" },
    summary: (s) =>
      `Research competing approaches to designing ${s} across five standards and multiple published usability studies. Compare contradictory findings, limitations, measurement methods and deployment tradeoffs.`,
  },
  {
    expected: { family: "creative", complexity: "routine" },
    summary: (s) =>
      `Draft three short fictional onboarding taglines for ${s}. Use an inviting tone; no development or research is needed.`,
  },
  {
    expected: { family: "creative", complexity: "complex" },
    summary: (s) =>
      `Develop a coherent fictional product campaign for ${s}, with narrative arc, messaging hierarchy, distinct personas, an accessible visual language, and consistent copy across multiple channels.`,
  },
  {
    expected: { family: "other", complexity: "uncertain" },
    summary: (s) =>
      `Something about ${s}. No desired change, goal, context, or deliverable was provided.`,
  },
];
const budgets = [0, 10, 99, 100, 320, 499, 500, 1800, 2500, 10000];
export function goldenSnapFixtures() {
  // A capped or interrupted live run must cover distinct task summaries
  // first, not exhaust adjacent budget variants of one task. Rotate each
  // subject/template's budget index across ten paired rounds.
  return budgets.flatMap((_, round) =>
    subjects.flatMap((_, offset) =>
      archetypes.map((a, i) => {
        const j = (offset + i) % subjects.length;
        const s = subjects[j];
        const k = (offset + i + round) % budgets.length;
        const summary = a.summary(s);
        return {
          id: `synthetic_${i}_${j}_${k}`,
          expected: a.expected,
          summary,
          state: makeShadowState({
            prompt: summary,
            balanceCents: budgets[k],
            windows: {
              fiveHour: [k * 10, 100],
              weekly: [(9 - k) * 10, 100],
              cycle: [k === 5 ? 30 : k * 5, 100],
            },
          }),
        };
      }),
    ),
  );
}

/** Hard $1 maximum for this synthetic evaluation ONLY. Not a replacement for
 * the Gateway's durable balance reservation or authoritative usage ledger.
 * No network layer, secret access, concurrent sends, automatic retry or logs. */
export const MAX_EVALUATION_MICROS = 1_000_000;
const RESERVE_MICROS = 16_000;
export interface EvaluationRow {
  id: string;
  requestId: string;
  expected: DecisionLabels;
  observed: DecisionLabels | null;
  correct: boolean;
  estimatedCostMicros: number;
}
export interface EvaluationReport {
  rows: EvaluationRow[];
  accountedMicros: number;
  stopReason: "completed" | "budget" | "uncertain_receipt";
}

function receiptCostMicros(body: unknown): number | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  const g = b.gateway as Record<string, unknown> | undefined;
  const u = b.usage as Record<string, unknown> | undefined;
  if (
    b.model !== "subq-snap-1.3" ||
    !g ||
    !u ||
    g.cost_basis !== "known_input_tokens" ||
    typeof g.request_id !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(g.request_id) ||
    !Number.isSafeInteger(u.input_tokens) ||
    (u.input_tokens as number) <= 0 ||
    (u.input_tokens as number) > 393_216 ||
    u.output_tokens !== 0 ||
    typeof g.estimated_cost_usd !== "number" ||
    !Number.isFinite(g.estimated_cost_usd) ||
    g.estimated_cost_usd <= 0 ||
    g.estimated_cost_usd > 0.016
  )
    return null;
  // Round every request UP, never down. Trust only a separately authenticated
  // Gateway transport; receipt cost cannot prove actual provider accounting.
  return Math.max(
    Math.ceil(g.estimated_cost_usd * 1_000_000),
    Math.ceil((u.input_tokens as number) * 0.04),
  );
}

export async function evaluateGoldenSnap(params: {
  maxSpendMicros: number;
  /** Fresh opaque prefix persisted by the evaluator; never an account id. */
  runId: string;
  send: (
    request: ReturnType<typeof buildSnapRequest>,
    idempotencyKey: string,
    signal: AbortSignal,
  ) => Promise<unknown>;
  fixtures?: ReturnType<typeof goldenSnapFixtures>;
  timeoutMs?: number;
  /** Optional durable sink; a failed write stops before any next request. */
  onReceipt?: (row: EvaluationRow, accountedMicros: number) => Promise<void>;
}): Promise<EvaluationReport> {
  if (
    !Number.isSafeInteger(params.maxSpendMicros) ||
    params.maxSpendMicros < 0 ||
    params.maxSpendMicros > MAX_EVALUATION_MICROS ||
    !/^[A-Za-z0-9_-]{16,64}$/.test(params.runId)
  )
    throw new Error("invalid_evaluation_limits");
  const timeoutMs = params.timeoutMs ?? 2000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000)
    throw new Error("invalid_evaluation_timeout");
  // Reject non-canonical fixture overrides so no raw production messages can be
  // accidentally sent through the synthetic harness. Allow only a subset of IDs.
  const all = goldenSnapFixtures();
  const ids = new Set(
    params.fixtures?.map((f) => f.id) ?? all.map((f) => f.id),
  );
  const fixtures = all.filter((f) => ids.has(f.id));
  if (fixtures.length !== ids.size)
    throw new Error("unknown_synthetic_fixture");
  const report: EvaluationReport = {
    rows: [],
    accountedMicros: 0,
    stopReason: "completed",
  };
  const receiptIds = new Set<string>();
  for (const f of fixtures) {
    if (report.accountedMicros + RESERVE_MICROS > params.maxSpendMicros) {
      report.stopReason = "budget";
      break;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let response: unknown;
    try {
      response = await Promise.race([
        Promise.resolve().then(() =>
          params.send(
            buildSnapRequest(f.state, {
              source: "synthetic_fixture",
              text: f.summary,
            }),
            `${params.runId}_${f.id}`,
            controller.signal,
          ),
        ),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(null);
          }, timeoutMs);
        }),
      ]);
    } catch {
      response = null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const cost = receiptCostMicros(response);
    const receiptId =
      cost !== null
        ? (response as { gateway: { request_id: string } }).gateway.request_id
        : null;
    if (
      cost === null ||
      cost > RESERVE_MICROS ||
      receiptId === null ||
      receiptIds.has(receiptId)
    ) {
      report.accountedMicros += RESERVE_MICROS;
      report.stopReason = "uncertain_receipt";
      break;
    }
    receiptIds.add(receiptId);
    report.accountedMicros += cost;
    const observed = parseSnapResponse(response, true);
    // Only a verified native uncertain label counts: malformed answers remain null.
    const correct =
      observed?.family === f.expected.family &&
      observed.complexity === f.expected.complexity;
    const row: EvaluationRow = {
      id: f.id,
      requestId: receiptId,
      expected: f.expected,
      observed,
      correct,
      estimatedCostMicros: cost,
    };
    report.rows.push(row);
    if (params.onReceipt)
      await params.onReceipt(
        {
          ...row,
          expected: { ...row.expected },
          observed: row.observed ? { ...row.observed } : null,
        },
        report.accountedMicros,
      );
  }
  return report;
}

/** Report label quality and invariance separately. These are classifier
 * results, not downstream coding success or authorization to use a model. */
export function summarizeGoldenSnap(report: EvaluationReport) {
  const canonical = new Map(goldenSnapFixtures().map((f) => [f.id, f]));
  const groups = new Map<string, EvaluationRow[]>();
  const seen = new Set<string>();
  let verifiedLabels = 0;
  let correctLabels = 0;
  for (const row of report.rows) {
    const fixture = canonical.get(row.id);
    if (!fixture || seen.has(row.id))
      throw new Error("invalid_evaluation_report");
    seen.add(row.id);
    const key = fixture.summary;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
    if (row.observed !== null) {
      verifiedLabels++;
      if (
        row.observed.family === fixture.expected.family &&
        row.observed.complexity === fixture.expected.complexity
      )
        correctLabels++;
    }
  }
  let completeBudgetPairs = 0;
  let verifiedBudgetPairs = 0;
  let invariantBudgetPairs = 0;
  for (const group of groups.values()) {
    if (group.length !== budgets.length) continue;
    completeBudgetPairs++;
    if (group.some((row) => row.observed === null)) continue;
    verifiedBudgetPairs++;
    if (
      group.every(
        (row) =>
          row.observed?.family === group[0].observed?.family &&
          row.observed?.complexity === group[0].observed?.complexity,
      )
    )
      invariantBudgetPairs++;
  }
  return {
    completedReceipts: report.rows.length,
    uniqueTaskSummaries: groups.size,
    verifiedLabels,
    correctLabels,
    completeBudgetPairs,
    verifiedBudgetPairs,
    invariantBudgetPairs,
    accountedMicros: report.accountedMicros,
    stopReason: report.stopReason,
  };
}
