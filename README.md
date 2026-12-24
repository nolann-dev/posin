# posin — Self-Hosted Orca Whirlpool SOL/USDC DeFi Co-Pilot

Self-hosted DeFi Co-Pilot, **Dual-Transport MCP Server** (Stdio + Streamable HTTP `/mcp`), **Human Approval Queue Web UI**, and **Isolated `.env` Local Signer** for managing Orca Whirlpool (`SOL/USDC`) concentrated liquidity positions on Solana.

---

## Architecture & Security Model

```text
AI Clients (Claude Desktop / Cursor / Antigravity / OpenAI / Ollama)
  ├── Local Stdio MCP  (npm run mcp)
  └── Streamable HTTP  (POST http://127.0.0.1:3737/mcp  [Bearer MCP_AUTH_TOKEN])
          │
          ▼  (AI can ONLY inspect, simulate, or submit to Approval Queue)
posin Self-Hosted Server (src/server.ts)
  ├── Deterministic Policy Guardrail Engine (src/policy.ts)
  │     • Strict program allowlist (Orca Whirlpool, SPL Token, Jupiter v6)
  │     • Slippage ceiling <= MAX_SLIPPAGE_BPS (hard cap 100 bps)
  │     • Swap USD cap <= MAX_SWAP_USD & zero external transfers
  ├── Human Approval Queue + Audit Log (data/queue.json & data/audit.jsonl)
  ├── Self-Hosted Web Dashboard (http://127.0.0.1:3737/)
  └── Isolated .env Signer (src/signer.ts — NEVER exposed to AI prompts or MCP)
        • Signs ONLY after you click Approve in the Web UI
        • Respects DRY_RUN=true (simulates on RPC without broadcasting)
```

---

## Quick Start (Self-Hosted)

### 1. Configure `.env`
```bash
cp .env.example .env
```
Edit `.env`:
- Set `MCP_AUTH_TOKEN` to a strong random token (`openssl rand -hex 24`).
- Set `SOLANA_RPC_URL` (Helius / QuickNode recommended for reliable mainnet RPC).
- Set `WALLET_PUBLIC_KEY` to your public Solana wallet address.
- *(Optional)* Set `SOLANA_PRIVATE_KEY` (Base58 or 64-byte JSON array) or `SOLANA_KEYPAIR_PATH` for a **dedicated sub-wallet** to enable 1-click signing after human approval in the Web UI.
- Keep `DRY_RUN=true` while testing! Set `DRY_RUN=false` only when ready to broadcast live transactions.

### 2. Run Locally (Node 22+)
```bash
npm install
npm run build
npm start
```
Open `http://127.0.0.1:3737` for the **Approval Queue & Position Dashboard**.

### 3. Or Run via Docker Compose
```bash
docker compose up -d --build
```

---

## Connect Your AI Model (MCP)

### Option A: Streamable HTTP (`/mcp`) — Remote / Docker / Antigravity / Cursor
```json
{
  "mcpServers": {
    "posin-orca-copilot": {
      "url": "http://127.0.0.1:3737/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_AUTH_TOKEN"
      }
    }
  }
}
```

### Option B: Stdio MCP — Claude Desktop / Local IDE
```json
{
  "mcpServers": {
    "posin-orca-copilot": {
      "command": "node",
      "args": ["/absolute/path/to/posin/dist/mcp-server.js"]
    }
  }
}
```

### Exposed MCP Tools
| Tool | Purpose |
| :--- | :--- |
| `fetch_orca_market_metrics` | Live Orca `SOL/USDC` APR, 7d volatility, Jupiter swap drag, Kamino/Jito APYs |
| `inspect_whirlpool_positions` | Read-only on-chain inspection of wallet/position mints & uncollected fees |
| `simulate_orca_4_plays` | 4-Play strategy matrix (Hold, Asymmetric 100% SOL, JitoSOL, 50/50 Jupiter) |
| `build_orca_unsigned_tx` | Build allowlist-verified, RPC-simulated unsigned Base64 Solana transactions |
| `queue_orca_action` | Submit a policy-checked proposal to the Web UI **Approval Queue** |
| `list_approval_queue` | Check status of pending, approved, dry-run, or rejected queue items |

---

## CLI & Verification

```bash
npm test
npm run copilot -- metrics
npm run copilot -- inspect --wallet <PUBLIC_WALLET>
npm run copilot -- simulate --wallet <PUBLIC_WALLET> --days 7
```
