import { createSolanaRpc } from "@solana/kit";
import { getConfig } from "./config.js";

let retryInstalled = false;

/**
 * Installs transparent HTTP 429 exponential backoff for Solana JSON-RPC requests
 * so burst queries on public RPC endpoints never fail mid-workflow.
 */
export function ensureRpc429Backoff(): void {
  if (retryInstalled) return;
  retryInstalled = true;
  const origFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const rpcHost = getConfig().solanaRpcUrl;
    const isSolanaRpc =
      urlStr.includes("solana.com") || (rpcHost && urlStr.includes(rpcHost));
    if (!isSolanaRpc) {
      return origFetch(input, init);
    }
    const delays = [750, 1500, 2800, 4500];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      const res = await origFetch(input, init);
      if (res.status !== 429 || attempt === delays.length) {
        return res;
      }
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
    return origFetch(input, init);
  };
}

export function getResilientRpc(rpcUrl?: string) {
  ensureRpc429Backoff();
  const targetUrl = rpcUrl || getConfig().solanaRpcUrl;
  return createSolanaRpc(targetUrl);
}
