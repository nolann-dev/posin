# posin — Orca Whirlpool SOL/USDC DeFi Co-Pilot

Self-custody DeFi Co-Pilot, CLI, MCP Server, and Antigravity Agent Skill for inspecting, simulating, and managing **Orca Whirlpool concentrated liquidity (CLMM)** positions on Solana (`SOL/USDC`).

## Features

- **Read-Only On-Chain Inspector (`src/inspector.ts`)** — Scans any public Solana wallet or Whirlpool position mint for price bounds, `%` out-of-range distance, `SOL`/`USDC` principal split, and live uncollected fees. Zero private keys required.
- **Live Market & Yield Telemetry** — Combines Orca Whirlpool v2 APR & 7-day volatility, Jupiter swap quotes, and Kamino/JitoSOL Solana yield benchmarks.
- **4-Play Out-of-Range Strategy Simulator (`src/simulator.ts`)** — Compares 4 plays across SOL price scenarios (`-10%`, `0%`, `+5%`, `+12%`):
  1. Claim Fees & Hold Existing Range
  2. Asymmetric 100% SOL Re-Range Above Spot (0 SOL sold at the dip)
  3. Withdraw & Park 100% SOL in JitoSOL / Kamino
  4. Symmetric 50/50 Rebalance via Jupiter (with break-even days)
- **Guarded Unsigned Transaction Builder (`src/tx-builder.ts`)** — Generates allowlist-verified, RPC-simulated, unsigned Base64 Solana `VersionedTransaction` payloads (`claim_fees`, `withdraw`, `asymmetric_rerange`, `rebalance_50_50`) with a hardcoded `<= 1.00%` slippage cap.
- **Local Wallet Signer (`signer.html`)** — Inspect on Solana Explorer and sign locally with Phantom, Solflare, or Backpack.
- **MCP Server & Agent Skill** — Exposes 4 MCP tools (`src/mcp-server.ts`) and ships the `orca-copilot` skill (`.agents/skills/orca-copilot/SKILL.md`) plus safety rules (`GEMINI.md`).

## Quick Start

```bash
npm install
npm run build
npm test
```

### CLI Examples

```bash
# Live SOL/USDC pool APR, volatility, Jupiter swap drag & yield benchmarks
npm run copilot -- metrics

# Inspect all Orca Whirlpools for a public wallet address
npm run copilot -- inspect --wallet <PUBLIC_SOLANA_WALLET>

# Run the 4-Play Simulator
npm run copilot -- simulate --wallet <PUBLIC_SOLANA_WALLET> --days 7

# Build unsigned, RPC-simulated transaction(s)
npm run copilot -- build-tx --action claim_fees --wallet <PUBKEY> --position-mint <MINT>
```
