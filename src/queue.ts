import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getConfig } from "./config.js";
import type { PolicyCheckResult } from "./policy.js";
import type { ActionBuildResult, CoPilotActionType } from "./tx-builder.js";

export type QueueStatus =
  | "pending_approval"
  | "executed"
  | "dry_run_executed"
  | "rejected"
  | "expired"
  | "failed";

export interface ExecutionStepResult {
  stepNumber: number;
  label: string;
  mode: "dry_run" | "live_broadcast";
  signerPublicKey: string;
  signature?: string;
  simulationOk: boolean;
  unitsConsumed?: number;
  error?: string;
  explorerUrl?: string;
}

export interface QueuedActionItem {
  id: string;
  createdAt: string;
  expiresAt: string;
  requestedBy: string; // e.g. "mcp-ai" | "web-ui" | "cli"
  rationale: string;
  action: CoPilotActionType;
  walletAddress: string;
  positionMint?: string;
  slippageBps: number;
  estimatedSwapUsd?: number;
  status: QueueStatus;
  policyCheck: PolicyCheckResult;
  built: ActionBuildResult;
  decidedAt?: string;
  rejectionReason?: string;
  executionResults?: ExecutionStepResult[];
}

function ensureDataDir(): string {
  const dir = getConfig().dataDir;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function queueFilePath(): string {
  return path.join(ensureDataDir(), "queue.json");
}

function auditFilePath(): string {
  return path.join(ensureDataDir(), "audit.jsonl");
}

export function appendAuditLog(event: string, details: Record<string, unknown>): void {
  const entry = {
    timestamp: new Date().toISOString(),
    event,
    ...details,
  };
  fs.appendFileSync(auditFilePath(), JSON.stringify(entry) + "\n", "utf8");
}

function readRawQueue(): QueuedActionItem[] {
  const fp = queueFilePath();
  if (!fs.existsSync(fp)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeRawQueue(items: QueuedActionItem[]): void {
  const fp = queueFilePath();
  fs.writeFileSync(fp, JSON.stringify(items, null, 2), "utf8");
}

function refreshExpirations(items: QueuedActionItem[]): QueuedActionItem[] {
  const now = Date.now();
  let changed = false;
  for (const item of items) {
    if (
      item.status === "pending_approval" &&
      Date.parse(item.expiresAt) < now
    ) {
      item.status = "expired";
      changed = true;
    }
  }
  if (changed) writeRawQueue(items);
  return items;
}

export function listQueue(statusFilter?: QueueStatus): QueuedActionItem[] {
  const items = refreshExpirations(readRawQueue());
  const sorted = [...items].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
  if (!statusFilter) return sorted;
  return sorted.filter((i) => i.status === statusFilter);
}

export function getQueueItem(id: string): QueuedActionItem | undefined {
  const items = refreshExpirations(readRawQueue());
  return items.find((i) => i.id === id);
}

export function enqueueAction(params: {
  requestedBy: string;
  rationale: string;
  action: CoPilotActionType;
  walletAddress: string;
  positionMint?: string;
  slippageBps: number;
  estimatedSwapUsd?: number;
  policyCheck: PolicyCheckResult;
  built: ActionBuildResult;
}): QueuedActionItem {
  const cfg = getConfig();
  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + cfg.queueExpiryMinutes * 60 * 1000
  );

  const item: QueuedActionItem = {
    id: `act_${crypto.randomBytes(6).toString("hex")}`,
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    requestedBy: params.requestedBy,
    rationale: params.rationale,
    action: params.action,
    walletAddress: params.walletAddress,
    positionMint: params.positionMint,
    slippageBps: params.slippageBps,
    estimatedSwapUsd: params.estimatedSwapUsd,
    status: "pending_approval",
    policyCheck: params.policyCheck,
    built: params.built,
  };

  const items = readRawQueue();
  items.unshift(item);
  // Keep latest 100 entries locally
  writeRawQueue(items.slice(0, 100));

  appendAuditLog("action_queued", {
    id: item.id,
    action: item.action,
    walletAddress: item.walletAddress,
    requestedBy: item.requestedBy,
    txCount: item.built.transactions.length,
    policyAllowed: item.policyCheck.allowed,
  });

  return item;
}

export function updateQueueItem(
  id: string,
  updater: (item: QueuedActionItem) => void
): QueuedActionItem {
  const items = refreshExpirations(readRawQueue());
  const target = items.find((i) => i.id === id);
  if (!target) {
    throw new Error(`Queue item ${id} not found.`);
  }
  updater(target);
  writeRawQueue(items);
  return target;
}

export function rejectQueueItem(id: string, reason = "Rejected by user"): QueuedActionItem {
  const updated = updateQueueItem(id, (item) => {
    if (item.status !== "pending_approval") {
      throw new Error(`Cannot reject item in status "${item.status}".`);
    }
    item.status = "rejected";
    item.decidedAt = new Date().toISOString();
    item.rejectionReason = reason;
  });
  appendAuditLog("action_rejected", { id, reason });
  return updated;
}

export function readRecentAuditLogs(limit = 30): Array<Record<string, unknown>> {
  const fp = auditFilePath();
  if (!fs.existsSync(fp)) return [];
  const lines = fs
    .readFileSync(fp, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  return lines
    .slice(-limit)
    .reverse()
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { raw: l };
      }
    });
}
