import "server-only";
import type { GenerateImageToolContext } from "@entry-agents/agent";
import {
  isGatewayImageGenerationEnabled,
  minImageTariffMicros,
  type GatewayImageModel,
} from "./image-catalog";
import { resolveUserGatewayImageModel } from "./image-user-access";
import {
  isImageGenerationConfigured,
  requestGatewayImage,
  resolveGatewayImageQuote,
  buildGeneratedImageResult,
} from "./gateway-image-transport";
import {
  claimImageDispatch,
  markImageDispatchUnknown,
  markImageReceiptVerified,
  attachImageArtifactCandidate,
  confirmImageArtifact,
  settleImageDispatch,
  readSettledImageDispatch,
  type ImageDispatchIdentity,
} from "./image-dispatch-store";

import {
  isImageStorageConfigured,
  prepareImageArtifact,
  stageImageArtifact,
} from "./image-artifacts";

type Identity = Omit<ImageDispatchIdentity, "toolCallId">;
export interface ImageGenerationBudget {
  enforceCreditBlock: boolean;
  maySpend(costMicros: number): boolean;
  onSettled(costMicros: number, balanceCents: number): void;
}

async function accessAllowed(
  userId: string,
  model: GatewayImageModel,
  enforceCreditBlock: boolean,
): Promise<boolean> {
  // Validate concrete image model access, not just the language turn's
  // original entitlement. No paid tool bypass for restricted Free accounts.
  if (!enforceCreditBlock) return true; // verified admin again under claim lock
  const { enforcePlanExpiry, getUsageWindowTotals, getUserCreditBreakdown } =
    await import("@/lib/billing/credit-ledger");
  const { getPlanDefinition } = await import("@/lib/billing/plans");
  const state = await enforcePlanExpiry(userId);
  if (!state || state.creditBalanceCents * 10_000 < model.costMicros)
    return false;
  const plan = getPlanDefinition(state.plan);
  if (plan.id === "free") {
    const { getFreeTierGateStatus } =
      await import("@/lib/db/platform-settings");
    const gate = await getFreeTierGateStatus();
    if (!gate.enabled) return false;
    // The explicitly opted-in Free image allowlist is checked separately
    // by resolveUserGatewayImageModel; never treat a text allowlist as
    // permission to select an image model.
  }
  if (plan.usageWindows) {
    const { evaluateModelCreditPacing } =
      await import("@/lib/billing/model-credit-pacing");
    const [totals, breakdown] = await Promise.all([
      getUsageWindowTotals(userId),
      getUserCreditBreakdown(userId),
    ]);
    const pacing = evaluateModelCreditPacing(
      totals,
      plan.usageWindows,
      breakdown?.purchasedCreditCents,
    );
    if (
      "blockedCode" in pacing ||
      (pacing.windowBudgetCents !== null &&
        pacing.windowBudgetCents * 10_000 < model.costMicros)
    )
      return false;
  }
  return true;
}

