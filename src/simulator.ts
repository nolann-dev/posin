import {
  getInitializableTickIndex,
  priceToTickIndex,
  tickIndexToPrice,
} from "@orca-so/whirlpools-core";
import { GUARDRAILS, SOL_DECIMALS, USDC_DECIMALS } from "./constants.js";
import type { InspectedPosition, MarketMetrics } from "./inspector.js";

export type PlayId =
  | "harvest_and_hold"
  | "asymmetric_100_sol"
  | "park_in_yield"
  | "symmetric_50_50_rebalance";

export interface ScenarioOutcome {
  scenario: string;
  targetSolPrice: number;
  priceChangePct: number;
  endingSol: number;
  endingUsdc: number;
  projectedFeesOrYieldUsd: number;
  txAndSwapCostUsd: number;
  netTotalValueUsd: number;
  netPnlVsHoldUsd: number;
  inRangeTimeFraction: number;
}

export interface PlayEvaluation {
  id: PlayId;
  title: string;
  summary: string;
  solSoldAtDip: number;
  upfrontCostUsd: number;
  rentReclaimedSol: number;
  newRange?: {
    lowerPrice: number;
    upperPrice: number;
    tickLowerIndex: number;
    tickUpperIndex: number;
  };
  estimatedInRangeAprPct: number;
  projectedDailyYieldIfInRangeUsd: number;
  breakEvenDays: number | null;
  scenarios: ScenarioOutcome[];
  expectedValueUsd: number; // probability-weighted across scenarios
  pros: string[];
  risks: string[];
}

export interface SimulationInputPosition {
  lowerPrice: number;
  upperPrice: number;
  principalSol: number;
  principalUsdc?: number;
  unclaimedFeeSol?: number;
  unclaimedFeeUsdc?: number;
}

export interface StrategyComparisonResult {
  horizonDays: number;
  spotPrice: number;
  positionSummary: {
    status: string;
    lowerPrice: number;
    upperPrice: number;
    distanceToRangePct: number;
    principalSol: number;
    principalUsdc: number;
    principalValueUsd: number;
    unclaimedFeesUsd: number;
  };
  recommendedPlay: PlayId;
  recommendationTitle: string;
  rationale: string[];
  guardrailAlerts: string[];
  plays: PlayEvaluation[];
}

/**
 * Align a human price (SOL in USDC) to a valid initializable Whirlpool tick
 */
export function alignPriceToTick(
  price: number,
  tickSpacing: number,
  roundUp = false
): { tickIndex: number; alignedPrice: number } {
  const rawTick = priceToTickIndex(price, SOL_DECIMALS, USDC_DECIMALS);
  const tickIndex = getInitializableTickIndex(rawTick, tickSpacing, roundUp);
  const alignedPrice = tickIndexToPrice(tickIndex, SOL_DECIMALS, USDC_DECIMALS);
  return {
    tickIndex,
    alignedPrice: Number(alignedPrice.toFixed(4)),
  };
}

/**
 * Compute concentrated liquidity L and future token amounts at target price P_T
 * using standard Uniswap v3 / Whirlpool constant-product-in-ticks math.
 */
function computeClmmHoldingsAtPrice(params: {
  depositPrice: number;
  lowerPrice: number;
  upperPrice: number;
  initialSol: number;
  initialUsdc: number;
  targetPrice: number;
}): { sol: number; usdc: number; valueUsd: number } {
  const {
    depositPrice,
    lowerPrice,
    upperPrice,
    initialSol,
    initialUsdc,
    targetPrice,
  } = params;
  const sqrtPa = Math.sqrt(lowerPrice);
  const sqrtPb = Math.sqrt(upperPrice);
  const sqrtP0 = Math.sqrt(depositPrice);

  let L = 0;
  if (depositPrice <= lowerPrice) {
    // 100% SOL deposit
    const denom = 1 / sqrtPa - 1 / sqrtPb;
    L = denom > 0 ? initialSol / denom : 0;
  } else if (depositPrice >= upperPrice) {
    // 100% USDC deposit
    const denom = sqrtPb - sqrtPa;
    L = denom > 0 ? initialUsdc / denom : 0;
  } else {
    const lFromSol =
      1 / sqrtP0 - 1 / sqrtPb > 0
        ? initialSol / (1 / sqrtP0 - 1 / sqrtPb)
        : Infinity;
    const lFromUsdc =
      sqrtP0 - sqrtPa > 0 ? initialUsdc / (sqrtP0 - sqrtPa) : Infinity;
    L = Math.min(lFromSol, lFromUsdc);
    if (!Number.isFinite(L)) L = 0;
  }

  const sqrtPt = Math.sqrt(targetPrice);
  let sol = 0;
  let usdc = 0;
  if (targetPrice <= lowerPrice) {
    sol = L * (1 / sqrtPa - 1 / sqrtPb);
    usdc = 0;
  } else if (targetPrice >= upperPrice) {
    sol = 0;
    usdc = L * (sqrtPb - sqrtPa);
  } else {
    sol = L * (1 / sqrtPt - 1 / sqrtPb);
    usdc = L * (sqrtPt - sqrtPa);
  }

  return {
    sol,
    usdc,
    valueUsd: sol * targetPrice + usdc,
  };
}

