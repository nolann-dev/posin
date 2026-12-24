import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DEFAULT_SOL_USDC_WHIRLPOOL } from "./constants.js";
import {
  fetchMarketMetrics,
  inspectSinglePositionMint,
  inspectWalletPositions,
} from "./inspector.js";
import { simulate4Plays } from "./simulator.js";
import { buildUnsignedAction } from "./tx-builder.js";

const server = new McpServer({
  name: "orca-whirlpool-copilot",
  version: "1.0.0",
});

server.tool(
  "fetch_orca_market_metrics",
  "Fetch live Orca SOL/USDC Whirlpool metrics (spot price, 24h/7d fee APR, 7d volatility, suggested range width), live Jupiter SOL->USDC swap quote, and Solana passive yield benchmarks (JitoSOL, Kamino SOL).",
  {
    whirlpoolAddress: z
      .string()
      .optional()
      .describe(
        "Orca Whirlpool address (defaults to flagship SOL/USDC 0.04% pool Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE)"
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
  "Read-only on-chain inspection of Orca Whirlpool positions for a public Solana wallet address or a single position mint address. Never uses private keys.",
  {
    walletAddress: z
      .string()
      .optional()
      .describe("Public Solana wallet address owning Whirlpool positions"),
    positionMint: z
      .string()
      .optional()
      .describe("Specific Whirlpool position NFT/Token-2022 mint address"),
  },
  async ({ walletAddress, positionMint }) => {
    if (positionMint) {
      const pos = await inspectSinglePositionMint(positionMint);
      return {
        content: [{ type: "text", text: JSON.stringify(pos, null, 2) }],
      };
    }
    if (!walletAddress) {
      throw new Error("Provide either walletAddress or positionMint.");
    }
    const positions = await inspectWalletPositions(walletAddress);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              walletAddress,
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
    lowerPrice: z
      .number()
      .positive()
      .optional()
      .describe("Position lower bound price in USDC per SOL (if synthetic/manual)"),
    upperPrice: z
      .number()
      .positive()
      .optional()
      .describe("Position upper bound price in USDC per SOL (if synthetic/manual)"),
    principalSol: z
      .number()
      .nonnegative()
      .optional()
      .describe("Current SOL principal in the position"),
    principalUsdc: z
      .number()
      .nonnegative()
      .optional()
      .describe("Current USDC principal in the position (0 when below range)"),
    unclaimedFeeSol: z
      .number()
      .nonnegative()
      .optional()
      .describe("Unclaimed SOL swap fees"),
    unclaimedFeeUsdc: z
      .number()
      .nonnegative()
      .optional()
      .describe("Unclaimed USDC swap fees"),
    whirlpoolAddress: z
      .string()
      .optional()
      .describe("Orca Whirlpool pool address"),
    horizonDays: z
      .number()
      .int()
      .min(1)
      .max(90)
      .optional()
      .describe("Simulation horizon in days (default 7)"),
  },
  async (args) => {
    const days = args.horizonDays ?? 7;
    if (args.positionMint) {
      const pos = await inspectSinglePositionMint(args.positionMint);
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
  "Build allowlist-verified, RPC-simulated, unsigned Base64 Solana VersionedTransaction(s) and step-by-step Orca UI parameters for claim_fees, withdraw, asymmetric_rerange, or rebalance_50_50. Never touches private keys; enforces <= 1.00% max slippage.",
  {
    action: z.enum([
      "claim_fees",
      "withdraw",
      "asymmetric_rerange",
      "rebalance_50_50",
    ]),
    walletAddress: z.string().describe("User's public Solana wallet address"),
    positionMint: z
      .string()
      .optional()
      .describe("Existing Whirlpool position mint (required for claim_fees & withdraw)"),
    whirlpoolAddress: z
      .string()
      .optional()
      .describe("Target Whirlpool pool address"),
    lowerPrice: z
      .number()
      .positive()
      .optional()
      .describe("New range lower bound in USDC/SOL (for asymmetric_rerange or rebalance_50_50)"),
    upperPrice: z
      .number()
      .positive()
      .optional()
      .describe("New range upper bound in USDC/SOL"),
    solAmount: z
      .number()
      .positive()
      .optional()
      .describe("SOL amount to deposit or rebalance"),
    usdcAmount: z
      .number()
      .nonnegative()
      .optional()
      .describe("Optional explicit USDC amount for symmetric rebalance"),
    closeOldPosition: z
      .boolean()
      .optional()
      .describe("Whether to close the old position NFT to reclaim ~0.002 SOL rent (default true)"),
    slippageBps: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Max slippage in basis points (default 50 = 0.50%, hard max 100 = 1.00%)"),
  },
  async (args) => {
    const built = await buildUnsignedAction(args);
    return {
      content: [{ type: "text", text: JSON.stringify(built, null, 2) }],
    };
  }
);

async function run(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

run().catch((err) => {
  console.error("Orca Whirlpool Co-Pilot MCP failed:", err);
  process.exit(1);
});
