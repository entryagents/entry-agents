import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import {
  evaluateGoldenSnap,
  goldenSnapFixtures,
  MAX_EVALUATION_MICROS,
  summarizeGoldenSnap,
} from "../lib/model-routing/snap-evaluation";
import {
  createSnapGatewayTransport,
  SnapGatewayError,
} from "../lib/model-routing/snap-gateway-transport";

// Run only against the real, enrolled Gateway key whose decision-lane cap has
// been independently verified to be <= $1. No user messages or fallback routes.
async function main() {
  if (
    process.argv.length !== 4 ||
    process.argv[2] !== "--confirmed-one-dollar-cap"
  )
    throw new Error(
      "Usage: bun scripts/evaluate-snap-live.ts --confirmed-one-dollar-cap <new-report.jsonl>",
    );
  const apiKey = process.env.ENTRY_SNAP_EVALUATION_KEY;
  if (!apiKey) throw new Error("ENTRY_SNAP_EVALUATION_KEY is required");
  const transport = createSnapGatewayTransport({ apiKey });
  // A disabled, unavailable or unenrolled catalog stops without a paid request.
  await transport.preflight(AbortSignal.timeout(10_000));
  const runId = `snap_eval_${randomUUID()}`;
  // Persist the run ID before any dispatch; never overwrite or resume a report.
  const reportFile = await open(process.argv[3], "wx", 0o600);
  try {
    await reportFile.writeFile(
      JSON.stringify({ runId, status: "started" }) + "\n",
    );
    await reportFile.sync();
    const report = await evaluateGoldenSnap({
      maxSpendMicros: MAX_EVALUATION_MICROS,
      runId,
      fixtures: goldenSnapFixtures(),
      timeoutMs: 10_000,
      send: transport.send,
      onReceipt: async (row, accountedMicros) => {
        await reportFile.writeFile(
          JSON.stringify({ runId, status: "receipt", row, accountedMicros }) +
            "\n",
        );
        await reportFile.sync();
      },
    });
    const summary = summarizeGoldenSnap(report);
    // Append a terminal record rather than overwrite the original dispatch marker.
    await reportFile.writeFile(
      JSON.stringify({ runId, status: "finished", summary, report }) + "\n",
    );
    await reportFile.sync();
    console.log(JSON.stringify(summary, null, 2));
    if (report.stopReason !== "completed") process.exitCode = 2;
  } finally {
    await reportFile.close();
  }
}

main().catch((error: unknown) => {
  // Do not print provider payload, environment, request headers, or stack.
  console.error(
    error instanceof SnapGatewayError
      ? error.message
      : "Snap evaluation could not complete.",
  );
  process.exitCode = 1;
});
