import { parseArgs } from "node:util";
import { DEFAULT_SOL_USDC_WHIRLPOOL } from "./constants.js";
import {
  fetchMarketMetrics,
  inspectSinglePositionMint,
  inspectWalletPositions,
} from "./inspector.js";
import { simulate4Plays } from "./simulator.js";
import { buildUnsignedAction, type CoPilotActionType } from "./tx-builder.js";

function printHelp(): void {
  console.log(`
Orca Whirlpool SOL/USDC Co-Pilot CLI (Read-Only + Unsigned Self-Custody Tx Builder)

Commands:
  metrics [--pool <whirlpoolAddress>] [--sol <swapSampleSol>]
    Fetch live Orca SOL/USDC Whirlpool APR, 7d volatility, Jupiter quote, and Kamino/Jito yields.

  inspect --wallet <solanaPubkey> | --position-mint <mintAddress>
    Inspect all Orca Whirlpool positions for a public Solana wallet (or a single position mint).

  simulate (--wallet <pubkey> | --position-mint <mint> | --lower <price> --upper <price> --sol <amount>)
           [--usdc <amount>] [--fee-sol <amount>] [--fee-usdc <amount>] [--days <7>] [--pool <whirlpool>]
    Run the 4-Play Strategy Simulator (Harvest & Hold, Asymmetric 100% SOL, Park in Yield, 50/50 Rebalance).

  build-tx --action <claim_fees|withdraw|asymmetric_rerange|rebalance_50_50> --wallet <pubkey>
           [--position-mint <mint>] [--pool <whirlpool>] [--lower <price>] [--upper <price>]
           [--sol <amount>] [--usdc <amount>] [--slippage-bps <50>]
    Build allowlist-verified, RPC-simulated, unsigned Base64 Solana transaction(s) + Orca UI checklist.
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  if (!command || command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return;
  }

  const { values } = parseArgs({
    args: args.slice(1),
    options: {
      wallet: { type: "string" },
      "position-mint": { type: "string" },
      pool: { type: "string" },
      lower: { type: "string" },
      upper: { type: "string" },
      sol: { type: "string" },
      usdc: { type: "string" },
      "fee-sol": { type: "string" },
      "fee-usdc": { type: "string" },
      days: { type: "string" },
      action: { type: "string" },
      "slippage-bps": { type: "string" },
      "keep-open": { type: "boolean" },
    },
    allowPositionals: true,
  });

  const pool = values.pool || DEFAULT_SOL_USDC_WHIRLPOOL;

  if (command === "metrics") {
    const sampleSol = values.sol ? Number(values.sol) : 5;
    const metrics = await fetchMarketMetrics(pool, sampleSol);
    console.log(JSON.stringify(metrics, null, 2));
    return;
  }

  if (command === "inspect") {
    if (values["position-mint"]) {
      const pos = await inspectSinglePositionMint(values["position-mint"]);
      console.log(JSON.stringify(pos, null, 2));
      return;
    }
    if (!values.wallet) {
      throw new Error("Provide --wallet <solanaPubkey> or --position-mint <mintAddress>");
    }
    const positions = await inspectWalletPositions(values.wallet);
    console.log(
      JSON.stringify(
        {
          wallet: values.wallet,
          positionsCount: positions.length,
          positions,
        },
        null,
        2
      )
    );
    return;
  }

  if (command === "simulate") {
    const days = values.days ? Number(values.days) : 7;
    if (values["position-mint"]) {
      const pos = await inspectSinglePositionMint(values["position-mint"]);
      const metrics = await fetchMarketMetrics(
        pos.whirlpoolAddress,
        Math.max(1, pos.principalSol * 0.5)
      );
      const result = simulate4Plays(pos, metrics, days);
      console.log(JSON.stringify({ metrics, simulation: result }, null, 2));
      return;
    }
    if (values.wallet) {
      const positions = await inspectWalletPositions(values.wallet);
      if (positions.length === 0) {
        console.log(
          JSON.stringify(
            {
              wallet: values.wallet,
              message: "No active Orca Whirlpool positions found for this wallet.",
            },
            null,
            2
          )
        );
        return;
      }
      const outputs = [];
      for (const pos of positions) {
        const metrics = await fetchMarketMetrics(
          pos.whirlpoolAddress,
          Math.max(1, pos.principalSol * 0.5)
        );
        outputs.push({
          position: pos,
          metrics,
          simulation: simulate4Plays(pos, metrics, days),
        });
      }
      console.log(JSON.stringify(outputs, null, 2));
      return;
    }

    if (!values.lower || !values.upper || !values.sol) {
      throw new Error(
        "For synthetic simulation, provide --lower <price> --upper <price> --sol <amount> (or --wallet / --position-mint)."
      );
    }
    const solAmt = Number(values.sol);
    const metrics = await fetchMarketMetrics(pool, Math.max(1, solAmt * 0.5));
    const result = simulate4Plays(
      {
        lowerPrice: Number(values.lower),
        upperPrice: Number(values.upper),
        principalSol: solAmt,
        principalUsdc: values.usdc ? Number(values.usdc) : 0,
        unclaimedFeeSol: values["fee-sol"] ? Number(values["fee-sol"]) : 0,
        unclaimedFeeUsdc: values["fee-usdc"] ? Number(values["fee-usdc"]) : 0,
      },
      metrics,
      days
    );
    console.log(JSON.stringify({ metrics, simulation: result }, null, 2));
    return;
  }

  if (command === "build-tx") {
    if (!values.action || !values.wallet) {
      throw new Error("Provide --action <...> and --wallet <solanaPubkey>");
    }
    const res = await buildUnsignedAction({
      action: values.action as CoPilotActionType,
      walletAddress: values.wallet,
      positionMint: values["position-mint"],
      whirlpoolAddress: pool,
      lowerPrice: values.lower ? Number(values.lower) : undefined,
      upperPrice: values.upper ? Number(values.upper) : undefined,
      solAmount: values.sol ? Number(values.sol) : undefined,
      usdcAmount: values.usdc ? Number(values.usdc) : undefined,
      closeOldPosition: !values["keep-open"],
      slippageBps: values["slippage-bps"] ? Number(values["slippage-bps"]) : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error(`Unknown command "${command}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error("Error:", err?.message || err);
  process.exit(1);
});
