import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createKeyPairFromBytes,
  getAddressFromPublicKey,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  partiallySignTransaction,
  type Base64EncodedWireTransaction,
} from "@solana/kit";
import { getConfig } from "./config.js";
import { evaluateActionPolicy } from "./policy.js";
import {
  appendAuditLog,
  getQueueItem,
  updateQueueItem,
  type ExecutionStepResult,
  type QueuedActionItem,
} from "./queue.js";
import { getResilientRpc } from "./rpc.js";

export interface LoadedSignerInfo {
  publicKey: string;
  source: "env_private_key" | "keypair_file";
}

function expandHome(p: string): string {
  if (p.startsWith("~/")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

/**
 * Parses a Solana 64-byte secret key from either:
 *  - JSON byte array string: "[12, 34, ..., 56]"
 *  - Base58 string (Phantom / Solflare export)
 */
function parseSecretKeyBytes(raw: string): Uint8Array {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    const arr = JSON.parse(trimmed);
    if (!Array.isArray(arr) || arr.length !== 64) {
      throw new Error(
        "SOLANA_PRIVATE_KEY JSON array must contain exactly 64 integers (0..255)."
      );
    }
    return Uint8Array.from(arr);
  }
  const b58Bytes = new Uint8Array(getBase58Encoder().encode(trimmed));
  if (b58Bytes.length !== 64) {
    throw new Error(
      `Decoded Base58 SOLANA_PRIVATE_KEY length is ${b58Bytes.length} bytes; expected 64 bytes.`
    );
  }
  return b58Bytes;
}

async function loadLocalKeyPair(): Promise<{
  keyPair: CryptoKeyPair;
  publicKey: string;
  source: "env_private_key" | "keypair_file";
}> {
  const cfg = getConfig();
  let secretBytes: Uint8Array;
  let source: "env_private_key" | "keypair_file";

  if (cfg.solanaPrivateKey) {
    secretBytes = parseSecretKeyBytes(cfg.solanaPrivateKey);
    source = "env_private_key";
  } else if (cfg.solanaKeypairPath) {
    const resolved = path.resolve(expandHome(cfg.solanaKeypairPath));
    if (!fs.existsSync(resolved)) {
      throw new Error(`SOLANA_KEYPAIR_PATH file not found: ${resolved}`);
    }
    const content = fs.readFileSync(resolved, "utf8");
    secretBytes = parseSecretKeyBytes(content);
    source = "keypair_file";
  } else {
    throw new Error(
      "No local signer configured. Set SOLANA_PRIVATE_KEY or SOLANA_KEYPAIR_PATH in .env (or sign via Phantom/Solflare in the Web UI)."
    );
  }

  const keyPair = await createKeyPairFromBytes(secretBytes);
  const publicKey = String(await getAddressFromPublicKey(keyPair.publicKey));
  // Zero out temporary secret buffer reference as best practice
  secretBytes.fill(0);

  return { keyPair, publicKey, source };
}

/**
 * Safe metadata check — returns ONLY public key and source, never key material.
 */
export async function getConfiguredSignerInfo(): Promise<LoadedSignerInfo | null> {
  const cfg = getConfig();
  if (!cfg.solanaPrivateKey && !cfg.solanaKeypairPath) return null;
  const loaded = await loadLocalKeyPair();
  return {
    publicKey: loaded.publicKey,
    source: loaded.source,
  };
}

/**
 * Human-approved execution endpoint ONLY (never exposed as an MCP tool).
 * Re-checks Policy Engine, signs locally with .env keypair, simulates on Solana RPC,
 * and broadcasts ONLY when DRY_RUN=false and simulation succeeds.
 */
export async function approveAndExecuteQueueItem(
  queueId: string
): Promise<QueuedActionItem> {
  const cfg = getConfig();
  const item = getQueueItem(queueId);
  if (!item) {
    throw new Error(`Approval queue item "${queueId}" not found.`);
  }
  if (item.status !== "pending_approval") {
    throw new Error(
      `Queue item "${queueId}" is "${item.status}" (only "pending_approval" can be approved).`
    );
  }

  // Re-verify deterministic Policy Guardrails at approval time
  const policyCheck = evaluateActionPolicy({
    action: item.action,
    slippageBps: item.slippageBps,
    estimatedSwapUsd: item.estimatedSwapUsd,
    built: item.built,
  });
  if (!policyCheck.allowed) {
    const failed = updateQueueItem(queueId, (q) => {
      q.status = "failed";
      q.decidedAt = new Date().toISOString();
      q.policyCheck = policyCheck;
      q.rejectionReason = `Policy blocked: ${policyCheck.reasons.join("; ")}`;
    });
    appendAuditLog("action_policy_blocked", {
      id: queueId,
      reasons: policyCheck.reasons,
    });
    return failed;
  }

  const { keyPair, publicKey } = await loadLocalKeyPair();
  if (!cfg.dryRun && publicKey !== item.walletAddress) {
    throw new Error(
      `Signer mismatch: .env signer public key (${publicKey}) does not match queued transaction wallet (${item.walletAddress}). Refusing live broadcast.`
    );
  }

  const rpc = getResilientRpc(cfg.solanaRpcUrl);
  const b64Encoder = getBase64Encoder();
  const txDecoder = getTransactionDecoder();
  const results: ExecutionStepResult[] = [];
  let allSucceeded = true;

  for (const step of item.built.transactions) {
    try {
      const wireBytes = new Uint8Array(b64Encoder.encode(step.unsignedTxBase64));
      const decodedTx = txDecoder.decode(wireBytes);

      const signerMatches = publicKey === item.walletAddress;
      let wireForRpc: Base64EncodedWireTransaction =
        step.unsignedTxBase64 as Base64EncodedWireTransaction;
      let txSig: string | undefined;

      if (signerMatches) {
        const signedTx = await partiallySignTransaction([keyPair], decodedTx);
        wireForRpc = getBase64EncodedWireTransaction(signedTx);
        try {
          txSig = String(getSignatureFromTransaction(signedTx));
        } catch {
          // signature may require additional signers
        }
      }

      // Mandatory Solana RPC simulation before any live broadcast
      const simConfig =
        signerMatches && !cfg.dryRun
          ? ({
              encoding: "base64",
              sigVerify: true,
              replaceRecentBlockhash: false,
            } as const)
          : ({
              encoding: "base64",
              sigVerify: false,
              replaceRecentBlockhash: true,
            } as const);
      const sim = await rpc.simulateTransaction(wireForRpc, simConfig).send();

      const simOk = sim.value.err === null;
      const units =
        sim.value.unitsConsumed !== undefined
          ? Number(sim.value.unitsConsumed)
          : undefined;

      if (!simOk) {
        allSucceeded = false;
        results.push({
          stepNumber: step.stepNumber,
          label: step.label,
          mode: cfg.dryRun ? "dry_run" : "live_broadcast",
          signerPublicKey: publicKey,
          simulationOk: false,
          unitsConsumed: units,
          error: `RPC simulation failed: ${JSON.stringify(sim.value.err)}`,
        });
        break;
      }

      if (cfg.dryRun) {
        results.push({
          stepNumber: step.stepNumber,
          label: step.label,
          mode: "dry_run",
          signerPublicKey: publicKey,
          signature: txSig ? `DRY_RUN:${txSig.slice(0, 16)}...` : "DRY_RUN_SIMULATED_OK",
          simulationOk: true,
          unitsConsumed: units,
        });
      } else {
        const broadcastSig = await rpc
          .sendTransaction(wireForRpc, {
            encoding: "base64",
            skipPreflight: false,
            preflightCommitment: "confirmed",
          })
          .send();
        const sigStr = String(broadcastSig);
        results.push({
          stepNumber: step.stepNumber,
          label: step.label,
          mode: "live_broadcast",
          signerPublicKey: publicKey,
          signature: sigStr,
          simulationOk: true,
          unitsConsumed: units,
          explorerUrl: `https://solscan.io/tx/${sigStr}`,
        });
      }
    } catch (err: any) {
      allSucceeded = false;
      results.push({
        stepNumber: step.stepNumber,
        label: step.label,
        mode: cfg.dryRun ? "dry_run" : "live_broadcast",
        signerPublicKey: publicKey,
        simulationOk: false,
        error: err?.message || String(err),
      });
      break;
    }
  }

  const finalStatus = !allSucceeded
    ? "failed"
    : cfg.dryRun
      ? "dry_run_executed"
      : "executed";

  const updated = updateQueueItem(queueId, (q) => {
    q.status = finalStatus;
    q.decidedAt = new Date().toISOString();
    q.executionResults = results;
  });

  appendAuditLog(`action_${finalStatus}`, {
    id: queueId,
    action: item.action,
    signerPublicKey: publicKey,
    dryRun: cfg.dryRun,
    steps: results.map((r) => ({
      step: r.stepNumber,
      simOk: r.simulationOk,
      sig: r.signature,
      error: r.error,
    })),
  });

  return updated;
}
