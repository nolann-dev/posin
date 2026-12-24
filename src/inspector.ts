import { address, createNoopSigner } from "@solana/kit";
import { getResilientRpc } from "./rpc.js";
import {
  fetchPositionsForOwner,
  harvestPositionInstructions,
} from "@orca-so/whirlpools";
import {
  fetchMaybePosition,
  fetchWhirlpool,
  getPositionAddress,
} from "@orca-so/whirlpools-client";
import {
  decreaseLiquidityQuote,
  positionRatio,
  positionStatus,
  sqrtPriceToPrice,
  tickIndexToPrice,
} from "@orca-so/whirlpools-core";
import {
  DEFILLAMA_YIELDS_API,
  DEFAULT_RPC_URL,
  DEFAULT_SOL_USDC_WHIRLPOOL,
  JUPITER_QUOTE_API,
  ORCA_API_BASE,
  SOL_DECIMALS,
  SOL_MINT,
  USDC_DECIMALS,
  USDC_MINT,
} from "./constants.js";

export interface MarketMetrics {
  whirlpoolAddress: string;
  pair: string;
  feeRatePct: number;
  tickSpacing: number;
  spotPrice: number;
  tickCurrentIndex: number;
  sqrtPrice: string;
  activeLiquidity: string;
  tvlUsd: number;
  volume24hUsd: number;
  fees24hUsd: number;
  poolBaseFeeAprPct: number; // 24h fees / TVL * 365
  pool7dFeeAprPct: number; // 7d fees / TVL * (365/7)
  priceChange24hPct: number;
  volatility7dDailyPct: number;
  volatility7dAnnualizedPct: number;
  suggestedSymmetricHalfWidthPct: number;
  jupiterQuotePerSol: {
    inputSol: number;
    outUsdc: number;
    effectivePrice: number;
    priceImpactPct: number;
    totalSwapDragPct: number;
    routeLabels: string[];
  };
  yieldBenchmarks: {
    kaminoSolSupplyApyPct: number;
    jitoSolStakingApyPct: number;
  };
  fetchedAt: string;
}

export interface InspectedPosition {
  source: "onchain" | "synthetic";
  positionAddress: string;
  positionMint: string;
  whirlpoolAddress: string;
  pair: string;
  feeRatePct: number;
  tickSpacing: number;
  status: "priceBelowRange" | "priceInRange" | "priceAboveRange" | "invalid";
  spotPrice: number;
  tickCurrentIndex: number;
  tickLowerIndex: number;
  tickUpperIndex: number;
  lowerPrice: number;
  upperPrice: number;
  rangeWidthPct: number;
  distanceToRangePct: number; // negative when below lowerPrice, positive when above upperPrice, 0 in range
  ratioSolPct: number;
  ratioUsdcPct: number;
  liquidity: string;
  principalSol: number;
  principalUsdc: number;
  principalValueUsd: number;
  unclaimedFeeSol: number;
  unclaimedFeeUsdc: number;
  unclaimedFeesUsd: number;
  unclaimedRewardsCount: number;
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 7000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

function computeDailyVolatilityPct(prices: number[]): number {
  if (prices.length < 3) return 3.8; // sensible SOL daily vol fallback (%)
  const logReturns: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    if (prices[i - 1] > 0 && prices[i] > 0) {
      logReturns.push(Math.log(prices[i] / prices[i - 1]));
    }
  }
  if (logReturns.length < 2) return 3.8;
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance =
    logReturns.reduce((acc, r) => acc + (r - mean) ** 2, 0) /
    (logReturns.length - 1);
  // priceHistory7d on Orca v2 typically has ~14 samples across 7 days (~12h intervals -> 2 samples/day)
  const samplesPerDay = Math.max(1, prices.length / 7);
  const dailyStd = Math.sqrt(variance * samplesPerDay) * 100;
  return Math.max(1.0, Math.min(25.0, dailyStd));
}

