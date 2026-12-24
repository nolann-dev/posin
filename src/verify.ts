import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { getPublicConfig } from "./config.js";
import { fetchMarketMetrics } from "./inspector.js";
import { createPosinHttpServer } from "./server.js";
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
    `   OK: ${metrics.pair} spot=$${metrics.spotPrice}, 24hFeeAPR=${metrics.poolBaseFeeAprPct}%, 7dVol=${metrics.volatility7dDailyPct}%/day`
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
    `   OK: Status=${sim.positionSummary.status} (${sim.positionSummary.distanceToRangePct}%) -> Recommended: ${sim.recommendationTitle}`
  );

  console.log("\n3) Testing Guardrail Enforcement & Unsigned Transaction Builder...");
  let guardrailTriggered = false;
  try {
    await buildUnsignedAction({
      action: "asymmetric_rerange",
      walletAddress: "GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMJ",
      lowerPrice: Number((metrics.spotPrice * 1.01).toFixed(2)),
      upperPrice: Number((metrics.spotPrice * 1.15).toFixed(2)),
      solAmount: 1.0,
      slippageBps: 150,
    });
  } catch (e: any) {
    if (String(e?.message).includes("Guardrail blocked")) {
      guardrailTriggered = true;
    }
  }
  assert.ok(guardrailTriggered, "Expected >100 bps slippage to be blocked");

  console.log("\n4) Testing Stdio MCP Server tool discovery...");
  const stdioTransport = new StdioClientTransport({
    command: "node",
    args: ["/home/antigravity/orca-copilot/dist/mcp-server.js"],
  });
  const stdioClient = new Client(
    { name: "posin-stdio-verifier", version: "1.1.0" },
    { capabilities: {} }
  );
  await stdioClient.connect(stdioTransport);
  const stdioTools = (await stdioClient.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(stdioTools, [
    "build_orca_unsigned_tx",
    "fetch_orca_market_metrics",
    "inspect_whirlpool_positions",
    "list_approval_queue",
    "queue_orca_action",
    "simulate_orca_4_plays",
  ]);
  await stdioClient.close();
  console.log(`   OK: Stdio MCP exposes all 6 tools: [${stdioTools.join(", ")}]`);

  console.log("\n5) Testing Self-Hosted HTTP Server, Bearer Auth, Streamable HTTP /mcp, & Approval Queue (DRY_RUN)...");
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "posin-verify-"));
  const testToken = "test-posin-token-" + crypto.randomBytes(8).toString("hex");
  // Generate valid Ed25519 64-byte Solana test keypair (seed + pubkey)
  const { publicKey: pubObj, privateKey: privObj } = crypto.generateKeyPairSync("ed25519");
  const privDer = privObj.export({ format: "der", type: "pkcs8" });
  const pubDer = pubObj.export({ format: "der", type: "spki" });
  const seed32 = privDer.subarray(privDer.length - 32);
  const pub32 = pubDer.subarray(pubDer.length - 32);
  const keypair64 = Array.from(Buffer.concat([seed32, pub32]));

  process.env.DATA_DIR = tmpDataDir;
  process.env.MCP_AUTH_TOKEN = testToken;
  process.env.DRY_RUN = "true";
  process.env.SOLANA_PRIVATE_KEY = JSON.stringify(keypair64);

  // Confirm secret redaction
  const pubCfgStr = JSON.stringify(getPublicConfig());
  assert.ok(!pubCfgStr.includes(testToken), "MCP_AUTH_TOKEN must never leak in public config");
  assert.ok(!pubCfgStr.includes(JSON.stringify(keypair64)), "SOLANA_PRIVATE_KEY must never leak in public config");

  const httpServer = createPosinHttpServer();
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 5a. Health check & Web UI
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const uiRes = await fetch(`${baseUrl}/`);
    assert.equal(uiRes.status, 200);

    // 5b. Unauthenticated /mcp must return 401
    const unauthMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauthMcp.status, 401, "Expected /mcp without Bearer token to return 401");

    // 5c. Authenticated Streamable HTTP MCP client queues an action
    const httpTransport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: { Authorization: `Bearer ${testToken}` },
      },
    });
    const httpClient = new Client(
      { name: "posin-http-verifier", version: "1.1.0" },
      { capabilities: {} }
    );
    await httpClient.connect(httpTransport);
    const httpTools = (await httpClient.listTools()).tools.map((t) => t.name).sort();
    assert.equal(httpTools.length, 6);

    const queueCall = await httpClient.callTool({
      name: "queue_orca_action",
      arguments: {
        action: "withdraw",
        walletAddress: "4jhFpYCeEXWWn1MxirL8jTfjVNpZeHy1B8HkCNdYobJ4",
        positionMint: "GzrdXa9vvqZanaM4mAUZcRg4Jbwsv3DKq5pbtUsZkoc",
        rationale: "Verification test: withdraw out-of-range below-spot SOL/USDC position",
      },
    });
    const textContent = (queueCall.content as any[])[0]?.text;
    const queuedJson = JSON.parse(textContent);
    assert.equal(queuedJson.queued, true);
    assert.equal(queuedJson.status, "pending_approval");
    assert.ok(queuedJson.queueId.startsWith("act_"));
    await httpClient.close();
    console.log(`   OK: Streamable HTTP /mcp authenticated & queued ${queuedJson.queueId}`);

    // 5d. Human approves via Web UI API -> DRY_RUN isolated signer simulates & logs
    const approveRes = await fetch(
      `${baseUrl}/api/queue/${encodeURIComponent(queuedJson.queueId)}/approve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${testToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }
    );
    assert.equal(approveRes.status, 200);
    const approvedData = (await approveRes.json()) as any;
    assert.equal(approvedData.item.status, "dry_run_executed");
    assert.equal(approvedData.item.executionResults[0].simulationOk, true);
    console.log(
      `   OK: Human approval executed DRY_RUN simulation cleanly (${approvedData.item.executionResults[0].unitsConsumed} CU, signer=${approvedData.item.executionResults[0].signerPublicKey.slice(0, 8)}...)`
    );

    // 5e. Audit trail check
    const queueListRes = await fetch(`${baseUrl}/api/queue`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    const queueListData = (await queueListRes.json()) as any;
    assert.ok(queueListData.audit.length >= 2, "Expected action_queued + action_dry_run_executed audit entries");
    console.log(`   OK: Audit trail recorded ${queueListData.audit.length} events.`);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }

  console.log("\nALL SELF-HOSTED POSIN VERIFICATION CHECKS PASSED!");
}

main().catch((err) => {
  console.error("Verification failed:", err);
  process.exit(1);
});