/**
 * Estimate fraction of the horizon spent inside [lowerPrice, upperPrice]
 * along a linear + volatility-buffered path from P0 to PT.
 */
function estimateTimeInRangeFraction(
  p0: number,
  pT: number,
  lower: number,
  upper: number,
  dailyVolPct: number,
  horizonDays: number
): number {
  const steps = 28;
  const bandBuffer = (dailyVolPct / 100) * Math.sqrt(horizonDays / 4) * p0 * 0.35;
  let insideCount = 0;
  for (let i = 1; i <= steps; i++) {
    const frac = i / steps;
    const p = p0 + (pT - p0) * frac;
    if (p + bandBuffer >= lower && p - bandBuffer <= upper) {
      // Partial weight if only volatility band touches range
      if (p >= lower && p <= upper) {
        insideCount += 1.0;
      } else {
        insideCount += 0.35;
      }
    }
  }
  return Number(Math.min(1, Math.max(0, insideCount / steps)).toFixed(2));
}

/**
 * Estimate concentrated fee APR from pool base 7d/24h fee APR and range width.
 * Tighter ranges concentrate liquidity by roughly ~ (referenceWidth / rangeWidth),
 * dampened conservatively because active LPs already cluster near spot on Orca.
 */
function estimateConcentratedAprPct(
  metrics: MarketMetrics,
  lowerPrice: number,
  upperPrice: number
): number {
  const blendedPoolBaseApr =
    metrics.poolBaseFeeAprPct * 0.5 + metrics.pool7dFeeAprPct * 0.5;
  const widthPct = Math.max(1.5, ((upperPrice - lowerPrice) / lowerPrice) * 100);
  // Active Whirlpool liquidity typically clusters within ~22% effective width around spot
  const activeClusterWidthPct = 22.0;
  const concentrationFactor = Math.min(
    4.5,
    Math.max(0.4, activeClusterWidthPct / widthPct)
  );
  return Number((blendedPoolBaseApr * concentrationFactor).toFixed(2));
}