export async function getJupiterSolToUsdcQuote(solAmount = 5): Promise<{
  inputSol: number;
  outUsdc: number;
  effectivePrice: number;
  priceImpactPct: number;
  routeLabels: string[];
  rawQuote: Record<string, unknown> | null;
}> {
  const lamports = Math.max(10_000_000, Math.round(solAmount * 10 ** SOL_DECIMALS));
  const url = `${JUPITER_QUOTE_API}?inputMint=${SOL_MINT}&outputMint=${USDC_MINT}&amount=${lamports}&slippageBps=50`;
  const data = await fetchJsonWithTimeout<any>(url, 6000);
  const outUsdc = Number(data.outAmount) / 10 ** USDC_DECIMALS;
  const actualInSol = lamports / 10 ** SOL_DECIMALS;
  const routeLabels: string[] = Array.isArray(data.routePlan)
    ? data.routePlan
        .map((r: any) => r?.swapInfo?.label)
        .filter((x: unknown): x is string => typeof x === "string")
    : [];
  return {
    inputSol: actualInSol,
    outUsdc,
    effectivePrice: outUsdc / actualInSol,
    priceImpactPct: Number(data.priceImpactPct || 0) * 100,
    routeLabels,
    rawQuote: data,
  };
}

async function fetchSolanaYieldBenchmarks(): Promise<{
  kaminoSolSupplyApyPct: number;
  jitoSolStakingApyPct: number;
}> {
  let kaminoSol = 3.7;
  let jitoSol = 7.4;
  try {
    const res = await fetchJsonWithTimeout<{ data: any[] }>(
      DEFILLAMA_YIELDS_API,
      6500
    );
    if (Array.isArray(res?.data)) {
      const kaminoPools = res.data
        .filter(
          (p) =>
            p.chain === "Solana" &&
            p.project === "kamino-lend" &&
            p.symbol === "SOL" &&
            Number(p.tvlUsd) > 1_000_000
        )
        .sort((a, b) => Number(b.tvlUsd) - Number(a.tvlUsd));
      if (kaminoPools.length > 0 && Number.isFinite(Number(kaminoPools[0].apy))) {
        kaminoSol = Number(kaminoPools[0].apy);
      }

      const lstPools = res.data
        .filter(
          (p) =>
            p.chain === "Solana" &&
            (p.project === "jito" ||
              p.project === "jito-liquid-staking" ||
              p.project === "marinade-liquid-staking") &&
            (p.symbol === "JITOSOL" || p.symbol === "MSOL") &&
            Number(p.apy) > 1
        )
        .sort((a, b) => Number(b.tvlUsd) - Number(a.tvlUsd));
      if (lstPools.length > 0 && Number.isFinite(Number(lstPools[0].apy))) {
        jitoSol = Number(lstPools[0].apy);
      }
    }
  } catch {
    // fallback to conservative recent Solana benchmarks if DefiLlama is slow
  }
  return {
    kaminoSolSupplyApyPct: Number(kaminoSol.toFixed(2)),
    jitoSolStakingApyPct: Number(jitoSol.toFixed(2)),
  };
}

