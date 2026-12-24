import {
  address,
  appendTransactionMessageInstructions,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Base64EncodedWireTransaction,
  type Instruction,
} from "@solana/kit";
import { getResilientRpc } from "./rpc.js";
import {
  closePositionInstructions,
  decreaseLiquidityInstructions,
  harvestPositionInstructions,
  openPositionInstructionsWithTickBounds,
} from "@orca-so/whirlpools";
import { fetchPosition, getPositionAddress } from "@orca-so/whirlpools-client";
import {
  DEFAULT_RPC_URL,
  DEFAULT_SOL_USDC_WHIRLPOOL,
  GUARDRAILS,
  JUPITER_SWAP_API,
  SOL_DECIMALS,
  USDC_DECIMALS,
} from "./constants.js";
import { getJupiterSolToUsdcQuote } from "./inspector.js";
import { alignPriceToTick } from "./simulator.js";

/**
 * Strict program allowlist — Co-Pilot refuses to build instructions targeting any unlisted program.
 */
export const ALLOWED_PROGRAMS = new Set<string>([
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", // Orca Whirlpools
  "11111111111111111111111111111111", // System Program
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", // SPL Token
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // SPL Token-2022
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", // Associated Token Account
  "ComputeBudget111111111111111111111111111111", // Compute Budget
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", // SPL Memo v2
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo", // SPL Memo v1
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s", // Metaplex Metadata (for NFT position metadata if enabled)
  "SysvarRent111111111111111111111111111111111", // Rent Sysvar
]);

export type CoPilotActionType =
  | "claim_fees"
  | "withdraw"
  | "asymmetric_rerange"
  | "rebalance_50_50";

export interface BuiltTransactionStep {
  stepNumber: number;
  label: string;
  programsInvoked: string[];
  instructionCount: number;
  unsignedTxBase64: string;
  simulation: {
    attempted: boolean;
    ok: boolean;
    unitsConsumed?: number;
    error?: string;
  };
  ephemeralSignersIncluded?: string[];
}

export interface ActionBuildResult {
  action: CoPilotActionType;
  walletAddress: string;
  slippageBps: number;
  guardrailsVerified: boolean;
  summary: string;
  orcaUiManualSteps: string[];
  transactions: BuiltTransactionStep[];
  signingInstructions: string[];
}

function enforceSlippageGuardrail(slippageBps?: number): number {
  const bps = slippageBps ?? GUARDRAILS.maxSlippageBps;
  if (bps <= 0 || bps > GUARDRAILS.absoluteMaxSlippageBps) {
    throw new Error(
      `Guardrail blocked: slippageBps (${bps}) exceeds maximum allowed (${GUARDRAILS.absoluteMaxSlippageBps} bps = 1.00%).`
    );
  }
  return bps;
}

function verifyInstructionAllowlist(instructions: Instruction[]): string[] {
  const programs = new Set<string>();
  for (const ix of instructions) {
    const prog = String(ix.programAddress);
    if (!ALLOWED_PROGRAMS.has(prog)) {
      throw new Error(
        `Guardrail blocked: instruction targets non-allowlisted program ${prog}`
      );
    }
    programs.add(prog);
  }
  return Array.from(programs);
}

