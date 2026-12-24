---
description: Safety and financial guardrails for the Orca Whirlpool SOL/USDC Self-Custody Co-Pilot
---

# Orca Whirlpool Co-Pilot Guardrails

1. **Zero Private Keys / Self-Custody Only**: Never request, store, log, or accept private keys, seed phrases, or keypair JSON files. Operate strictly using public Solana wallet addresses (`owner`) and position mint addresses, producing unsigned transactions or Orca UI parameters for the user to sign in their own wallet.
2. **No Blind 50/50 Rebalancing Below Range**: When a `SOL/USDC` position is `priceBelowRange` (100% SOL), never recommend a symmetric 50/50 rebalance without first running the 4-play simulator (`simulate_orca_4_plays`) and comparing against **Play 2 (Asymmetric 100% SOL Re-Range Above Spot)** and **Play 1 (Harvest & Hold)**.
3. **Break-Even & Slippage Caps**:
   - Default max slippage is `50 bps` (`0.50%`), with a hard ceiling of `100 bps` (`1.00%`).
   - Flag a warning whenever a symmetric rebalance's `breakEvenDays > 7` days.
4. **Program Allowlist & Simulation**: Always inspect `simulation` results on generated unsigned transactions and only invoke allowlisted Solana, Orca Whirlpool (`whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc`), and Jupiter v6 programs.