export async function fetchMarketMetrics(
  whirlpoolAddress = DEFAULT_SOL_USDC_WHIRLPOOL,
  swapSampleSol = 5
): Promise<MarketMetrics> {
  const poolUrl = `${ORCA_API_BASE}/pools/${whirlpoolAddress}`;
  const [orcaRes, jupQuote, yields] = await Promise.all([
    fetchJsonWithTimeout<{ data: any }>(poolUrl, 7000),
    getJupiterSolToUsdcQuote(swapSampleSol).catch(() => null),
    fetchSolanaYieldBenchmarks(),
  ]);

  const d = orcaRes.data;
  const spotPrice = Number(d.price);
  const feeRatePct = (Number(d.feeRate) / 1_000_000) * 100; // 400 -> 0.04%
  const tvlUsd = Number(d.tvlUsdc || 0);
  const volume24hUsd = Number(d.stats?.["24h"]?.volume || 0);
  const fees24hUsd = Number(d.stats?.["24h"]?.fees || 0);
  const fees7dUsd = Number(d.stats?.["7d"]?.fees || 0);

  const poolBaseFeeAprPct =
    tvlUsd > 0 ? (fees24hUsd / tvlUsd) * 365 * 100 : 0;
  const pool7dFeeAprPct =
    tvlUsd > 0 ? ((fees7dUsd / 7) / tvlUsd) * 365 * 100 : poolBaseFeeAprPct;

  const priceHistory = Array.isArray(d.priceHistory7d)
    ? d.priceHistory7d.map(Number).filter((n: number) => Number.isFinite(n) && n > 0)
    : [];
  const volatility7dDailyPct = computeDailyVolatilityPct(priceHistory);
  const volatility7dAnnualizedPct = volatility7dDailyPct * Math.sqrt(365);

  // +/- 1.5x 7-day standard deviation captures ~86% of 7-day random walk moves
  const sevenDaySigmaPct = volatility7dDailyPct * Math.sqrt(7);
  const suggestedSymmetricHalfWidthPct = Number(
    Math.max(4.0, Math.min(20.0, sevenDaySigmaPct * 1.35)).toFixed(2)
  );

  const effectivePrice = jupQuote ? jupQuote.effectivePrice : spotPrice * 0.9994;
  const totalSwapDragPct = Math.max(
    0.02,
    ((spotPrice - effectivePrice) / spotPrice) * 100
  );

  return {
    whirlpoolAddress: d.address,
    pair: `${d.tokenA?.symbol || "SOL"}/${d.tokenB?.symbol || "USDC"}`,
    feeRatePct: Number(feeRatePct.toFixed(4)),
    tickSpacing: Number(d.tickSpacing),
    spotPrice: Number(spotPrice.toFixed(4)),
    tickCurrentIndex: Number(d.tickCurrentIndex),
    sqrtPrice: String(d.sqrtPrice),
    activeLiquidity: String(d.liquidity),
    tvlUsd: Number(tvlUsd.toFixed(2)),
    volume24hUsd: Number(volume24hUsd.toFixed(2)),
    fees24hUsd: Number(fees24hUsd.toFixed(2)),
    poolBaseFeeAprPct: Number(poolBaseFeeAprPct.toFixed(2)),
    pool7dFeeAprPct: Number(pool7dFeeAprPct.toFixed(2)),
    priceChange24hPct: Number(
      (Number(d.stats?.["24h"]?.priceDelta || 0) * 100).toFixed(2)
    ),
    volatility7dDailyPct: Number(volatility7dDailyPct.toFixed(2)),
    volatility7dAnnualizedPct: Number(volatility7dAnnualizedPct.toFixed(2)),
    suggestedSymmetricHalfWidthPct,
    jupiterQuotePerSol: {
      inputSol: jupQuote?.inputSol ?? swapSampleSol,
      outUsdc: Number((jupQuote?.outUsdc ?? swapSampleSol * effectivePrice).toFixed(4)),
      effectivePrice: Number(effectivePrice.toFixed(4)),
      priceImpactPct: Number((jupQuote?.priceImpactPct ?? 0.01).toFixed(4)),
      totalSwapDragPct: Number(totalSwapDragPct.toFixed(4)),
      routeLabels: jupQuote?.routeLabels ?? ["Jupiter Optimal Route"],
    },
    yieldBenchmarks: yields,
    fetchedAt: new Date().toISOString(),
  };
}

