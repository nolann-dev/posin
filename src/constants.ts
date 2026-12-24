export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const SOL_DECIMALS = 9;
export const USDC_DECIMALS = 6;

/**
 * Primary Orca SOL/USDC Whirlpool (tickSpacing = 4, fee = 0.04%)
 */
export const DEFAULT_SOL_USDC_WHIRLPOOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";

export const DEFAULT_RPC_URL =
  process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

export const ORCA_API_BASE = "https://api.orca.so/v2/solana";
export const JUPITER_QUOTE_API = "https://lite-api.jup.ag/swap/v1/quote";
export const JUPITER_SWAP_API = "https://lite-api.jup.ag/swap/v1/swap";
export const DEFILLAMA_YIELDS_API = "https://yields.llama.fi/pools";

/**
 * Co-Pilot safety guardrails (hardcoded defaults)
 */
export const GUARDRAILS = {
  maxSlippageBps: 50, // 0.50% max slippage cap
  absoluteMaxSlippageBps: 100, // hard ceiling 1.00%
  maxRecommendedBreakevenDays: 7, // do not recommend 50/50 rebalance if break-even > 7 days
  nearRangeBounceThresholdPct: 3.0, // within 3% below lower bound -> favor harvest & hold / asymmetric
  asymmetricBufferAboveSpotPct: 0.35, // place lower tick ~0.35% above current spot for 100% SOL deposit
  positionRentSolEstimate: 0.00203928, // approximate Solana token account rent reclaimed on closePosition
  estimatedTxFeeSol: 0.000015, // base + priority fee estimate on Solana
} as const;
