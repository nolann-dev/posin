import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  getConfig,
  getPublicConfig,
  loadDotEnv,
  PROJECT_ROOT,
} from "./config.js";
import { DEFAULT_SOL_USDC_WHIRLPOOL } from "./constants.js";
import {
  fetchMarketMetrics,
  inspectSinglePositionMint,
  inspectWalletPositions,
} from "./inspector.js";
import { createPosinMcpServer } from "./mcp-factory.js";
import { evaluateActionPolicy } from "./policy.js";
import {
  enqueueAction,
  listQueue,
  readRecentAuditLogs,
  rejectQueueItem,
} from "./queue.js";
import { approveAndExecuteQueueItem, getConfiguredSignerInfo } from "./signer.js";
import { simulate4Plays } from "./simulator.js";
import { buildUnsignedAction, type CoPilotActionType } from "./tx-builder.js";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1_048_576) {
      throw new Error("Request body exceeds 1 MB limit.");
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function isAuthorized(req: IncomingMessage): boolean {
  const token = getConfig().mcpAuthToken;
  if (!token) return true;
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    const supplied = authHeader.slice(7).trim();
    if (constantTimeEquals(supplied, token)) return true;
  }
  const altHeader = req.headers["x-posin-token"];
  if (typeof altHeader === "string" && constantTimeEquals(altHeader.trim(), token)) {
    return true;
  }
  return false;
}