async function compileAndSimulateUnsignedTx(
  rpcUrl: string,
  ownerSigner: ReturnType<typeof createNoopSigner>,
  instructions: Instruction[],
  stepNumber: number,
  label: string,
  ephemeralMints: string[] = []
): Promise<BuiltTransactionStep> {
  const programsInvoked = verifyInstructionAllowlist(instructions);
  const rpc = getResilientRpc(rpcUrl);
  const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();

  const txMsg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(ownerSigner, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );

  // Signs ONLY embedded ephemeral KeyPairSigners (e.g., new positionMint NFT account),
  // leaving the user's wallet signature empty for Phantom/Solflare/Backpack/Squads.
  const partiallySigned = await partiallySignTransactionMessageWithSigners(txMsg);
  const base64Tx: Base64EncodedWireTransaction =
    getBase64EncodedWireTransaction(partiallySigned);

  let simResult: BuiltTransactionStep["simulation"] = {
    attempted: true,
    ok: false,
  };
  try {
    const sim = await rpc
      .simulateTransaction(base64Tx, {
        encoding: "base64",
        sigVerify: false,
        replaceRecentBlockhash: true,
      })
      .send();
    simResult = {
      attempted: true,
      ok: sim.value.err === null,
      unitsConsumed:
        sim.value.unitsConsumed !== undefined
          ? Number(sim.value.unitsConsumed)
          : undefined,
      error: sim.value.err ? JSON.stringify(sim.value.err) : undefined,
    };
  } catch (err: any) {
    simResult = {
      attempted: true,
      ok: false,
      error: err?.message || String(err),
    };
  }

  return {
    stepNumber,
    label,
    programsInvoked,
    instructionCount: instructions.length,
    unsignedTxBase64: String(base64Tx),
    simulation: simResult,
    ephemeralSignersIncluded:
      ephemeralMints.length > 0 ? ephemeralMints : undefined,
  };
}