export async function inspectWalletPositions(
  walletAddress: string,
  rpcUrl = DEFAULT_RPC_URL
): Promise<InspectedPosition[]> {
  const rpc = getResilientRpc(rpcUrl);
  const owner = address(walletAddress);
  const noopAuthority = createNoopSigner(owner);

  const rawPositions = await fetchPositionsForOwner(rpc, owner);
  const flatPositions: Array<{
    posAddress: string;
    positionMint: string;
    whirlpool: string;
    liquidity: bigint;
    tickLowerIndex: number;
    tickUpperIndex: number;
    feeOwedA: bigint;
    feeOwedB: bigint;
  }> = [];

  for (const item of rawPositions) {
    if (item.isPositionBundle) {
      for (const bundled of item.positions) {
        flatPositions.push({
          posAddress: bundled.address,
          positionMint: bundled.data.positionMint,
          whirlpool: bundled.data.whirlpool,
          liquidity: bundled.data.liquidity,
          tickLowerIndex: bundled.data.tickLowerIndex,
          tickUpperIndex: bundled.data.tickUpperIndex,
          feeOwedA: bundled.data.feeOwedA,
          feeOwedB: bundled.data.feeOwedB,
        });
      }
    } else {
      flatPositions.push({
        posAddress: item.address,
        positionMint: item.data.positionMint,
        whirlpool: item.data.whirlpool,
        liquidity: item.data.liquidity,
        tickLowerIndex: item.data.tickLowerIndex,
        tickUpperIndex: item.data.tickUpperIndex,
        feeOwedA: item.data.feeOwedA,
        feeOwedB: item.data.feeOwedB,
      });
    }
  }

  const results: InspectedPosition[] = [];
  for (const p of flatPositions) {
    const poolAcc = await fetchWhirlpool(rpc, address(p.whirlpool));
    const pool = poolAcc.data;

    // Fetch token metadata via Orca API if available (defaults to SOL/USDC decimals if SOL/USDC mints)
    let decimalsA = pool.tokenMintA === SOL_MINT ? SOL_DECIMALS : 9;
    let decimalsB = pool.tokenMintB === USDC_MINT ? USDC_DECIMALS : 6;
    let pairName =
      pool.tokenMintA === SOL_MINT && pool.tokenMintB === USDC_MINT
        ? "SOL/USDC"
        : `${pool.tokenMintA.slice(0, 4)}../${pool.tokenMintB.slice(0, 4)}..`;

    if (pairName !== "SOL/USDC") {
      try {
        const meta = await fetchJsonWithTimeout<{ data: any }>(
          `${ORCA_API_BASE}/pools/${p.whirlpool}`,
          4000
        );
        if (meta?.data?.tokenA && meta?.data?.tokenB) {
          decimalsA = Number(meta.data.tokenA.decimals);
          decimalsB = Number(meta.data.tokenB.decimals);
          pairName = `${meta.data.tokenA.symbol}/${meta.data.tokenB.symbol}`;
        }
      } catch {
        // keep defaults
      }
    }

    const spotPrice = sqrtPriceToPrice(pool.sqrtPrice, decimalsA, decimalsB);
    const lowerPrice = tickIndexToPrice(p.tickLowerIndex, decimalsA, decimalsB);
    const upperPrice = tickIndexToPrice(p.tickUpperIndex, decimalsA, decimalsB);
    const status = positionStatus(
      pool.sqrtPrice,
      p.tickLowerIndex,
      p.tickUpperIndex
    );
    const ratio = positionRatio(
      pool.sqrtPrice,
      p.tickLowerIndex,
      p.tickUpperIndex
    );

    const decQuote =
      p.liquidity > 0n
        ? decreaseLiquidityQuote(
            p.liquidity,
            50,
            pool.sqrtPrice,
            p.tickLowerIndex,
            p.tickUpperIndex
          )
        : { tokenEstA: 0n, tokenEstB: 0n };

    let feeA = p.feeOwedA;
    let feeB = p.feeOwedB;
    let rewardsCount = 0;
    try {
      const harvest = await harvestPositionInstructions(
        rpc,
        address(p.positionMint),
        { authority: noopAuthority }
      );
      feeA = harvest.feesQuote.feeOwedA;
      feeB = harvest.feesQuote.feeOwedB;
      rewardsCount = harvest.rewardsQuote.rewards.filter(
        (r) => r.rewardsOwed > 0n
      ).length;
    } catch {
      // fallback to checkpoint feeOwedA/B
    }

    const principalSol = Number(decQuote.tokenEstA) / 10 ** decimalsA;
    const principalUsdc = Number(decQuote.tokenEstB) / 10 ** decimalsB;
    const unclaimedFeeSol = Number(feeA) / 10 ** decimalsA;
    const unclaimedFeeUsdc = Number(feeB) / 10 ** decimalsB;

    let distanceToRangePct = 0;
    if (spotPrice < lowerPrice) {
      distanceToRangePct = ((spotPrice - lowerPrice) / lowerPrice) * 100;
    } else if (spotPrice > upperPrice) {
      distanceToRangePct = ((spotPrice - upperPrice) / upperPrice) * 100;
    }

    results.push({
      source: "onchain",
      positionAddress: p.posAddress,
      positionMint: p.positionMint,
      whirlpoolAddress: p.whirlpool,
      pair: pairName,
      feeRatePct: Number(((pool.feeRate / 1_000_000) * 100).toFixed(4)),
      tickSpacing: pool.tickSpacing,
      status,
      spotPrice: Number(spotPrice.toFixed(4)),
      tickCurrentIndex: pool.tickCurrentIndex,
      tickLowerIndex: p.tickLowerIndex,
      tickUpperIndex: p.tickUpperIndex,
      lowerPrice: Number(lowerPrice.toFixed(4)),
      upperPrice: Number(upperPrice.toFixed(4)),
      rangeWidthPct: Number(
        (((upperPrice - lowerPrice) / lowerPrice) * 100).toFixed(2)
      ),
      distanceToRangePct: Number(distanceToRangePct.toFixed(2)),
      ratioSolPct: Number((ratio.ratioA / 100).toFixed(2)),
      ratioUsdcPct: Number((ratio.ratioB / 100).toFixed(2)),
      liquidity: p.liquidity.toString(),
      principalSol: Number(principalSol.toFixed(6)),
      principalUsdc: Number(principalUsdc.toFixed(4)),
      principalValueUsd: Number(
        (principalSol * spotPrice + principalUsdc).toFixed(2)
      ),
      unclaimedFeeSol: Number(unclaimedFeeSol.toFixed(6)),
      unclaimedFeeUsdc: Number(unclaimedFeeUsdc.toFixed(4)),
      unclaimedFeesUsd: Number(
        (unclaimedFeeSol * spotPrice + unclaimedFeeUsdc).toFixed(2)
      ),
      unclaimedRewardsCount: rewardsCount,
    });
  }

  return results;
}

