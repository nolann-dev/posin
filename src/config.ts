import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");

let envLoaded = false;

/**
 * Zero-dependency .env file loader.
 * Existing process.env values take precedence over .env file entries.
 */
export function loadDotEnv(envPath = path.join(PROJECT_ROOT, ".env")): void {
  if (envLoaded) return;
  envLoaded = true;
  if (!fs.existsSync(envPath)) return;

  const raw = fs.readFileSync(envPath, "utf8");
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    } else {
      // strip inline comment after unquoted value
      const hashIdx = val.indexOf(" #");
      if (hashIdx !== -1) {
        val = val.slice(0, hashIdx).trim();
      }
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export type ExecutionMode = "approval_queue" | "copilot";

export interface PosinConfig {
  port: number;
  host: string;
  solanaRpcUrl: string;
  walletPublicKey?: string;
  executionMode: ExecutionMode;
  dryRun: boolean;
  maxSlippageBps: number;
  maxSwapUsd: number;
  queueExpiryMinutes: number;
  dataDir: string;
  mcpAuthToken?: string;
  /** Internal only — never returned by getPublicConfig() or MCP tools */
  solanaPrivateKey?: string;
  /** Internal only — optional Solana CLI keypair JSON file path */
  solanaKeypairPath?: string;
}

function parseBool(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined || val === "") return fallback;
  const v = val.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

function parseNum(val: string | undefined, fallback: number): number {
  if (val === undefined || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function getConfig(): PosinConfig {
  loadDotEnv();
  const modeRaw = (process.env.EXECUTION_MODE || "approval_queue").trim().toLowerCase();
  const executionMode: ExecutionMode =
    modeRaw === "copilot" ? "copilot" : "approval_queue";

  const rawMaxSlippage = parseNum(process.env.MAX_SLIPPAGE_BPS, 50);
  // Enforce hard code-level ceiling of 100 bps (1.00%)
  const maxSlippageBps = Math.max(1, Math.min(100, Math.round(rawMaxSlippage)));

  return {
    port: parseNum(process.env.PORT, 3737),
    host: process.env.HOST?.trim() || "127.0.0.1",
    solanaRpcUrl:
      process.env.SOLANA_RPC_URL?.trim() ||
      "https://api.mainnet-beta.solana.com",
    walletPublicKey: process.env.WALLET_PUBLIC_KEY?.trim() || undefined,
    executionMode,
    dryRun: parseBool(process.env.DRY_RUN, true),
    maxSlippageBps,
    maxSwapUsd: Math.max(1, parseNum(process.env.MAX_SWAP_USD, 1500)),
    queueExpiryMinutes: Math.max(
      1,
      Math.min(120, parseNum(process.env.QUEUE_EXPIRY_MINUTES, 15))
    ),
    dataDir: process.env.DATA_DIR?.trim()
      ? path.resolve(process.env.DATA_DIR.trim())
      : path.join(PROJECT_ROOT, "data"),
    mcpAuthToken: process.env.MCP_AUTH_TOKEN?.trim() || undefined,
    solanaPrivateKey: process.env.SOLANA_PRIVATE_KEY?.trim() || undefined,
    solanaKeypairPath: process.env.SOLANA_KEYPAIR_PATH?.trim() || undefined,
  };
}

/**
 * Redacted configuration safe to return to the Web UI and MCP clients.
 * Private keys and auth tokens are NEVER included.
 */
export function getPublicConfig() {
  const cfg = getConfig();
  return {
    host: cfg.host,
    port: cfg.port,
    solanaRpcUrl: cfg.solanaRpcUrl.replace(/(api-key|apikey|token)=[^&]+/gi, "$1=***"),
    walletPublicKey: cfg.walletPublicKey || null,
    executionMode: cfg.executionMode,
    dryRun: cfg.dryRun,
    signerConfigured: Boolean(cfg.solanaPrivateKey || cfg.solanaKeypairPath),
    mcpAuthRequired: Boolean(cfg.mcpAuthToken),
    policy: {
      maxSlippageBps: cfg.maxSlippageBps,
      maxSwapUsd: cfg.maxSwapUsd,
      queueExpiryMinutes: cfg.queueExpiryMinutes,
      allowExternalTransfers: false,
    },
  };
}
