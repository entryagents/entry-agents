import { tool } from "ai";
import { z } from "zod";

export const financeCalcInputSchema = z.object({
  action: z.enum(["compound", "cagr", "loan", "npv", "irr", "saas_metrics"]),
  principal: z.number().optional(),
  annualRatePct: z.number().optional(),
  years: z.number().optional(),
  periodsPerYear: z.number().int().positive().default(12),
  startValue: z.number().optional(),
  endValue: z.number().optional(),
  cashFlows: z.array(z.number()).max(120).optional(),
  mrr: z.number().optional(),
  monthlyChurnPct: z.number().optional(),
  grossMarginPct: z.number().optional(),
  cac: z.number().optional(),
  arpu: z.number().optional(),
});

export type FinanceCalcInput = z.infer<typeof financeCalcInputSchema>;

const round2 = (n: number) => Math.round(n * 100) / 100;

export const financeCalcTool = tool({
  description:
    "Sandbox-free deterministic financial & SaaS metrics calculator: compound interest, CAGR, loan amortization, NPV, IRR, and SaaS LTV/CAC/payback/ARR.",
  inputSchema: financeCalcInputSchema,
  execute: async (input) => {
    switch (input.action) {
      case "compound": {
        const p = input.principal ?? 0;
        const r = (input.annualRatePct ?? 0) / 100;
        const t = input.years ?? 1;
        const n = input.periodsPerYear;
        const fv = p * Math.pow(1 + r / n, n * t);
        return {
          futureValue: round2(fv),
          totalInterest: round2(fv - p),
          effectiveAnnualRatePct: round2((Math.pow(1 + r / n, n) - 1) * 100),
        };
      }
      case "cagr": {
        const s = input.startValue ?? 0;
        const e = input.endValue ?? 0;
        const y = input.years ?? 1;
        if (s <= 0 || e <= 0 || y <= 0) {
          return { error: "startValue, endValue, and years must be > 0" };
        }
        const cagr = (Math.pow(e / s, 1 / y) - 1) * 100;
        return {
          cagrPct: round2(cagr),
          totalGrowthPct: round2(((e - s) / s) * 100),
        };
      }
      case "loan": {
        const p = input.principal ?? 0;
        const r = (input.annualRatePct ?? 0) / 100 / 12;
        const months = Math.max(1, Math.round((input.years ?? 1) * 12));
        const payment =
          r === 0
            ? p / months
            : (p * (r * Math.pow(1 + r, months))) /
              (Math.pow(1 + r, months) - 1);
        const totalPaid = payment * months;
        return {
          monthlyPayment: round2(payment),
          totalPaid: round2(totalPaid),
          totalInterest: round2(totalPaid - p),
          months,
        };
      }
      case "npv": {
        const rate = (input.annualRatePct ?? 10) / 100;
        const flows = input.cashFlows ?? [];
        const npv = flows.reduce(
          (acc, cf, t) => acc + cf / Math.pow(1 + rate, t),
          0,
        );
        return { discountRatePct: input.annualRatePct ?? 10, npv: round2(npv) };
      }
      case "irr": {
        const flows = input.cashFlows ?? [];
        if (flows.length < 2) return { error: "Provide at least 2 cash flows" };
        let low = -0.99;
        let high = 10;
        const evalNpv = (r: number) =>
          flows.reduce((acc, cf, t) => acc + cf / Math.pow(1 + r, t), 0);
        for (let i = 0; i < 80; i++) {
          const mid = (low + high) / 2;
          if (evalNpv(mid) > 0) low = mid;
          else high = mid;
        }
        return { irrPct: round2(((low + high) / 2) * 100) };
      }
      case "saas_metrics": {
        const mrr = input.mrr ?? 0;
        const churn = Math.max(0.0001, (input.monthlyChurnPct ?? 3) / 100);
        const gm = (input.grossMarginPct ?? 80) / 100;
        const arpu = input.arpu ?? mrr;
        const cac = input.cac ?? 0;
        const ltv = (arpu * gm) / churn;
        const paybackMonths = arpu * gm > 0 ? cac / (arpu * gm) : null;
        return {
          arr: round2(mrr * 12),
          annualizedChurnPct: round2((1 - Math.pow(1 - churn, 12)) * 100),
          ltv: round2(ltv),
          ltvToCacRatio: cac > 0 ? round2(ltv / cac) : null,
          cacPaybackMonths:
            paybackMonths !== null ? round2(paybackMonths) : null,
        };
      }
    }
  },
  toModelOutput: ({ output }) => ({
    type: "text" as const,
    value: JSON.stringify(output).slice(0, 2000),
  }),
});