/** Configuration and authorization checks never trigger provider inference. */
export async function createGatewayImageContext(
  identity: Identity,
  budget: ImageGenerationBudget,
): Promise<GenerateImageToolContext | undefined> {
  if (
    !isGatewayImageGenerationEnabled() ||
    !isImageGenerationConfigured() ||
    !isImageStorageConfigured()
  )
    return undefined;
  let admittedModel: GatewayImageModel;
  try {
    const model = await resolveUserGatewayImageModel(identity.userId);
    if (
      !model ||
      !budget.maySpend(minImageTariffMicros(model)) ||
      !(await accessAllowed(
        identity.userId,
        { ...model, costMicros: minImageTariffMicros(model) },
        budget.enforceCreditBlock,
      ))
    )
      return undefined;
    admittedModel = model;
  } catch {
    return undefined;
  }

  return {
    ...(admittedModel.tariffs
      ? {
          qualities: [
            ...new Set(admittedModel.tariffs.map((row) => row.quality)),
          ],
        }
      : {}),
    generate: async (params) => {
      // Every tool call re-reads the user choice, image policy and access. A stale
      // callback cannot dispatch after the gate, model or price is disabled.
      if (
        !isGatewayImageGenerationEnabled() ||
        !isImageStorageConfigured() ||
        params.signal?.aborted
      )
        throw new Error("image_unavailable");
      const model = await resolveUserGatewayImageModel(identity.userId);
      const quote =
        model &&
        resolveGatewayImageQuote(model, params.aspectRatio, params.quality);
      if (
        !model ||
        model.id !== admittedModel.id ||
        model.quoteVersion !== admittedModel.quoteVersion ||
        model.costMicros !== admittedModel.costMicros ||
        model.quality !== admittedModel.quality ||
        model.defaultSize !== admittedModel.defaultSize ||
        !quote ||
        !budget.maySpend(quote.costMicros) ||
        !(await accessAllowed(
          identity.userId,
          { ...model, costMicros: quote.costMicros },
          budget.enforceCreditBlock,
        ))
      )
        throw new Error("image_unavailable");
      const claim = await claimImageDispatch(
        { ...identity, toolCallId: params.toolCallId },
        { ...model, costMicros: quote.costMicros },
        budget.enforceCreditBlock,
        {
          prompt: params.prompt,
          size: quote.size,
          quality: quote.quality,
          quoteVersion: quote.quoteVersion,
        },
      );
      if (!claim) throw new Error("image_unavailable");
      try {
        if (params.signal?.aborted) throw new Error("image_cancelled");
        const verified = await requestGatewayImage({
          prompt: params.prompt,
          model,
          size: quote.size,
          quality: quote.quality,
          operationId: claim.id,
          signal: params.signal,
        });
        // Persist the financial receipt before attempting durable storage.
        // Neither provider success nor a PUT acknowledgement proves delivery.
        let receiptSaved = false;
        for (let n = 0; n < 3; n++) {
          try {
            receiptSaved = await markImageReceiptVerified(
              claim,
              verified.receiptId,
            );
            break;
          } catch {
            if (n === 2) throw new Error("image_receipt_unconfirmed");
          }
        }
        if (!receiptSaved) throw new Error("image_receipt_unconfirmed");
        const scope = { userId: claim.userId, operationId: claim.id };
        const pointer = prepareImageArtifact(scope, verified.bytes);
        if (
          !pointer ||
          !(await attachImageArtifactCandidate(
            claim,
            verified.receiptId,
            pointer,
          ))
        )
          throw new Error("image_storage_unconfirmed");
        if (!(await stageImageArtifact(scope, verified.bytes, pointer)))
          throw new Error("image_storage_unconfirmed");
        let settled: Awaited<ReturnType<typeof settleImageDispatch>> = null;
        for (let n = 0; n < 3; n++) {
          try {
            if (
              !(await confirmImageArtifact(claim, verified.receiptId, pointer))
            )
              break;
            settled = await settleImageDispatch(
              claim,
              verified.receiptId,
              verified.costMicros,
              budget.enforceCreditBlock,
            );
            break;
          } catch {
            // A transport error can occur after the atomic transaction
            // commits. Exhaust the bounded DB retries, never the provider.
          }
        }
        if (!settled) {
          // Independently verify the exact already-paid image. No writes or
          // new provider effects are permitted on this read-only path.
          settled = await readSettledImageDispatch(
            claim,
            verified.receiptId,
            verified.costMicros,
            pointer,
          ).catch(() => null);
        }
        if (!settled) throw new Error("image_settlement_unconfirmed");
        // Even a lost DB acknowledgement re-observed as a duplicate is this
        // invocation's one successful operation; report once, never replay.
        budget.onSettled(verified.costMicros, settled.balanceCents);
        return buildGeneratedImageResult({
          verified,
          operationId: claim.id,
          modelId: model.id,
        });
      } catch {
        // No retries to a paid provider. We preserve an uncertain dispatch
        // even if its failure was before provider acceptance.
        await markImageDispatchUnknown(claim).catch(() => {});
        console.warn(
          "[image-generation] Dispatch did not produce a confirmed delivery",
        );
        throw new Error("image_unavailable");
      }
    },
  };
}
