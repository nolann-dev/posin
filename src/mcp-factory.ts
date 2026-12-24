import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getConfig, getPublicConfig } from "./config.js";
import { DEFAULT_SOL_USDC_WHIRLPOOL } from "./constants.js";
import {
  fetchMarketMetrics,
  inspectSinglePositionMint,
  inspectWalletPositions,
} from "./inspector.js";
import { evaluateActionPolicy } from "./policy.js";
import { enqueueAction, listQueue } from "./queue.js";
import { simulate4Plays } from "./simulator.js";
import { buildUnsignedAction } from "./tx-builder.js";

/**
 * Creates a posin MCP server instance used by both:
 *  - Stdio transport (`src/mcp-server.ts`) for Claude Desktop, Cursor, Antigravity IDE
 *  - Streamable HTTP transport (`src/server.ts` at `/mcp`) for remote / Docker AI clients
 *
 * Security: Private keys are NEVER accessible from any MCP tool. AI models can only
 * inspect, simulate, build unsigned payloads, or submit proposals to the human Approval Queue.
 */
export function createPosinMcpServer(): McpServer {
  const server = new McpServer({
    name: "posin-orca-copilot",
    version: "1.1.0",
  });

  server.tool(
    "fetch_orca_market_metrics",
    "Fetch live Orca SOL/USDC Whirlpool metrics (spot price, 24h/7d fee APR, 7d volatility, suggested range width), live Jupiter SOL->USDC swap quote, and Solana passive yield benchmarks (JitoSOL, Kamino SOL).",
    {
      whirlpoolAddress: z
        .string()
        .optional()
        .describe(
          "Orca Whirlpool address (defaults to flagship SOL/USDC 0.04% pool)"
        ),
      swapSampleSol: z
        .number()
        .positive()
        .optional()
        .describe("Sample SOL size for Jupiter price impact quote (default 5 SOL)"),
    },
    async ({ whirlpoolAddress, swapSampleSol }) => {
      const metrics = await fetchMarketMetrics(
        whirlpoolAddress || DEFAULT_SOL_USDC_WHIRLPOOL,
        swapSampleSol ?? 5
      );
      return {
        content: [{ type: "text", text: JSON.stringify(metrics, null, 2) }],
      };
    }
  );

  server.tool(
    "inspect_whirlpool_positions",
    "Read-only on-chain inspection of Orca Whirlpool positions for a public Solana wallet address (defaults to WALLET_PUBLIC_KEY in .env) or a single position mint address.",
    {
      walletAddress: z
        .string()
        .optional()
        .describe("Public Solana wallet address (optional if WALLET_PUBLIC_KEY is set in .env)"),
      positionMint: z
        .string()
        .optional()
        .describe("Specific Whirlpool position NFT/Token-2022 mint address"),
    },
    async ({ walletAddress, positionMint }) => {
      const cfg = getConfig();
      if (positionMint) {
        const pos = await inspectSinglePositionMint(positionMint, cfg.solanaRpcUrl);
        return {
          content: [{ type: "text", text: JSON.stringify(pos, null, 2) }],
        };
      }
      const targetWallet = walletAddress || cfg.walletPublicKey;
      if (!targetWallet) {
        throw new Error(
          "Provide walletAddress, positionMint, or set WALLET_PUBLIC_KEY in .env."
        );
      }
      const positions = await inspectWalletPositions(targetWallet, cfg.solanaRpcUrl);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                walletAddress: targetWallet,
                positionsCount: positions.length,
                positions,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "simulate_orca_4_plays",
    "Compare the 4 Concentrated Liquidity Co-Pilot plays for an out-of-range or active SOL/USDC Orca Whirlpool position: (1) Harvest & Hold, (2) Asymmetric 100% SOL Re-Range Above Spot (0 SOL sold at dip), (3) Withdraw & Park in JitoSOL/Kamino, (4) Symmetric 50/50 Rebalance via Jupiter.",
    {
      positionMint: z
        .string()
        .optional()
        .describe("Optional live on-chain Whirlpool position mint address"),
      lowerPrice: z.number().positive().optional(),
      upperPrice: z.number().positive().optional(),
      principalSol: z.number().nonnegative().optional(),
      principalUsdc: z.number().nonnegative().optional(),
      unclaimedFeeSol: z.number().nonnegative().optional(),
      unclaimedFeeUsdc: z.number().nonnegative().optional(),
      whirlpoolAddress: z.string().optional(),
      horizonDays: z.number().int().min(1).max(90).optional(),
    },
    async (args) => {
      const cfg = getConfig();
      const days = args.horizonDays ?? 7;
      if (args.positionMint) {
        const pos = await inspectSinglePositionMint(args.positionMint, cfg.solanaRpcUrl);
        const metrics = await fetchMarketMetrics(
          pos.whirlpoolAddress,
          Math.max(1, pos.principalSol * 0.5)
        );
        const sim = simulate4Plays(pos, metrics, days);
        return {
          content: [
            { type: "text", text: JSON.stringify({ metrics, simulation: sim }, null, 2) },
          ],
        };
      }
      if (
        args.lowerPrice === undefined ||
        args.upperPrice === undefined ||
        args.principalSol === undefined
      ) {
        throw new Error(
          "Provide either positionMint OR (lowerPrice, upperPrice, principalSol)."
        );
      }
      const metrics = await fetchMarketMetrics(
        args.whirlpoolAddress || DEFAULT_SOL_USDC_WHIRLPOOL,
        Math.max(1, args.principalSol * 0.5)
      );
      const sim = simulate4Plays(
        {
          lowerPrice: args.lowerPrice,
          upperPrice: args.upperPrice,
          principalSol: args.principalSol,
          principalUsdc: args.principalUsdc ?? 0,
          unclaimedFeeSol: args.unclaimedFeeSol ?? 0,
          unclaimedFeeUsdc: args.unclaimedFeeUsdc ?? 0,
        },
        metrics,
        days
      );
      return {
        content: [
          { type: "text", text: JSON.stringify({ metrics, simulation: sim }, null, 2) },
        ],
      };
    }
  );

  server.tool(
    "build_orca_unsigned_tx",
    "Build allowlist-verified, RPC-simulated, unsigned Base64 Solana VersionedTransaction(s) and step-by-step Orca UI parameters without queueing.",
    {
      action: z.enum([
        "claim_fees",
        "withdraw",
        "asymmetric_rerange",
        "rebalance_50_50",
      ]),
      walletAddress: z
        .string()
        .optional()
        .describe("Public Solana wallet address (defaults to WALLET_PUBLIC_KEY in .env)"),
      positionMint: z.string().optional(),
      whirlpoolAddress: z.string().optional(),
      lowerPrice: z.number().positive().optional(),
      upperPrice: z.number().positive().optional(),
      solAmount: z.number().positive().optional(),
      usdcAmount: z.number().nonnegative().optional(),
      closeOldPosition: z.boolean().optional(),
      slippageBps: z.number().int().min(1).max(100).optional(),
    },
    async (args) => {
      const cfg = getConfig();
      const walletAddress = args.walletAddress || cfg.walletPublicKey;
      if (!walletAddress) {
        throw new Error("Provide walletAddress or set WALLET_PUBLIC_KEY in .env.");
      }
      const built = await buildUnsignedAction({
        ...args,
        walletAddress,
        slippageBps: args.slippageBps ?? cfg.maxSlippageBps,
        rpcUrl: cfg.solanaRpcUrl,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(built, null, 2) }],
      };
    }
  );

  server.tool(
    "queue_orca_action",
    "Submit a policy-checked, RPC-simulated DeFi action to the self-hosted posin Approval Queue. The AI CANNOT sign transactions; the user reviews and clicks Approve in the self-hosted Web UI so the isolated .env signer executes it safely.",
    {
      action: z.enum([
        "claim_fees",
        "withdraw",
        "asymmetric_rerange",
        "rebalance_50_50",
      ]),
      rationale: z
        .string()
        .min(5)
        .describe("Clear human-readable explanation of why this action is proposed"),
      walletAddress: z
        .string()
        .optional()
        .describe("Public Solana wallet address (defaults to WALLET_PUBLIC_KEY in .env)"),
      positionMint: z.string().optional(),
      whirlpoolAddress: z.string().optional(),
      lowerPrice: z.number().positive().optional(),
      upperPrice: z.number().positive().optional(),
      solAmount: z.number().positive().optional(),
      usdcAmount: z.number().nonnegative().optional(),
      closeOldPosition: z.boolean().optional(),
      slippageBps: z.number().int().min(1).max(100).optional(),
    },
    async (args) => {
      const cfg = getConfig();
      const walletAddress = args.walletAddress || cfg.walletPublicKey;
      if (!walletAddress) {
        throw new Error("Provide walletAddress or set WALLET_PUBLIC_KEY in .env.");
      }
      const slippageBps = args.slippageBps ?? cfg.maxSlippageBps;
      const built = await buildUnsignedAction({
        action: args.action,
        walletAddress,
        positionMint: args.positionMint,
        whirlpoolAddress: args.whirlpoolAddress,
        lowerPrice: args.lowerPrice,
        upperPrice: args.upperPrice,
        solAmount: args.solAmount,
        usdcAmount: args.usdcAmount,
        closeOldPosition: args.closeOldPosition,
        slippageBps,
        rpcUrl: cfg.solanaRpcUrl,
      });

      // Estimate swap USD if rebalance_50_50
      let estimatedSwapUsd: number | undefined;
      if (args.action === "rebalance_50_50" && args.solAmount) {
        const m = await fetchMarketMetrics(
          args.whirlpoolAddress || DEFAULT_SOL_USDC_WHIRLPOOL,
          Math.max(1, args.solAmount * 0.5)
        );
        estimatedSwapUsd = Number((args.solAmount * 0.5 * m.spotPrice).toFixed(2));
      }

      const policyCheck = evaluateActionPolicy({
        action: args.action,
        slippageBps,
        estimatedSwapUsd,
        built,
      });

      if (!policyCheck.allowed) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  queued: false,
                  policyBlocked: true,
                  reasons: policyCheck.reasons,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const item = enqueueAction({
        requestedBy: "mcp-ai",
        rationale: args.rationale,
        action: args.action,
        walletAddress,
        positionMint: args.positionMint,
        slippageBps,
        estimatedSwapUsd,
        policyCheck,
        built,
      });

      const uiUrl = `http://${cfg.host === "0.0.0.0" ? "localhost" : cfg.host}:${cfg.port}`;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                queued: true,
                queueId: item.id,
                status: item.status,
                expiresAt: item.expiresAt,
                dryRunMode: cfg.dryRun,
                summary: item.built.summary,
                approvalUrl: uiUrl,
                nextStep: `Open ${uiUrl} to review simulation details and click Approve & Sign (or Reject).`,
                transactionsCount: item.built.transactions.length,
                simulations: item.built.transactions.map((t) => ({
                  step: t.stepNumber,
                  label: t.label,
                  simulation: t.simulation,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "list_approval_queue",
    "Inspect pending, executed, dry-run, or rejected items in the posin Approval Queue and redacted server policy settings.",
    {
      status: z
        .enum([
          "pending_approval",
          "executed",
          "dry_run_executed",
          "rejected",
          "expired",
          "failed",
        ])
        .optional()
        .describe("Optional filter by queue item status"),
    },
    async ({ status }) => {
      const items = listQueue(status).map((i) => ({
        id: i.id,
        status: i.status,
        action: i.action,
        walletAddress: i.walletAddress,
        positionMint: i.positionMint,
        rationale: i.rationale,
        createdAt: i.createdAt,
        expiresAt: i.expiresAt,
        decidedAt: i.decidedAt,
        summary: i.built.summary,
        executionResults: i.executionResults,
        rejectionReason: i.rejectionReason,
      }));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                config: getPublicConfig(),
                count: items.length,
                items,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  return server;
}
