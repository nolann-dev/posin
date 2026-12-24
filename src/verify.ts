import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fetchMarketMetrics } from "./inspector.js";
import { simulate4Plays } from "./simulator.js";
import { buildUnsignedAction } from "./tx-builder.js";

async function main(): Promise<void> {
  console.log("1) Testing live Orca SOL/USDC Whirlpool + Jupiter + Yield metrics...");
  const metrics = await fetchMarketMetrics();
  assert.ok(metrics.spotPrice > 0, "Expected positive SOL spot price");
  assert.ok(metrics.tvlUsd > 100_000, "Expected Whirlpool TVL > $100k");
  assert.ok(
    metrics.jupiterQuotePerSol.outUsdc > 0,
    "Expected live Jupiter SOL->USDC quote"
  );
  console.log(
    `   OK: ${metrics.pair} spot=$${metrics.spotPrice}, 24hFeeAPR=${metrics.poolBaseFeeAprPct}%, 7dVol=${metrics.volatility7dDailyPct}%/day, KaminoSOL=${metrics.yieldBenchmarks.kaminoSolSupplyApyPct}%, JitoSOL=${metrics.yieldBenchmarks.jitoSolStakingApyPct}%`
  );

  console.log("\n2) Testing 4-Play Simulator for a below-range SOL/USDC position...");
  const lower = Number((metrics.spotPrice * 1.07).toFixed(2));
  const upper = Number((metrics.spotPrice * 1.24).toFixed(2));
  const sim = simulate4Plays(
    {
      lowerPrice: lower,
      upperPrice: upper,
      principalSol: 10,
      principalUsdc: 0,
      unclaimedFeeSol: 0.04,
      unclaimedFeeUsdc: 3.5,
    },
    metrics,
    7
  );
  assert.equal(sim.positionSummary.status, "priceBelowRange");
  assert.equal(sim.plays.length, 4);
  console.log(
    `   OK: Status=${sim.positionSummary.status} (${sim.positionSummary.distanceToRangePct}% from range) -> Recommended: ${sim.recommendationTitle}`
  );
  for (const p of sim.plays) {
    console.log(
      `      - ${p.id}: inRangeAPR=${p.estimatedInRangeAprPct}%, soldAtDip=${p.solSoldAtDip} SOL, EV=$${p.expectedValueUsd}`
    );
  }

  console.log("\n3) Testing Guardrail Enforcement & Unsigned Transaction Builder...");
  let guardrailTriggered = false;
  try {
    await buildUnsignedAction({
      action: "asymmetric_rerange",
      walletAddress: "GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMJ",
      lowerPrice: Number((metrics.spotPrice * 1.01).toFixed(2)),
      upperPrice: Number((metrics.spotPrice * 1.15).toFixed(2)),
      solAmount: 1.0,
      slippageBps: 150, // > 100 bps hard cap -> must throw!
    });
  } catch (e: any) {
    if (String(e?.message).includes("Guardrail blocked")) {
      guardrailTriggered = true;
    }
  }
  assert.ok(guardrailTriggered, "Expected >100 bps slippage to be blocked by guardrail");

  const asymPlay = sim.plays.find((p) => p.id === "asymmetric_100_sol")!;
  const builtTx = await buildUnsignedAction({
    action: "asymmetric_rerange",
    walletAddress: "GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMJ",
    lowerPrice: asymPlay.newRange!.lowerPrice,
    upperPrice: asymPlay.newRange!.upperPrice,
    solAmount: 0.5,
    slippageBps: 50,
  });
  assert.equal(builtTx.guardrailsVerified, true);
  assert.equal(builtTx.transactions.length, 1);
  assert.ok(builtTx.transactions[0].unsignedTxBase64.length > 200);
  console.log(
    `   OK: Built unsigned asymmetric 100% SOL Whirlpool tx (${builtTx.transactions[0].instructionCount} instructions, base64 len=${builtTx.transactions[0].unsignedTxBase64.length}, programs=${builtTx.transactions[0].programsInvoked.join(",")})`
  );

  console.log("\n4) Testing MCP Stdio Server tool discovery & execution...");
  const transport = new StdioClientTransport({
    command: "node",
    args: ["/home/antigravity/orca-copilot/dist/mcp-server.js"],
  });
  const client = new Client(
    { name: "orca-copilot-verifier", version: "1.0.0" },
    { capabilities: {} }
  );
  await client.connect(transport);
  const toolsList = await client.listTools();
  const toolNames = toolsList.tools.map((t) => t.name);
  assert.deepEqual(toolNames.sort(), [
    "build_orca_unsigned_tx",
    "fetch_orca_market_metrics",
    "inspect_whirlpool_positions",
    "simulate_orca_4_plays",
  ]);
  const mcpSimRes = await client.callTool({
    name: "simulate_orca_4_plays",
    arguments: {
      lowerPrice: lower,
      upperPrice: upper,
      principalSol: 5,
      unclaimedFeeUsdc: 2.0,
      horizonDays: 7,
    },
  });
  assert.ok(Array.isArray(mcpSimRes.content) && mcpSimRes.content.length > 0);
  await client.close();
  console.log(`   OK: MCP server exposed [${toolNames.join(", ")}] and executed simulate_orca_4_plays cleanly.`);

  console.log("\nALL VERIFICATION CHECKS PASSED!");
}

main().catch((err) => {
  console.error("Verification failed:", err);
  process.exit(1);
});