export async function inspectSinglePositionMint(
  positionMintAddress: string,
  rpcUrl = DEFAULT_RPC_URL
): Promise<InspectedPosition> {
  const rpc = getResilientRpc(rpcUrl);
  const [posPda] = await getPositionAddress(address(positionMintAddress));
  const maybePos = await fetchMaybePosition(rpc, posPda);
  if (!maybePos.exists) {
    throw new Error(
      `No Orca Whirlpool position found for position mint ${positionMintAddress}`
    );
  }
  const p = maybePos.data;
  const poolAcc = await fetchWhirlpool(rpc, p.whirlpool);
  const pool = poolAcc.data;

  const decimalsA = pool.tokenMintA === SOL_MINT ? SOL_DECIMALS : 9;
  const decimalsB = pool.tokenMintB === USDC_MINT ? USDC_DECIMALS : 6;
  const spotPrice = sqrtPriceToPrice(pool.sqrtPrice, decimalsA, decimalsB);
  const lowerPrice = tickIndexToPrice(p.tickLowerIndex, decimalsA, decimalsB);
  const upperPrice = tickIndexToPrice(p.tickUpperIndex, decimalsA, decimalsB);
  const status = positionStatus(pool.sqrtPrice, p.tickLowerIndex, p.tickUpperIndex);
  const ratio = positionRatio(pool.sqrtPrice, p.tickLowerIndex, p.tickUpperIndex);

  const decQuote =
    p.liquidity > 0n
      ? decreaseLiquidityQuote(
          p.liquidity,
          50,
          pool.sqrtPrice,
          p.tickLowerIndex,
          p.tickUpperIndex
        )
      : { tokenEstA: 0n, tokenEstB: 0n };

  const principalSol = Number(decQuote.tokenEstA) / 10 ** decimalsA;
  const principalUsdc = Number(decQuote.tokenEstB) / 10 ** decimalsB;
  const unclaimedFeeSol = Number(p.feeOwedA) / 10 ** decimalsA;
  const unclaimedFeeUsdc = Number(p.feeOwedB) / 10 ** decimalsB;

  let distanceToRangePct = 0;
  if (spotPrice < lowerPrice) {
    distanceToRangePct = ((spotPrice - lowerPrice) / lowerPrice) * 100;
  } else if (spotPrice > upperPrice) {
    distanceToRangePct = ((spotPrice - upperPrice) / upperPrice) * 100;
  }

  return {
    source: "onchain",
    positionAddress: posPda,
    positionMint: positionMintAddress,
    whirlpoolAddress: p.whirlpool,
    pair: "SOL/USDC",
    feeRatePct: Number(((pool.feeRate / 1_000_000) * 100).toFixed(4)),
    tickSpacing: pool.tickSpacing,
    status,
    spotPrice: Number(spotPrice.toFixed(4)),
    tickCurrentIndex: pool.tickCurrentIndex,
    tickLowerIndex: p.tickLowerIndex,
    tickUpperIndex: p.tickUpperIndex,
    lowerPrice: Number(lowerPrice.toFixed(4)),
    upperPrice: Number(upperPrice.toFixed(4)),
    rangeWidthPct: Number(
      (((upperPrice - lowerPrice) / lowerPrice) * 100).toFixed(2)
    ),
    distanceToRangePct: Number(distanceToRangePct.toFixed(2)),
    ratioSolPct: Number((ratio.ratioA * 100).toFixed(2)),
    ratioUsdcPct: Number((ratio.ratioB * 100).toFixed(2)),
    liquidity: p.liquidity.toString(),
    principalSol: Number(principalSol.toFixed(6)),
    principalUsdc: Number(principalUsdc.toFixed(4)),
    principalValueUsd: Number(
      (principalSol * spotPrice + principalUsdc).toFixed(2)
    ),
    unclaimedFeeSol: Number(unclaimedFeeSol.toFixed(6)),
    unclaimedFeeUsdc: Number(unclaimedFeeUsdc.toFixed(4)),
    unclaimedFeesUsd: Number(
      (unclaimedFeeSol * spotPrice + unclaimedFeeUsdc).toFixed(2)
    ),
    unclaimedRewardsCount: 0,
  };
}