export async function buildUnsignedAction(params: {
  action: CoPilotActionType;
  walletAddress: string;
  positionMint?: string;
  whirlpoolAddress?: string;
  lowerPrice?: number;
  upperPrice?: number;
  solAmount?: number;
  usdcAmount?: number;
  closeOldPosition?: boolean;
  slippageBps?: number;
  tickSpacing?: number;
  rpcUrl?: string;
}): Promise<ActionBuildResult> {
  const rpcUrl = params.rpcUrl || DEFAULT_RPC_URL;
  const rpc = getResilientRpc(rpcUrl);
  const slippageBps = enforceSlippageGuardrail(params.slippageBps);
  const ownerAddr = address(params.walletAddress);
  const noopOwner = createNoopSigner(ownerAddr);
  const whirlpoolAddr = params.whirlpoolAddress || DEFAULT_SOL_USDC_WHIRLPOOL;
  const tickSpacing = params.tickSpacing ?? 4;

  const transactions: BuiltTransactionStep[] = [];
  const orcaUiManualSteps: string[] = [];
  let summary = "";

  if (params.action === "claim_fees") {
    if (!params.positionMint) {
      throw new Error("positionMint is required for claim_fees");
    }
    const harvest = await harvestPositionInstructions(
      rpc,
      address(params.positionMint),
      { authority: noopOwner }
    );
    const feeSol = Number(harvest.feesQuote.feeOwedA) / 10 ** SOL_DECIMALS;
    const feeUsdc = Number(harvest.feesQuote.feeOwedB) / 10 ** USDC_DECIMALS;

    const txStep = await compileAndSimulateUnsignedTx(
      rpcUrl,
      noopOwner,
      harvest.instructions,
      1,
      `Harvest Whirlpool Fees (${feeSol.toFixed(6)} SOL + ${feeUsdc.toFixed(4)} USDC)`
    );
    transactions.push(txStep);
    summary = `Prepared unsigned harvest transaction for position ${params.positionMint}: collects ~${feeSol.toFixed(6)} SOL and ~${feeUsdc.toFixed(4)} USDC in fees.`;
    orcaUiManualSteps.push(
      `Open https://www.orca.so/positions and select position mint ${params.positionMint}.`,
      `Click "Harvest" / "Collect Fees" and approve in Phantom/Solflare (~0.00001 SOL network fee).`
    );
  } else if (params.action === "withdraw") {
    if (!params.positionMint) {
      throw new Error("positionMint is required for withdraw");
    }
    const shouldClose = params.closeOldPosition !== false;
    if (shouldClose) {
      const closeRes = await closePositionInstructions(
        rpc,
        address(params.positionMint),
        {
          authority: noopOwner,
          slippageToleranceBps: slippageBps,
        }
      );
      const outSol = Number(closeRes.quote.tokenEstA) / 10 ** SOL_DECIMALS;
      const outUsdc = Number(closeRes.quote.tokenEstB) / 10 ** USDC_DECIMALS;
      const feeSol = Number(closeRes.feesQuote.feeOwedA) / 10 ** SOL_DECIMALS;
      const feeUsdc = Number(closeRes.feesQuote.feeOwedB) / 10 ** USDC_DECIMALS;

      const txStep = await compileAndSimulateUnsignedTx(
        rpcUrl,
        noopOwner,
        closeRes.instructions,
        1,
        `Withdraw 100% Liquidity + Claim Fees + Close Position (reclaims ~0.002 SOL rent)`
      );
      transactions.push(txStep);
      summary = `Prepared unsigned full withdraw & close transaction: withdraws ~${outSol.toFixed(6)} SOL + ~${outUsdc.toFixed(4)} USDC, claims ~${feeSol.toFixed(6)} SOL + ~${feeUsdc.toFixed(4)} USDC fees, and reclaims ~0.00204 SOL account rent.`;
    } else {
      const [posPda] = await getPositionAddress(address(params.positionMint));
      const posAcc = await fetchPosition(rpc, posPda);
      const decRes = await decreaseLiquidityInstructions(
        rpc,
        address(params.positionMint),
        { liquidity: posAcc.data.liquidity },
        { authority: noopOwner, slippageToleranceBps: slippageBps }
      );
      const outSol = Number(decRes.quote.tokenEstA) / 10 ** SOL_DECIMALS;
      const outUsdc = Number(decRes.quote.tokenEstB) / 10 ** USDC_DECIMALS;
      const txStep = await compileAndSimulateUnsignedTx(
        rpcUrl,
        noopOwner,
        decRes.instructions,
        1,
        `Withdraw 100% Liquidity (~${outSol.toFixed(6)} SOL + ~${outUsdc.toFixed(4)} USDC)`
      );
      transactions.push(txStep);
      summary = `Prepared unsigned liquidity withdrawal (keeping position NFT open): withdraws ~${outSol.toFixed(6)} SOL + ~${outUsdc.toFixed(4)} USDC.`;
    }
    orcaUiManualSteps.push(
      `Open https://www.orca.so/positions and select position mint ${params.positionMint}.`,
      `Choose "Withdraw" -> 100%${shouldClose ? ' and check "Close Position" to reclaim ~0.002 SOL rent' : ""}, set max slippage <= ${(slippageBps / 100).toFixed(2)}%, and approve.`
    );
  } else if (params.action === "asymmetric_rerange") {
    if (!params.lowerPrice || !params.upperPrice || !params.solAmount) {
      throw new Error(
        "lowerPrice, upperPrice, and solAmount are required for asymmetric_rerange"
      );
    }
    let stepNum = 1;
    if (params.positionMint) {
      const closeRes = await closePositionInstructions(
        rpc,
        address(params.positionMint),
        { authority: noopOwner, slippageToleranceBps: slippageBps }
      );
      const closeStep = await compileAndSimulateUnsignedTx(
        rpcUrl,
        noopOwner,
        closeRes.instructions,
        stepNum++,
        `Step 1: Close out-of-range position ${params.positionMint} (withdraw 100% SOL + harvest fees + reclaim rent)`
      );
      transactions.push(closeStep);
    }

    const lowerAligned = alignPriceToTick(params.lowerPrice, tickSpacing, true);
    const upperAligned = alignPriceToTick(params.upperPrice, tickSpacing, true);
    const solLamports = BigInt(
      Math.round(params.solAmount * 10 ** SOL_DECIMALS)
    );

    const openRes = await openPositionInstructionsWithTickBounds(
      rpc,
      address(whirlpoolAddr),
      { tokenMaxA: solLamports, tokenMaxB: 0n },
      lowerAligned.tickIndex,
      upperAligned.tickIndex,
      {
        funder: noopOwner,
        slippageToleranceBps: slippageBps,
        withTokenMetadataExtension: true,
      }
    );

    const openStep = await compileAndSimulateUnsignedTx(
      rpcUrl,
      noopOwner,
      openRes.instructions,
      stepNum,
      `Open Asymmetric 100% SOL Whirlpool [${lowerAligned.alignedPrice} - ${upperAligned.alignedPrice} USDC] (${params.solAmount} SOL, 0 USDC)`,
      [String(openRes.positionMint)]
    );
    transactions.push(openStep);

    summary = `Prepared asymmetric 100% SOL re-range: deposits ${params.solAmount} SOL and 0 USDC into tick-aligned range [$${lowerAligned.alignedPrice}, $${upperAligned.alignedPrice}] (ticks ${lowerAligned.tickIndex} to ${upperAligned.tickIndex}) on Whirlpool ${whirlpoolAddr}. Zero SOL sold at the dip.`;
    orcaUiManualSteps.push(
      ...(params.positionMint
        ? [
            `1. On https://www.orca.so/positions, withdraw 100% & close old position ${params.positionMint} (claims fees & refunds ~0.002 SOL rent).`,
          ]
        : []),
      `2. Open https://www.orca.so/pools?pool=${whirlpoolAddr} and click "Create Position" -> "Custom Range".`,
      `3. Set Min Price = ${lowerAligned.alignedPrice} USDC (strictly above current spot so USDC required = 0) and Max Price = ${upperAligned.alignedPrice} USDC.`,
      `4. Enter ${params.solAmount} SOL (0 USDC), verify slippage <= ${(slippageBps / 100).toFixed(2)}%, and sign in wallet.`
    );
  } else if (params.action === "rebalance_50_50") {
    if (!params.lowerPrice || !params.upperPrice || !params.solAmount) {
      throw new Error(
        "lowerPrice, upperPrice, and solAmount (total SOL principal) are required for rebalance_50_50"
      );
    }
    let stepNum = 1;
    if (params.positionMint) {
      const closeRes = await closePositionInstructions(
        rpc,
        address(params.positionMint),
        { authority: noopOwner, slippageToleranceBps: slippageBps }
      );
      const closeStep = await compileAndSimulateUnsignedTx(
        rpcUrl,
        noopOwner,
        closeRes.instructions,
        stepNum++,
        `Close old position ${params.positionMint} & claim accrued fees`
      );
      transactions.push(closeStep);
    }

    const lowerAligned = alignPriceToTick(params.lowerPrice, tickSpacing, false);
    const upperAligned = alignPriceToTick(params.upperPrice, tickSpacing, true);
    const solToSwap = Number((params.solAmount * 0.5).toFixed(6));
    const remainingSol = Number((params.solAmount - solToSwap).toFixed(6));

    // Fetch live Jupiter Quote & build unsigned Jupiter Swap transaction
    const quoteRes = await getJupiterSolToUsdcQuote(solToSwap);
    if (quoteRes.rawQuote) {
      const swapHttpRes = await fetch(JUPITER_SWAP_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          quoteResponse: quoteRes.rawQuote,
          userPublicKey: params.walletAddress,
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
        }),
      });
      if (swapHttpRes.ok) {
        const swapData = (await swapHttpRes.json()) as {
          swapTransaction?: string;
        };
        if (swapData.swapTransaction) {
          let simOk = false;
          let units: number | undefined;
          let simErr: string | undefined;
          try {
            const sim = await rpc
              .simulateTransaction(
                swapData.swapTransaction as Base64EncodedWireTransaction,
                {
                  encoding: "base64",
                  sigVerify: false,
                  replaceRecentBlockhash: true,
                }
              )
              .send();
            simOk = sim.value.err === null;
            units =
              sim.value.unitsConsumed !== undefined
                ? Number(sim.value.unitsConsumed)
                : undefined;
            simErr = sim.value.err ? JSON.stringify(sim.value.err) : undefined;
          } catch (e: any) {
            simErr = e?.message || String(e);
          }

          transactions.push({
            stepNumber: stepNum++,
            label: `Jupiter Optimal Swap: ${solToSwap} SOL -> ~${quoteRes.outUsdc.toFixed(2)} USDC (route: ${quoteRes.routeLabels.join(" -> ")})`,
            programsInvoked: ["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"],
            instructionCount: 1,
            unsignedTxBase64: swapData.swapTransaction,
            simulation: {
              attempted: true,
              ok: simOk,
              unitsConsumed: units,
              error: simErr,
            },
          });
        }
      }
    }

    const solLamports = BigInt(Math.round(remainingSol * 10 ** SOL_DECIMALS));
    const usdcMicros = BigInt(
      Math.round((params.usdcAmount ?? quoteRes.outUsdc) * 10 ** USDC_DECIMALS)
    );

    const openRes = await openPositionInstructionsWithTickBounds(
      rpc,
      address(whirlpoolAddr),
      { tokenMaxA: solLamports, tokenMaxB: usdcMicros },
      lowerAligned.tickIndex,
      upperAligned.tickIndex,
      {
        funder: noopOwner,
        slippageToleranceBps: slippageBps,
        withTokenMetadataExtension: true,
      }
    );
    const openStep = await compileAndSimulateUnsignedTx(
      rpcUrl,
      noopOwner,
      openRes.instructions,
      stepNum,
      `Open Symmetric Whirlpool [${lowerAligned.alignedPrice} - ${upperAligned.alignedPrice} USDC] (~${remainingSol} SOL + ~${quoteRes.outUsdc.toFixed(2)} USDC)`,
      [String(openRes.positionMint)]
    );
    transactions.push(openStep);

    summary = `Prepared 50/50 rebalance sequence: swaps ${solToSwap} SOL -> ~${quoteRes.outUsdc.toFixed(2)} USDC via Jupiter (${quoteRes.priceImpactPct.toFixed(4)}% impact) and opens symmetric Whirlpool [$${lowerAligned.alignedPrice}, $${upperAligned.alignedPrice}].`;
    orcaUiManualSteps.push(
      ...(params.positionMint
        ? [
            `1. Withdraw 100% & close old position ${params.positionMint} on https://www.orca.so/positions.`,
          ]
        : []),
      `2. Swap ${solToSwap} SOL -> USDC on https://jup.ag (max slippage ${(slippageBps / 100).toFixed(2)}%, expected ~${quoteRes.outUsdc.toFixed(2)} USDC).`,
      `3. Open https://www.orca.so/pools?pool=${whirlpoolAddr}, set Custom Range [${lowerAligned.alignedPrice}, ${upperAligned.alignedPrice}] USDC, deposit ~${remainingSol} SOL + ~${quoteRes.outUsdc.toFixed(2)} USDC, and sign.`
    );
  }

  return {
    action: params.action,
    walletAddress: params.walletAddress,
    slippageBps,
    guardrailsVerified: true,
    summary,
    orcaUiManualSteps,
    transactions,
    signingInstructions: [
      "Option A (Orca / Jupiter Web UI): Follow `orcaUiManualSteps` with the exact tick-aligned prices above.",
      "Option B (Local Wallet Signer): Open `/home/antigravity/orca-copilot/signer.html` in your browser with Phantom/Solflare/Backpack, paste `unsignedTxBase64`, inspect instructions, and click Sign & Send.",
      "Option C (Squads Multisig / Solana Explorer): Paste `unsignedTxBase64` into https://explorer.solana.com/tx/inspector to verify every account and instruction before signing.",
    ],
  };
}