export function createPosinHttpServer(): http.Server {
  const publicDir = path.join(PROJECT_ROOT, "public");

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;
      const method = (req.method || "GET").toUpperCase();

      // CORS preflight for local AI clients / tools
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Posin-Token, Mcp-Session-Id"
      );
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      // 1. Health check (always unauthenticated for Docker/uptime probes)
      if (pathname === "/health" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          service: "posin-orca-copilot",
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // 2. Self-Hosted Web UI & Static Assets
      if ((pathname === "/" || pathname === "/index.html") && method === "GET") {
        const htmlPath = path.join(publicDir, "index.html");
        if (!fs.existsSync(htmlPath)) {
          sendJson(res, 404, { error: "Web UI not found at public/index.html" });
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(fs.readFileSync(htmlPath, "utf8"));
        return;
      }

      if (pathname === "/styles.css" && method === "GET") {
        const cssPath = path.join(publicDir, "styles.css");
        if (fs.existsSync(cssPath)) {
          res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
          res.end(fs.readFileSync(cssPath, "utf8"));
          return;
        }
      }

      if (pathname === "/app.js" && method === "GET") {
        const jsPath = path.join(publicDir, "app.js");
        if (fs.existsSync(jsPath)) {
          res.writeHead(200, {
            "Content-Type": "application/javascript; charset=utf-8",
          });
          res.end(fs.readFileSync(jsPath, "utf8"));
          return;
        }
      }

      if (pathname === "/favicon.ico" && method === "GET") {
        const svg =
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#09090b"/><path d="M9 17.5c2.2-4.6 5.2-7 8.5-7 3 0 5.5 2 5.5 5s-2.5 5-5.5 5c-2.6 0-4.4-1.5-5.3-3.5" fill="none" stroke="#fafafa" stroke-width="2.5" stroke-linecap="round"/><circle cx="22.5" cy="11.5" r="2" fill="#10b981"/></svg>';
        res.writeHead(200, {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(svg);
        return;
      }

      if (pathname === "/signer.html" && method === "GET") {
        const signerPath = path.join(PROJECT_ROOT, "signer.html");
        if (fs.existsSync(signerPath)) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(fs.readFileSync(signerPath, "utf8"));
          return;
        }
      }

      // 3. MCP Streamable HTTP endpoint (/mcp) — protected by Bearer MCP_AUTH_TOKEN
      if (pathname === "/mcp") {
        if (!isAuthorized(req)) {
          sendJson(res, 401, {
            error: "Unauthorized: set Authorization: Bearer <MCP_AUTH_TOKEN>",
          });
          return;
        }
        const mcpServer = createPosinMcpServer();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined, // stateless mode for reliable reconnects
        });
        res.on("close", () => {
          transport.close().catch(() => {});
          mcpServer.close().catch(() => {});
        });
        await mcpServer.connect(transport);
        const parsedBody = method === "POST" ? await readJsonBody(req) : undefined;
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      // 4. Protected Self-Hosted API (/api/*)
      if (pathname.startsWith("/api/")) {
        // Allow GET /api/config without auth ONLY to tell the Web UI whether a token prompt is needed
        if (pathname === "/api/config" && method === "GET") {
          const pub = getPublicConfig();
          let signerInfo = null;
          if (isAuthorized(req)) {
            try {
              signerInfo = await getConfiguredSignerInfo();
            } catch (e: any) {
              signerInfo = { error: e?.message || "Invalid signer key format" };
            }
          }
          sendJson(res, 200, {
            ...pub,
            authorized: isAuthorized(req),
            signer: signerInfo,
          });
          return;
        }

        if (!isAuthorized(req)) {
          sendJson(res, 401, {
            error: "Unauthorized: enter your MCP_AUTH_TOKEN in the dashboard header.",
          });
          return;
        }

        const cfg = getConfig();

        if (pathname === "/api/metrics" && method === "GET") {
          const pool = url.searchParams.get("pool") || DEFAULT_SOL_USDC_WHIRLPOOL;
          const metrics = await fetchMarketMetrics(pool);
          sendJson(res, 200, metrics);
          return;
        }

        if (pathname === "/api/positions" && method === "GET") {
          const mint = url.searchParams.get("positionMint");
          if (mint) {
            const pos = await inspectSinglePositionMint(mint, cfg.solanaRpcUrl);
            sendJson(res, 200, { positions: [pos] });
            return;
          }
          const wallet = url.searchParams.get("wallet") || cfg.walletPublicKey;
          if (!wallet) {
            sendJson(res, 400, {
              error: "Provide ?wallet=<pubkey> or set WALLET_PUBLIC_KEY in .env",
            });
            return;
          }
          const positions = await inspectWalletPositions(wallet, cfg.solanaRpcUrl);
          sendJson(res, 200, { wallet, positions });
          return;
        }

        if (pathname === "/api/simulate" && method === "POST") {
          const body = await readJsonBody(req);
          const days = Number(body.horizonDays || 7);
          const pool = body.whirlpoolAddress || DEFAULT_SOL_USDC_WHIRLPOOL;
          const metrics = await fetchMarketMetrics(
            pool,
            Math.max(1, Number(body.principalSol || 5) * 0.5)
          );
          const sim = simulate4Plays(
            {
              lowerPrice: Number(body.lowerPrice),
              upperPrice: Number(body.upperPrice),
              principalSol: Number(body.principalSol),
              principalUsdc: Number(body.principalUsdc || 0),
              unclaimedFeeSol: Number(body.unclaimedFeeSol || 0),
              unclaimedFeeUsdc: Number(body.unclaimedFeeUsdc || 0),
            },
            metrics,
            days
          );
          sendJson(res, 200, { metrics, simulation: sim });
          return;
        }

        if (pathname === "/api/queue" && method === "GET") {
          sendJson(res, 200, {
            items: listQueue(),
            audit: readRecentAuditLogs(25),
          });
          return;
        }

        if (pathname === "/api/queue" && method === "POST") {
          const body = await readJsonBody(req);
          const walletAddress = body.walletAddress || cfg.walletPublicKey;
          if (!walletAddress) {
            sendJson(res, 400, {
              error: "walletAddress required (or set WALLET_PUBLIC_KEY in .env)",
            });
            return;
          }
          const slippageBps = Number(body.slippageBps || cfg.maxSlippageBps);
          const action = body.action as CoPilotActionType;
          const built = await buildUnsignedAction({
            action,
            walletAddress,
            positionMint: body.positionMint,
            whirlpoolAddress: body.whirlpoolAddress,
            lowerPrice: body.lowerPrice ? Number(body.lowerPrice) : undefined,
            upperPrice: body.upperPrice ? Number(body.upperPrice) : undefined,
            solAmount: body.solAmount ? Number(body.solAmount) : undefined,
            usdcAmount: body.usdcAmount ? Number(body.usdcAmount) : undefined,
            closeOldPosition: body.closeOldPosition !== false,
            slippageBps,
            rpcUrl: cfg.solanaRpcUrl,
          });
          const policyCheck = evaluateActionPolicy({
            action,
            slippageBps,
            estimatedSwapUsd: body.estimatedSwapUsd
              ? Number(body.estimatedSwapUsd)
              : undefined,
            built,
          });
          if (!policyCheck.allowed) {
            sendJson(res, 400, {
              error: "Policy guardrail blocked action",
              reasons: policyCheck.reasons,
            });
            return;
          }
          const item = enqueueAction({
            requestedBy: "web-ui",
            rationale: body.rationale || `Queued from Web UI (${action})`,
            action,
            walletAddress,
            positionMint: body.positionMint,
            slippageBps,
            policyCheck,
            built,
          });
          sendJson(res, 201, { item });
          return;
        }

        const approveMatch = pathname.match(/^\/api\/queue\/([^/]+)\/approve$/);
        if (approveMatch && method === "POST") {
          const queueId = decodeURIComponent(approveMatch[1]);
          const updated = await approveAndExecuteQueueItem(queueId);
          sendJson(res, 200, { item: updated });
          return;
        }

        const rejectMatch = pathname.match(/^\/api\/queue\/([^/]+)\/reject$/);
        if (rejectMatch && method === "POST") {
          const queueId = decodeURIComponent(rejectMatch[1]);
          const body = await readJsonBody(req);
          const updated = rejectQueueItem(
            queueId,
            body.reason || "Rejected by user in Web UI"
          );
          sendJson(res, 200, { item: updated });
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err: any) {
      sendJson(res, 500, { error: err?.message || String(err) });
    }
  });
}

const isDirectMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname);

if (isDirectMain) {
  loadDotEnv();
  const cfg = getConfig();
  const server = createPosinHttpServer();
  server.listen(cfg.port, cfg.host, () => {
    const displayHost = cfg.host === "0.0.0.0" ? "localhost" : cfg.host;
    console.log(`posin self-hosted server listening on http://${displayHost}:${cfg.port}`);
    console.log(`  Web UI Dashboard : http://${displayHost}:${cfg.port}/`);
    console.log(`  MCP HTTP Endpoint: http://${displayHost}:${cfg.port}/mcp`);
    console.log(`  Execution Mode   : ${cfg.executionMode} (DRY_RUN=${cfg.dryRun})`);
    console.log(
      `  MCP Auth Token   : ${cfg.mcpAuthToken ? "ENABLED (Bearer required)" : "DISABLED (localhost only recommended)"}`
    );
  });
}
