import { GUARDRAILS } from "./constants.js";
import { getConfig } from "./config.js";
import {
  ALLOWED_PROGRAMS,
  type ActionBuildResult,
  type CoPilotActionType,
} from "./tx-builder.js";

const JUPITER_V6_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

export interface PolicyCheckResult {
  allowed: boolean;
  reasons: string[];
  checkedAt: string;
}

/**
 * Deterministic, non-LLM Policy Guardrail Engine.
 * Every action must pass before being queued AND again before the isolated signer signs.
 */
export function evaluateActionPolicy(params: {
  action: CoPilotActionType;
  slippageBps: number;
  estimatedSwapUsd?: number;
  built: ActionBuildResult;
}): PolicyCheckResult {
  const cfg = getConfig();
  const reasons: string[] = [];

  // 1. Slippage ceiling check
  const effectiveMaxSlippage = Math.min(
    cfg.maxSlippageBps,
    GUARDRAILS.absoluteMaxSlippageBps
  );
  if (params.slippageBps <= 0 || params.slippageBps > effectiveMaxSlippage) {
    reasons.push(
      `Slippage ${params.slippageBps} bps exceeds policy limit ${effectiveMaxSlippage} bps.`
    );
  }

  // 2. Swap USD cap check (for 50/50 Jupiter swaps)
  if (
    params.action === "rebalance_50_50" &&
    params.estimatedSwapUsd !== undefined &&
    params.estimatedSwapUsd > cfg.maxSwapUsd
  ) {
    reasons.push(
      `Estimated swap size ($${params.estimatedSwapUsd.toFixed(2)}) exceeds MAX_SWAP_USD policy cap ($${cfg.maxSwapUsd}).`
    );
  }

  // 3. Transaction list must be non-empty
  if (!params.built.transactions || params.built.transactions.length === 0) {
    reasons.push("Built action contains zero transactions.");
  }

  // 4. Program allowlist verification across all transaction steps
  for (const step of params.built.transactions) {
    for (const prog of step.programsInvoked) {
      const ok =
        ALLOWED_PROGRAMS.has(prog) ||
        (params.action === "rebalance_50_50" && prog === JUPITER_V6_PROGRAM);
      if (!ok) {
        reasons.push(
          `Step ${step.stepNumber} invokes non-allowlisted program: ${prog}`
        );
      }
    }
    if (!step.unsignedTxBase64 || step.unsignedTxBase64.length < 40) {
      reasons.push(`Step ${step.stepNumber} has invalid unsigned transaction bytes.`);
    }
  }

  return {
    allowed: reasons.length === 0,
    reasons,
    checkedAt: new Date().toISOString(),
  };
}