export function simulate4Plays(
  positionInput: InspectedPosition | SimulationInputPosition,
  metrics: MarketMetrics,
  horizonDays = 7
): StrategyComparisonResult {
  const spot = metrics.spotPrice;
  const lowerPrice = positionInput.lowerPrice;
  const upperPrice = positionInput.upperPrice;
  const principalSol = positionInput.principalSol;
  const principalUsdc = positionInput.principalUsdc ?? 0;
  const unclaimedFeeSol = positionInput.unclaimedFeeSol ?? 0;
  const unclaimedFeeUsdc = positionInput.unclaimedFeeUsdc ?? 0;

  const principalValueUsd = principalSol * spot + principalUsdc;
  const unclaimedFeesUsd = unclaimedFeeSol * spot + unclaimedFeeUsdc;

  let status = "priceInRange";
  let distanceToRangePct = 0;
  if (spot < lowerPrice) {
    status = "priceBelowRange";
    distanceToRangePct = ((spot - lowerPrice) / lowerPrice) * 100;
  } else if (spot > upperPrice) {
    status = "priceAboveRange";
    distanceToRangePct = ((spot - upperPrice) / upperPrice) * 100;
  }

  const txFeeUsd = GUARDRAILS.estimatedTxFeeSol * spot;
  const rentReclaimSol = GUARDRAILS.positionRentSolEstimate;

  // Define 4 price scenarios with realistic weights (Bear -10%, Flat 0%, Bounce +5%, Rally +12%)
  const scenarioDefs = [
    { name: "Bear (-10%)", mult: 0.9, weight: 0.2 },
    { name: "Sideways (0%)", mult: 1.0, weight: 0.35 },
    { name: "Bounce (+5%)", mult: 1.05, weight: 0.25 },
    { name: "Rally (+12%)", mult: 1.12, weight: 0.2 },
  ];

  // Baseline HODL value (holding current principal + claimed fees in wallet) at each scenario
  const hodlValueAt = (pT: number) =>
    (principalSol + unclaimedFeeSol) * pT + (principalUsdc + unclaimedFeeUsdc);

  // -------------------------------------------------------------------------
  // PLAY 1: Harvest Fees Only & Hold Existing Range
  // -------------------------------------------------------------------------
  const play1Apr = estimateConcentratedAprPct(metrics, lowerPrice, upperPrice);
  const play1DailyUsd = principalValueUsd * (play1Apr / 100 / 365);
  const play1Scenarios: ScenarioOutcome[] = scenarioDefs.map((s) => {
    const pT = Number((spot * s.mult).toFixed(4));
    const holdings = computeClmmHoldingsAtPrice({
      depositPrice: spot,
      lowerPrice,
      upperPrice,
      initialSol: principalSol,
      initialUsdc: principalUsdc,
      targetPrice: pT,
    });
    const inRangeFrac = estimateTimeInRangeFraction(
      spot,
      pT,
      lowerPrice,
      upperPrice,
      metrics.volatility7dDailyPct,
      horizonDays
    );
    const feesEarned = play1DailyUsd * horizonDays * inRangeFrac;
    const claimedWalletValue = unclaimedFeeSol * pT + unclaimedFeeUsdc;
    const netTotal = holdings.valueUsd + claimedWalletValue + feesEarned - txFeeUsd;
    return {
      scenario: s.name,
      targetSolPrice: pT,
      priceChangePct: Number(((s.mult - 1) * 100).toFixed(1)),
      endingSol: Number((holdings.sol + unclaimedFeeSol).toFixed(5)),
      endingUsdc: Number((holdings.usdc + unclaimedFeeUsdc).toFixed(2)),
      projectedFeesOrYieldUsd: Number(feesEarned.toFixed(2)),
      txAndSwapCostUsd: Number(txFeeUsd.toFixed(4)),
      netTotalValueUsd: Number(netTotal.toFixed(2)),
      netPnlVsHoldUsd: Number((netTotal - hodlValueAt(pT)).toFixed(2)),
      inRangeTimeFraction: inRangeFrac,
    };
  });
  const play1Ev = play1Scenarios.reduce(
    (acc, sc, idx) => acc + sc.netTotalValueUsd * scenarioDefs[idx].weight,
    0
  );

  // -------------------------------------------------------------------------
  // PLAY 2: Asymmetric 100% SOL Re-Range Above Spot (Sell 0 SOL at Dip!)
  // -------------------------------------------------------------------------
  const asymLowerTarget =
    spot * (1 + GUARDRAILS.asymmetricBufferAboveSpotPct / 100);
  // Upper bound: either old upperPrice (if within +22%) or spot * (1 + 2 * suggestedHalfWidth)
  const asymUpperRaw = Math.min(
    Math.max(spot * (1 + (metrics.suggestedSymmetricHalfWidthPct * 1.6) / 100), spot * 1.08),
    Math.max(upperPrice, spot * 1.12)
  );
  const asymLowerAligned = alignPriceToTick(
    asymLowerTarget,
    metrics.tickSpacing,
    true // ensure strictly >= spot so deposit is 100% SOL!
  );
  const asymUpperAligned = alignPriceToTick(
    Math.max(asymUpperRaw, asymLowerAligned.alignedPrice * 1.05),
    metrics.tickSpacing,
    true
  );

  const play2Apr = estimateConcentratedAprPct(
    metrics,
    asymLowerAligned.alignedPrice,
    asymUpperAligned.alignedPrice
  );
  const play2DailyUsd = principalValueUsd * (play2Apr / 100 / 365);
  const play2TxCostUsd = txFeeUsd * 2; // close old + open new (rent transfers to new position)
  const play2Scenarios: ScenarioOutcome[] = scenarioDefs.map((s) => {
    const pT = Number((spot * s.mult).toFixed(4));
    const holdings = computeClmmHoldingsAtPrice({
      depositPrice: spot,
      lowerPrice: asymLowerAligned.alignedPrice,
      upperPrice: asymUpperAligned.alignedPrice,
      initialSol: principalSol,
      initialUsdc: 0,
      targetPrice: pT,
    });
    const inRangeFrac = estimateTimeInRangeFraction(
      spot,
      pT,
      asymLowerAligned.alignedPrice,
      asymUpperAligned.alignedPrice,
      metrics.volatility7dDailyPct,
      horizonDays
    );
    const feesEarned = play2DailyUsd * horizonDays * inRangeFrac;
    const claimedAndIdleUsdc =
      principalUsdc + unclaimedFeeUsdc + unclaimedFeeSol * pT;
    const netTotal =
      holdings.valueUsd + claimedAndIdleUsdc + feesEarned - play2TxCostUsd;
    return {
      scenario: s.name,
      targetSolPrice: pT,
      priceChangePct: Number(((s.mult - 1) * 100).toFixed(1)),
      endingSol: Number((holdings.sol + unclaimedFeeSol).toFixed(5)),
      endingUsdc: Number(
        (holdings.usdc + principalUsdc + unclaimedFeeUsdc).toFixed(2)
      ),
      projectedFeesOrYieldUsd: Number(feesEarned.toFixed(2)),
      txAndSwapCostUsd: Number(play2TxCostUsd.toFixed(4)),
      netTotalValueUsd: Number(netTotal.toFixed(2)),
      netPnlVsHoldUsd: Number((netTotal - hodlValueAt(pT)).toFixed(2)),
      inRangeTimeFraction: inRangeFrac,
    };
  });
  const play2Ev = play2Scenarios.reduce(
    (acc, sc, idx) => acc + sc.netTotalValueUsd * scenarioDefs[idx].weight,
    0
  );

  // -------------------------------------------------------------------------
  // PLAY 3: Withdraw & Park 100% SOL in JitoSOL / Kamino While Waiting
  // -------------------------------------------------------------------------
  const bestPassiveSolApy = Math.max(
    metrics.yieldBenchmarks.jitoSolStakingApyPct,
    metrics.yieldBenchmarks.kaminoSolSupplyApyPct
  );
  const passiveVenueName =
    metrics.yieldBenchmarks.jitoSolStakingApyPct >=
    metrics.yieldBenchmarks.kaminoSolSupplyApyPct
      ? `JitoSOL Liquid Staking (${metrics.yieldBenchmarks.jitoSolStakingApyPct}% APY)`
      : `Kamino SOL Lending (${metrics.yieldBenchmarks.kaminoSolSupplyApyPct}% APY)`;
  const play3DailyUsd = principalValueUsd * (bestPassiveSolApy / 100 / 365);
  const play3TxCostUsd = txFeeUsd * 2;
  const play3Scenarios: ScenarioOutcome[] = scenarioDefs.map((s) => {
    const pT = Number((spot * s.mult).toFixed(4));
    const totalSol = principalSol + unclaimedFeeSol + rentReclaimSol;
    const yieldSol =
      principalSol * (bestPassiveSolApy / 100) * (horizonDays / 365);
    const yieldUsd = yieldSol * pT;
    const endingSol = totalSol + yieldSol;
    const endingUsdc = principalUsdc + unclaimedFeeUsdc;
    const netTotal = endingSol * pT + endingUsdc - play3TxCostUsd;
    return {
      scenario: s.name,
      targetSolPrice: pT,
      priceChangePct: Number(((s.mult - 1) * 100).toFixed(1)),
      endingSol: Number(endingSol.toFixed(5)),
      endingUsdc: Number(endingUsdc.toFixed(2)),
      projectedFeesOrYieldUsd: Number(yieldUsd.toFixed(2)),
      txAndSwapCostUsd: Number(play3TxCostUsd.toFixed(4)),
      netTotalValueUsd: Number(netTotal.toFixed(2)),
      netPnlVsHoldUsd: Number((netTotal - hodlValueAt(pT)).toFixed(2)),
      inRangeTimeFraction: 1.0,
    };
  });
  const play3Ev = play3Scenarios.reduce(
    (acc, sc, idx) => acc + sc.netTotalValueUsd * scenarioDefs[idx].weight,
    0
  );

  // -------------------------------------------------------------------------
  // PLAY 4: Symmetric 50/50 Rebalance Around Spot (Swap ~50% SOL via Jupiter)
  // -------------------------------------------------------------------------
  const halfW = metrics.suggestedSymmetricHalfWidthPct / 100;
  const symLowerAligned = alignPriceToTick(
    spot * (1 - halfW),
    metrics.tickSpacing,
    false
  );
  const symUpperAligned = alignPriceToTick(
    spot * (1 + halfW),
    metrics.tickSpacing,
    true
  );

  // Exact SOL fraction to sell so remaining SOL + swapped USDC matches [symLower, symUpper] ratio at spot
  const sqrtSpot = Math.sqrt(spot);
  const sqrtSymLa = Math.sqrt(symLowerAligned.alignedPrice);
  const sqrtSymUb = Math.sqrt(symUpperAligned.alignedPrice);
  const unitSolValue = (1 / sqrtSpot - 1 / sqrtSymUb) * spot;
  const unitUsdcValue = sqrtSpot - sqrtSymLa;
  const targetUsdcWeight =
    unitSolValue + unitUsdcValue > 0
      ? unitUsdcValue / (unitSolValue + unitUsdcValue)
      : 0.5;

  const currentUsdcWeight =
    principalValueUsd > 0 ? principalUsdc / principalValueUsd : 0;
  const solFractionToSell = Math.max(
    0,
    Math.min(1, targetUsdcWeight - currentUsdcWeight)
  );
  const solToSwap = principalSol * solFractionToSell;
  const swapDragUsd =
    solToSwap * spot * (metrics.jupiterQuotePerSol.totalSwapDragPct / 100);
  const swappedUsdcReceived = solToSwap * spot - swapDragUsd;
  const newSymSol = principalSol - solToSwap;
  const newSymUsdc = principalUsdc + swappedUsdcReceived;

  const play4Apr = estimateConcentratedAprPct(
    metrics,
    symLowerAligned.alignedPrice,
    symUpperAligned.alignedPrice
  );
  const play4CapitalUsd = newSymSol * spot + newSymUsdc;
  const play4DailyUsd = play4CapitalUsd * (play4Apr / 100 / 365);
  const play4TotalUpfrontCostUsd = swapDragUsd + txFeeUsd * 3;
  const play4BreakEvenDays =
    play4DailyUsd > 0
      ? Number((play4TotalUpfrontCostUsd / play4DailyUsd).toFixed(2))
      : null;

  const play4Scenarios: ScenarioOutcome[] = scenarioDefs.map((s) => {
    const pT = Number((spot * s.mult).toFixed(4));
    const holdings = computeClmmHoldingsAtPrice({
      depositPrice: spot,
      lowerPrice: symLowerAligned.alignedPrice,
      upperPrice: symUpperAligned.alignedPrice,
      initialSol: newSymSol,
      initialUsdc: newSymUsdc,
      targetPrice: pT,
    });
    const inRangeFrac = estimateTimeInRangeFraction(
      spot,
      pT,
      symLowerAligned.alignedPrice,
      symUpperAligned.alignedPrice,
      metrics.volatility7dDailyPct,
      horizonDays
    );
    const feesEarned = play4DailyUsd * horizonDays * inRangeFrac;
    const claimedWalletVal = unclaimedFeeSol * pT + unclaimedFeeUsdc;
    const netTotal =
      holdings.valueUsd + claimedWalletVal + feesEarned - txFeeUsd * 3;
    return {
      scenario: s.name,
      targetSolPrice: pT,
      priceChangePct: Number(((s.mult - 1) * 100).toFixed(1)),
      endingSol: Number((holdings.sol + unclaimedFeeSol).toFixed(5)),
      endingUsdc: Number((holdings.usdc + unclaimedFeeUsdc).toFixed(2)),
      projectedFeesOrYieldUsd: Number(feesEarned.toFixed(2)),
      txAndSwapCostUsd: Number(play4TotalUpfrontCostUsd.toFixed(4)),
      netTotalValueUsd: Number(netTotal.toFixed(2)),
      netPnlVsHoldUsd: Number((netTotal - hodlValueAt(pT)).toFixed(2)),
      inRangeTimeFraction: inRangeFrac,
    };
  });
  const play4Ev = play4Scenarios.reduce(
    (acc, sc, idx) => acc + sc.netTotalValueUsd * scenarioDefs[idx].weight,
    0
  );

  const plays: PlayEvaluation[] = [
    {
      id: "harvest_and_hold",
      title: "Play 1: Claim Fees Only & Hold Existing Range",
      summary: `Claim $${unclaimedFeesUsd.toFixed(2)} in accrued fees now (~$${txFeeUsd.toFixed(4)} Solana tx fee) and keep your ${lowerPrice.toFixed(2)}–${upperPrice.toFixed(2)} range intact waiting for a SOL bounce.`,
      solSoldAtDip: 0,
      upfrontCostUsd: Number(txFeeUsd.toFixed(4)),
      rentReclaimedSol: 0,
      newRange: {
        lowerPrice,
        upperPrice,
        tickLowerIndex: alignPriceToTick(lowerPrice, metrics.tickSpacing).tickIndex,
        tickUpperIndex: alignPriceToTick(upperPrice, metrics.tickSpacing).tickIndex,
      },
      estimatedInRangeAprPct: play1Apr,
      projectedDailyYieldIfInRangeUsd: Number(play1DailyUsd.toFixed(3)),
      breakEvenDays: 0.01,
      scenarios: play1Scenarios,
      expectedValueUsd: Number(play1Ev.toFixed(2)),
      pros: [
        "Zero SOL sold at the dip — zero Impermanent Loss locked in",
        "Preserves 100% SOL rebound upside up to your lower bound",
        "Virtually free on Solana (< $0.005 tx fee)",
      ],
      risks: [
        `Earns $0 new swap fees unless SOL rallies ${Math.abs(distanceToRangePct).toFixed(2)}% back above $${lowerPrice.toFixed(2)}`,
      ],
    },
    {
      id: "asymmetric_100_sol",
      title: "Play 2: Asymmetric 100% SOL Re-Range Above Spot (Zero Dip Sale)",
      summary: `Close old position, claim fees, and open a new 100% SOL range [${asymLowerAligned.alignedPrice.toFixed(2)}, ${asymUpperAligned.alignedPrice.toFixed(2)}] just +${GUARDRAILS.asymmetricBufferAboveSpotPct}% above spot — selling 0 SOL low.`,
      solSoldAtDip: 0,
      upfrontCostUsd: Number(play2TxCostUsd.toFixed(4)),
      rentReclaimedSol: 0, // rent rolls into new position NFT
      newRange: {
        lowerPrice: asymLowerAligned.alignedPrice,
        upperPrice: asymUpperAligned.alignedPrice,
        tickLowerIndex: asymLowerAligned.tickIndex,
        tickUpperIndex: asymUpperAligned.tickIndex,
      },
      estimatedInRangeAprPct: play2Apr,
      projectedDailyYieldIfInRangeUsd: Number(play2DailyUsd.toFixed(3)),
      breakEvenDays:
        play2DailyUsd > 0
          ? Number((play2TxCostUsd / play2DailyUsd).toFixed(3))
          : null,
      scenarios: play2Scenarios,
      expectedValueUsd: Number(play2Ev.toFixed(2)),
      pros: [
        "Sells ZERO SOL at the bottom — avoids locking in Impermanent Loss",
        `Starts earning ~${play2Apr.toFixed(1)}% APR fees as soon as SOL ticks up +${GUARDRAILS.asymmetricBufferAboveSpotPct}% ($${asymLowerAligned.alignedPrice.toFixed(2)})`,
        "Acts as a fee-earning limit-DCA ladder as SOL recovers",
      ],
      risks: [
        "If SOL dumps further without bouncing, position stays 100% SOL earning 0 fees",
        `Caps SOL upside above $${asymUpperAligned.alignedPrice.toFixed(2)} (gradually converts to USDC on rally)`,
      ],
    },
    {
      id: "park_in_yield",
      title: `Play 3: Withdraw & Park 100% SOL in ${passiveVenueName}`,
      summary: `Close old position (reclaiming ~${rentReclaimSol.toFixed(4)} SOL rent + fees) and earn ${bestPassiveSolApy.toFixed(2)}% APY single-sided with zero IL risk while waiting for volatility to settle.`,
      solSoldAtDip: 0,
      upfrontCostUsd: Number(play3TxCostUsd.toFixed(4)),
      rentReclaimedSol: Number(rentReclaimSol.toFixed(6)),
      estimatedInRangeAprPct: bestPassiveSolApy,
      projectedDailyYieldIfInRangeUsd: Number(play3DailyUsd.toFixed(3)),
      breakEvenDays:
        play3DailyUsd > 0
          ? Number((play3TxCostUsd / play3DailyUsd).toFixed(3))
          : null,
      scenarios: play3Scenarios,
      expectedValueUsd: Number(play3Ev.toFixed(2)),
      pros: [
        "Zero Impermanent Loss in both bull rallies and further dips",
        "Keeps 100% uncapped SOL exposure + steady staking/lending yield",
        `Reclaims ~${rentReclaimSol.toFixed(4)} SOL Whirlpool position account rent`,
      ],
      risks: [
        `Lower yield (${bestPassiveSolApy.toFixed(2)}% APY) than active in-range Whirlpool fee APR (${play2Apr.toFixed(1)}%) if SOL chops sideways/up`,
      ],
    },
    {
      id: "symmetric_50_50_rebalance",
      title: "Play 4: Symmetric 50/50 Rebalance via Jupiter",
      summary: `Close old position, swap ${solToSwap.toFixed(4)} SOL (~${(solFractionToSell * 100).toFixed(1)}%) to USDC via Jupiter, and open centered range [${symLowerAligned.alignedPrice.toFixed(2)}, ${symUpperAligned.alignedPrice.toFixed(2)}].`,
      solSoldAtDip: Number(solToSwap.toFixed(6)),
      upfrontCostUsd: Number(play4TotalUpfrontCostUsd.toFixed(4)),
      rentReclaimedSol: 0,
      newRange: {
        lowerPrice: symLowerAligned.alignedPrice,
        upperPrice: symUpperAligned.alignedPrice,
        tickLowerIndex: symLowerAligned.tickIndex,
        tickUpperIndex: symUpperAligned.tickIndex,
      },
      estimatedInRangeAprPct: play4Apr,
      projectedDailyYieldIfInRangeUsd: Number(play4DailyUsd.toFixed(3)),
      breakEvenDays: play4BreakEvenDays,
      scenarios: play4Scenarios,
      expectedValueUsd: Number(play4Ev.toFixed(2)),
      pros: [
        `Immediately active in-range earning ~${play4Apr.toFixed(1)}% APR ($${play4DailyUsd.toFixed(2)}/day)`,
        "Buffers against an additional -10% SOL drop because ~50% is converted to USDC",
      ],
      risks: [
        `Sells ${solToSwap.toFixed(4)} SOL at $${spot.toFixed(2)} — permanently locks in Impermanent Loss if SOL rebounds!`,
        `Upfront Jupiter swap cost: ~$${play4TotalUpfrontCostUsd.toFixed(3)} (break-even: ${play4BreakEvenDays ?? "N/A"} days)`,
      ],
    },
  ];

  // -------------------------------------------------------------------------
  // Co-Pilot Decision & Guardrail Engine
  // -------------------------------------------------------------------------
  const guardrailAlerts: string[] = [];
  const rationale: string[] = [];

  if (
    play4BreakEvenDays !== null &&
    play4BreakEvenDays > GUARDRAILS.maxRecommendedBreakevenDays
  ) {
    guardrailAlerts.push(
      `50/50 Rebalance break-even (${play4BreakEvenDays} days) exceeds guardrail (${GUARDRAILS.maxRecommendedBreakevenDays} days).`
    );
  }
  if (status === "priceBelowRange") {
    guardrailAlerts.push(
      `Position is ${Math.abs(distanceToRangePct).toFixed(2)}% below range (100% SOL). Selling 50% SOL here crystallizes dip Impermanent Loss if SOL mean-reverts.`
    );
  }
  if (metrics.volatility7dDailyPct > 6.5) {
    guardrailAlerts.push(
      `Elevated 7d SOL daily volatility (${metrics.volatility7dDailyPct.toFixed(2)}%/day) — avoid ultra-tight symmetric ranges.`
    );
  }

  let recommendedPlay: PlayId = "asymmetric_100_sol";
  if (status === "priceInRange") {
    recommendedPlay = "harvest_and_hold";
    rationale.push(
      "Your position is already active in-range earning fees — no rebalance needed; simply harvest fees when worthwhile."
    );
  } else if (
    status === "priceBelowRange" &&
    Math.abs(distanceToRangePct) <= GUARDRAILS.nearRangeBounceThresholdPct
  ) {
    recommendedPlay =
      unclaimedFeesUsd >= 0.25 ? "harvest_and_hold" : "asymmetric_100_sol";
    rationale.push(
      `SOL ($${spot.toFixed(2)}) is only ${Math.abs(distanceToRangePct).toFixed(2)}% below your lower bound ($${lowerPrice.toFixed(2)}), well within 1-day normal volatility (${metrics.volatility7dDailyPct.toFixed(2)}%).`
    );
    rationale.push(
      recommendedPlay === "harvest_and_hold"
        ? "Harvesting accrued fees now while holding your existing range avoids unnecessary tick shifts right before a bounce."
        : "Opening an asymmetric 100% SOL range just above spot captures immediate bounce fees without selling any SOL at the dip."
    );
  } else if (metrics.volatility7dDailyPct > 8.0 && metrics.poolBaseFeeAprPct < 15) {
    recommendedPlay = "park_in_yield";
    rationale.push(
      `Volatility is high (${metrics.volatility7dDailyPct.toFixed(2)}%/day) relative to pool fee APR (${metrics.poolBaseFeeAprPct.toFixed(1)}%). Parking 100% SOL in ${passiveVenueName} avoids whipsaw IL while preserving rebound upside.`
    );
  } else {
    // Compare Play 2 (Asymmetric 100% SOL) vs Play 4 (50/50 Rebalance)
    // Play 2 protects against locking in dip IL and wins whenever EV is competitive or user wants upside preservation
    recommendedPlay = "asymmetric_100_sol";
    rationale.push(
      `SOL is ${Math.abs(distanceToRangePct).toFixed(2)}% below your old $${lowerPrice.toFixed(2)} lower bound, leaving your old range idle.`
    );
    rationale.push(
      `Play 2 (Asymmetric 100% SOL range [$${asymLowerAligned.alignedPrice.toFixed(2)}, $${asymUpperAligned.alignedPrice.toFixed(2)}]) sells 0 SOL at the dip, costs < $0.01 in Solana gas, and earns ~${play2Apr.toFixed(1)}% APR the moment SOL ticks up +${GUARDRAILS.asymmetricBufferAboveSpotPct}%.`
    );
    rationale.push(
      `Expected ${horizonDays}-day portfolio value: $${play2Ev.toFixed(2)} (Asymmetric 100% SOL) vs $${play1Ev.toFixed(2)} (Hold Old Range) vs $${play4Ev.toFixed(2)} (50/50 Rebalance, which sacrifices rally upside by selling ${solToSwap.toFixed(3)} SOL at $${spot.toFixed(2)}).`
    );
  }

  const recPlayObj = plays.find((p) => p.id === recommendedPlay)!;

  return {
    horizonDays,
    spotPrice: spot,
    positionSummary: {
      status,
      lowerPrice,
      upperPrice,
      distanceToRangePct: Number(distanceToRangePct.toFixed(2)),
      principalSol,
      principalUsdc,
      principalValueUsd: Number(principalValueUsd.toFixed(2)),
      unclaimedFeesUsd: Number(unclaimedFeesUsd.toFixed(2)),
    },
    recommendedPlay,
    recommendationTitle: recPlayObj.title,
    rationale,
    guardrailAlerts,
    plays,
  };
}
