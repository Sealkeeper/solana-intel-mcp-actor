/**
 * Solana Onchain Risk & Perp-Edge Intelligence Engine (Zero-Bloat Node 22 ESM)
 *
 * Four live-data, zero-hallucination quantitative intelligence tools:
 *   1. scanSolanaTokenRisk       - CoinGecko Onchain DEX metrics + 7-factor continuous Rug-Risk score (0-100)
 *   2. auditSplMintAuthorities   - Solana Mainnet-Beta getAccountInfo(jsonParsed) Mint/Freeze/Supply/Holder audit
 *   3. scanCoingeckoLongtailPools - Live Solana trending/new pool scanner with Liquidity Gini & danger filtering
 *   4. analyzePerpPmammHedge     - Hyperliquid live mark/funding + perp liquidation vs pm-AMM binary hedge math
 *
 * Zero external runtime dependencies (Node.js 22 native fetch + AbortController).
 */

const REQUEST_TIMEOUT_MS = 10_000;

const DEFAULT_SOLANA_RPCS = [
  "https://api.mainnet-beta.solana.com",
  "https://solana-rpc.publicnode.com",
];

const HYPERLIQUID_INFO_URL = "https://api.hyperliquid.xyz/info";

const COINGECKO_SIMPLE_IDS = {
  SOL: "solana",
  BTC: "bitcoin",
  ETH: "ethereum",
  JUP: "jupiter-exchange-solana",
  BONK: "bonk",
  WIF: "dogwifcoin",
};

const DEFAULT_IV_PCT = {
  SOL: 78,
  BTC: 55,
  ETH: 68,
  JUP: 95,
  BONK: 115,
  WIF: 120,
};

const BASE58_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// --- Pure numeric & statistical helpers --------------------------------------------------------

export function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function firstNumber(...values) {
  for (const v of values) {
    if (v === undefined || v === null || v === "") continue;
    const parsed = Number(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function firstString(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && String(v).trim()) {
      return String(v).trim();
    }
  }
  return "";
}

function hoursSince(dateValue, fallbackAgeHours = 72) {
  if (!dateValue) return fallbackAgeHours;
  const ts = Date.parse(dateValue);
  if (!Number.isFinite(ts)) return fallbackAgeHours;
  return Math.max(0.25, (Date.now() - ts) / 3_600_000);
}

/**
 * Compute Gini coefficient G in [0, 1] for non-negative numerical distribution.
 * 0 = uniform liquidity across pools; -> 1 = extreme concentration in one pool.
 */
export function computeGiniCoefficient(values) {
  const clean = (values || []).map((v) => Math.max(0, Number(v) || 0)).sort((a, b) => a - b);
  const n = clean.length;
  if (n <= 1) return 0;
  const sum = clean.reduce((acc, v) => acc + v, 0);
  if (sum <= 0) return 0;
  let weighted = 0;
  for (let i = 0; i < n; i++) {
    weighted += (2 * (i + 1) - n - 1) * clean[i];
  }
  return Number(clamp(weighted / (n * sum), 0, 1).toFixed(4));
}

// --- Pure-JS pm-AMM Gaussian & Black-Scholes Digital Math --------------------------------------

export function phi(z) {
  return Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
}

export function capitalPhi(z) {
  if (z < -8) return 0;
  if (z > 8) return 1;
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const erf = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

export function phiInv(p) {
  if (p <= 1e-4) return -3.7;
  if (p >= 0.9999) return 3.7;
  if (p === 0.5) return 0;
  const a = [
    -39.69683028665376,
    220.9460984245205,
    -275.9285104469687,
    138.357751867269,
    -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406,
    161.5858368580409,
    -155.6989798598866,
    66.80131188771972,
    -13.28068155288572,
  ];
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

export function priceFromReserves(reserveYes, reserveNo, lEff) {
  if (lEff <= 0) return 0.5;
  return capitalPhi((reserveNo - reserveYes) / lEff);
}

export function poolValue(price, lEff) {
  return lEff * phi(phiInv(clamp(price, 0.0001, 0.9999)));
}

function findXFromY(yTarget, lEff) {
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    const yMid = lEff * (mid * capitalPhi(mid) + phi(mid));
    if (yMid < yTarget) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  return lEff * (u * capitalPhi(u) + phi(u) - u);
}

function findYFromX(xTarget, lEff) {
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    const xMid = lEff * (mid * capitalPhi(mid) + phi(mid) - mid);
    if (xMid > xTarget) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  return lEff * (u * capitalPhi(u) + phi(u));
}

export function estimatePmAmmSwapOutput({
  reserveYes,
  reserveNo,
  lEff,
  amountUsdc,
  side = "yes",
  feeRate = 0.02,
}) {
  if (lEff <= 0 || amountUsdc <= 0) {
    return {
      grossInputUsdc: amountUsdc,
      feeUsdc: 0,
      netInputUsdc: 0,
      estimatedTokens: 0,
      priceBefore: 0.5,
      priceAfter: 0.5,
      priceImpactPct: 0,
    };
  }
  const feeUsdc = amountUsdc * feeRate;
  const netInputUsdc = amountUsdc * (1 - feeRate);
  const priceBefore = priceFromReserves(reserveYes, reserveNo, lEff);
  const safeImpact = (after) => (priceBefore > 0 ? (Math.abs(after - priceBefore) / priceBefore) * 100 : 0);

  if (side === "yes") {
    const yNew = reserveNo + netInputUsdc;
    const xNew = findXFromY(yNew, lEff);
    const output = Math.max(0, netInputUsdc + (reserveYes - xNew));
    const priceAfter = priceFromReserves(xNew, yNew, lEff);
    return {
      grossInputUsdc: amountUsdc,
      feeUsdc: Number(feeUsdc.toFixed(4)),
      netInputUsdc: Number(netInputUsdc.toFixed(4)),
      estimatedTokens: Number(output.toFixed(4)),
      priceBefore: Number(priceBefore.toFixed(4)),
      priceAfter: Number(priceAfter.toFixed(4)),
      priceImpactPct: Number(safeImpact(priceAfter).toFixed(3)),
    };
  }

  const xNew = reserveYes + netInputUsdc;
  const yNew = findYFromX(xNew, lEff);
  const output = Math.max(0, netInputUsdc + (reserveNo - yNew));
  const priceAfter = priceFromReserves(xNew, yNew, lEff);
  return {
    grossInputUsdc: amountUsdc,
    feeUsdc: Number(feeUsdc.toFixed(4)),
    netInputUsdc: Number(netInputUsdc.toFixed(4)),
    estimatedTokens: Number(output.toFixed(4)),
    priceBefore: Number(priceBefore.toFixed(4)),
    priceAfter: Number(priceAfter.toFixed(4)),
    priceImpactPct: Number(safeImpact(priceAfter).toFixed(3)),
  };
}

export function computeDigitalOptionGreeks({
  spotPrice,
  strikePrice,
  timeRemainingSecs,
  annualVolPct,
  fundingAprPct,
  marketYesPrice,
}) {
  if (spotPrice <= 0 || strikePrice <= 0) {
    return {
      fairProbability: 0.5,
      d2: 0,
      deltaPerDollar: 0,
      gammaPerDollarSq: 0,
      thetaPerDay: 0,
      edgeBps: 0,
    };
  }
  const tau = Math.max(timeRemainingSecs, 60) / (365 * 86_400);
  const sigma = Math.max(annualVolPct / 100, 0.05);
  const mu = -(fundingAprPct / 100) * 0.25;
  const sqrtTau = Math.sqrt(tau);

  const d2 = (Math.log(spotPrice / strikePrice) + (mu - 0.5 * sigma * sigma) * tau) / (sigma * sqrtTau);
  const fairProbability = clamp(capitalPhi(d2), 0.005, 0.995);
  const pdf = phi(d2);
  const denom = spotPrice * sigma * sqrtTau;
  const deltaPerDollar = denom > 0 ? pdf / denom : 0;
  const gammaPerDollarSq =
    spotPrice > 0 && sigma > 0 && tau > 0
      ? (-pdf * (d2 + sigma * sqrtTau)) / (spotPrice * spotPrice * sigma * sigma * tau)
      : 0;

  const tauNext = Math.max(tau - 1 / 365, 1e-6);
  const d2Next =
    (Math.log(spotPrice / strikePrice) + (mu - 0.5 * sigma * sigma) * tauNext) /
    (sigma * Math.sqrt(tauNext));
  const thetaPerDay = capitalPhi(d2Next) - fairProbability;

  return {
    fairProbability: Number(fairProbability.toFixed(4)),
    d2: Number(d2.toFixed(4)),
    deltaPerDollar: Number(deltaPerDollar.toFixed(6)),
    gammaPerDollarSq: Number(gammaPerDollarSq.toFixed(6)),
    thetaPerDay: Number(thetaPerDay.toFixed(5)),
    edgeBps: Math.round((fairProbability - (marketYesPrice ?? fairProbability)) * 10_000),
  };
}

// --- Network fetch helpers with AbortController timeouts ---------------------------------------

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText} from ${new URL(url).hostname}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function getCoinGeckoConfig(overrideApiKey) {
  const apiKey = firstString(overrideApiKey, process.env.COINGECKO_API_KEY);
  return {
    baseUrl: apiKey ? "https://pro-api.coingecko.com/api/v3/onchain" : "https://api.geckoterminal.com/api/v2",
    headers: {
      accept: "application/json",
      "user-agent": "apify-solana-intel-mcp/1.0",
      ...(apiKey ? { "x-cg-pro-api-key": apiKey } : {}),
    },
    isPro: Boolean(apiKey),
  };
}

async function fetchCoinGeckoOnchain(path, query = {}, overrideApiKey = "") {
  const cfg = getCoinGeckoConfig(overrideApiKey);
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${cfg.baseUrl}${normalizedPath}`);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const json = await fetchJsonWithTimeout(url.toString(), { method: "GET", headers: cfg.headers });
  return { payload: json, dataSource: cfg.isPro ? "live_coingecko_pro" : "live_geckoterminal_v2" };
}

function unwrapPools(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (payload?.data && typeof payload.data === "object" && payload.data.attributes) {
    return [payload.data];
  }
  if (Array.isArray(payload?.pools)) return payload.pools;
  return [];
}

export function normalizePool(raw) {
  const attr = raw?.attributes || raw || {};
  const rel = raw?.relationships || {};

  const poolAddress = firstString(
    attr.address,
    attr.pool_address,
    raw?.address,
    raw?.id?.startsWith("solana_") ? raw.id.slice(7) : "",
    raw?.id
  );
  const tx24 = attr.transactions?.h24 || attr.transactions?.["24h"] || {};
  const tx1h = attr.transactions?.h1 || attr.transactions?.["1h"] || {};
  const vol = attr.volume_usd || attr.volume || {};
  const ch = attr.price_change_percentage || attr.price_change || {};

  const buys24h = firstNumber(tx24.buys, tx24.buy, attr.buys24h, attr.buys_24h);
  const sells24h = firstNumber(tx24.sells, tx24.sell, attr.sells24h, attr.sells_24h);

  const name = firstString(
    attr.name,
    attr.pool_name,
    `${attr.baseTokenSymbol || attr.base_token_symbol || "UNKNOWN"} / ${
      attr.quoteTokenSymbol || attr.quote_token_symbol || "SOL"
    }`
  );
  const nameParts = name.split("/").map((s) => s.trim());

  const ageHours =
    Number.isFinite(Number(attr.ageHours)) && Number(attr.ageHours) > 0
      ? Number(attr.ageHours)
      : hoursSince(firstString(attr.pool_created_at, attr.created_at, attr.createdAt), 72);

  return {
    id: firstString(raw?.id, `solana_${poolAddress}`),
    address: poolAddress,
    name,
    dex: firstString(rel.dex?.data?.id, attr.dex_name, attr.dex, "solana-dex").toUpperCase(),
    network: firstString(attr.network, "solana").toLowerCase(),
    baseTokenAddress: firstString(
      rel.base_token?.data?.id?.replace(/^solana_/, ""),
      attr.baseTokenAddress,
      attr.base_token_address
    ),
    quoteTokenAddress: firstString(
      rel.quote_token?.data?.id?.replace(/^solana_/, ""),
      attr.quoteTokenAddress,
      attr.quote_token_address
    ),
    baseTokenSymbol: firstString(attr.baseTokenSymbol, attr.base_token_symbol, nameParts[0], "UNKNOWN"),
    quoteTokenSymbol: firstString(
      attr.quoteTokenSymbol,
      attr.quote_token_symbol,
      nameParts[1]?.split(" ")[0],
      "SOL"
    ),
    priceUsd: firstNumber(attr.base_token_price_usd, attr.priceUsd, attr.price_usd, attr.token_price_usd),
    liquidityUsd: firstNumber(attr.reserve_in_usd, attr.liquidityUsd, attr.liquidity_usd, attr.reserve_usd),
    volume24hUsd: firstNumber(vol.h24, vol["24h"], attr.volume24hUsd, attr.volume_24h_usd),
    fdvUsd: firstNumber(attr.fdv_usd, attr.fdvUsd, attr.market_cap_usd, attr.marketCapUsd),
    priceChange1h: firstNumber(ch.h1, ch["1h"], attr.priceChange1h, attr.price_change_1h),
    priceChange24h: firstNumber(ch.h24, ch["24h"], attr.priceChange24h, attr.price_change_24h),
    buys24h,
    sells24h,
    buys1h: firstNumber(tx1h.buys, attr.buys1h),
    sells1h: firstNumber(tx1h.sells, attr.sells1h),
    createdAt: firstString(attr.pool_created_at, attr.created_at, attr.createdAt),
    ageHours: Number(ageHours.toFixed(2)),
  };
}

// --- 7-Factor Continuous Rug-Risk Scoring Engine -----------------------------------------------

export function scorePoolSevenFactors(rawPool, onchainAudit = null) {
  const p =
    rawPool?.ageHours !== undefined && rawPool?.liquidityUsd !== undefined
      ? rawPool
      : normalizePool(rawPool);

  const liq = Math.max(0, Number(p.liquidityUsd) || 0);
  const vol = Math.max(0, Number(p.volume24hUsd) || 0);
  const fdv = Math.max(0, Number(p.fdvUsd) || 0);
  const buys = Math.max(0, Number(p.buys24h) || 0);
  const sells = Math.max(0, Number(p.sells24h) || 0);
  const totalTrades = buys + sells;
  const buyRatio = totalTrades > 0 ? buys / totalTrades : 0.5;
  const buySellRatio = sells > 0 ? buys / sells : buys > 0 ? 10 : 1;
  const volToLiq = liq > 0 ? vol / liq : 99;
  const fdvToLiq = liq > 0 && fdv > 0 ? fdv / liq : 0;
  const ageHours = Math.max(0.25, Number(p.ageHours) || 24);
  const ch1 = Number(p.priceChange1h) || 0;
  const ch24 = Number(p.priceChange24h) || 0;

  const flags = [];
  const positives = [];

  // Factor 1: Liquidity Depth Risk (0 - 26)
  const liquidityDepthRisk =
    liq <= 0
      ? 26
      : clamp(
          26 *
            (1 -
              (Math.log10(Math.max(liq, 2000)) - Math.log10(2000)) /
                (Math.log10(2_500_000) - Math.log10(2000))),
          0,
          26
        );
  if (liq < 10_000) flags.push(`Ultra-thin liquidity ($${Math.round(liq).toLocaleString()}): extreme slippage & rug hazard`);
  else if (liq < 50_000) flags.push(`Shallow liquidity ($${Math.round(liq).toLocaleString()}): single-whale exit risk`);
  else if (liq >= 250_000) positives.push(`Deep liquidity ($${(liq / 1000).toFixed(0)}K) supports controlled execution`);

  // Factor 2: Pool Maturity Risk (0 - 16)
  const poolMaturityRisk = clamp(
    16 *
      (1 -
        (Math.log10(Math.max(ageHours, 0.5)) - Math.log10(0.5)) /
          (Math.log10(4320) - Math.log10(0.5))),
    0,
    16
  );
  if (ageHours < 12) flags.push(`Fresh launch (${ageHours.toFixed(1)}h old): elevated early rug window`);
  else if (ageHours < 72) flags.push(`Young pool (${ageHours.toFixed(0)}h old): monitor LP retention`);
  else if (ageHours >= 336) positives.push(`Battle-tested pool age (${Math.round(ageHours / 24)}d live)`);

  // Factor 3: Wash-Trading / Turnover Anomaly (0 - 14)
  let washTurnoverRisk = 0;
  if (volToLiq > 12) {
    washTurnoverRisk = clamp(5 + Math.log2(volToLiq / 12) * 4.2, 5, 14);
    flags.push(`Abnormal Vol/Liq (${volToLiq.toFixed(1)}x): potential wash-trading or sniper churn`);
  } else if (volToLiq < 0.08 && vol < 25_000) {
    washTurnoverRisk = 7;
    flags.push(`Stagnant turnover (${volToLiq.toFixed(2)}x): exit liquidity may dry up`);
  } else if (volToLiq >= 0.4 && volToLiq <= 8) {
    positives.push(`Healthy volume-to-liquidity velocity (${volToLiq.toFixed(2)}x)`);
  }

  // Factor 4: Order-Flow Distribution Risk (0 - 12)
  let orderFlowSkewRisk = 0;
  if (totalTrades < 20) {
    orderFlowSkewRisk = 6;
    flags.push(`Thin order flow (${totalTrades} swaps/24h): easily manipulated`);
  } else if (buyRatio < 0.44) {
    orderFlowSkewRisk = clamp((0.44 - buyRatio) * 48, 2, 12);
    flags.push(`Heavy sell pressure (${(buyRatio * 100).toFixed(0)}% buys): active distribution`);
  } else if (buyRatio > 0.85 && ageHours < 48) {
    orderFlowSkewRisk = 8;
    flags.push(`One-sided launch buying (${(buyRatio * 100).toFixed(0)}% buys): honeypot/sniper risk`);
  } else if (buyRatio >= 0.52 && buyRatio <= 0.72) {
    positives.push(`Constructive buy flow (${(buyRatio * 100).toFixed(0)}% buys across ${totalTrades} txs)`);
  }

  // Factor 5: FDV / Liquidity Overhang (0 - 10)
  let fdvOverhangRisk = 0;
  if (fdvToLiq > 25) {
    fdvOverhangRisk = clamp(Math.log10(fdvToLiq / 25) * 5.5, 0, 10);
    if (fdvToLiq > 250 && liq < 150_000) {
      flags.push(`FDV/Liq skew (${Math.round(fdvToLiq)}x): severe unlock/supply overhang`);
    }
  }

  // Factor 6: Volatility & Drawdown Shock (0 - 10)
  let volatilityShockRisk = 0;
  if (ch1 < -8) {
    volatilityShockRisk += clamp(Math.abs(ch1 + 8) * 0.5, 2, 6);
    if (ch1 <= -15) flags.push(`Sharp 1h drawdown (${ch1.toFixed(1)}%): potential LP drain`);
  }
  if (ch24 < -25) {
    volatilityShockRisk += clamp(Math.abs(ch24 + 25) * 0.2, 2, 5);
    flags.push(`Severe 24h drawdown (${ch24.toFixed(1)}%)`);
  } else if (ch24 > 180 && liq < 100_000) {
    volatilityShockRisk += clamp((ch24 - 180) * 0.03, 2, 7);
    flags.push(`Parabolic micro-cap spike (+${ch24.toFixed(0)}%): mean-reversion hazard`);
  }
  volatilityShockRisk = clamp(volatilityShockRisk, 0, 10);

  // Factor 7: Onchain SPL Authority & Holder Concentration Risk (0 - 12)
  let onchainAuthorityRisk = 0;
  if (onchainAudit && onchainAudit.status === "verified_solana_rpc") {
    if (onchainAudit.mintAuthorityActive) onchainAuthorityRisk += 5;
    if (onchainAudit.freezeAuthorityActive) onchainAuthorityRisk += 5;
    if (onchainAudit.top10HolderPct !== null && onchainAudit.top10HolderPct > 65) {
      onchainAuthorityRisk += 2;
    }
    if (!onchainAudit.mintAuthorityActive && !onchainAudit.freezeAuthorityActive) {
      positives.push("SPL Mint & Freeze authorities revoked (verified onchain)");
    }
    if (Array.isArray(onchainAudit.flags)) flags.push(...onchainAudit.flags);
  } else if (liq < 25_000 && ageHours < 24) {
    // Micro-cap unverified pool prior
    onchainAuthorityRisk = 3;
  }
  onchainAuthorityRisk = clamp(onchainAuthorityRisk, 0, 12);

  const riskBreakdown = {
    liquidityDepthRisk: Number(liquidityDepthRisk.toFixed(1)),
    poolMaturityRisk: Number(poolMaturityRisk.toFixed(1)),
    washTurnoverRisk: Number(washTurnoverRisk.toFixed(1)),
    orderFlowSkewRisk: Number(orderFlowSkewRisk.toFixed(1)),
    fdvOverhangRisk: Number(fdvOverhangRisk.toFixed(1)),
    volatilityShockRisk: Number(volatilityShockRisk.toFixed(1)),
    onchainAuthorityRisk: Number(onchainAuthorityRisk.toFixed(1)),
  };

  const rawRisk =
    liquidityDepthRisk +
    poolMaturityRisk +
    washTurnoverRisk +
    orderFlowSkewRisk +
    fdvOverhangRisk +
    volatilityShockRisk +
    onchainAuthorityRisk;

  const riskScore = Math.round(clamp(rawRisk, 0, 100));

  let dangerLevel = "LOW";
  if (riskScore >= 70) dangerLevel = "CRITICAL";
  else if (riskScore >= 50) dangerLevel = "HIGH";
  else if (riskScore >= 30) dangerLevel = "MODERATE";

  let alpha = 40;
  if (ch24 > 0 && ch24 <= 120) alpha += Math.min(24, ch24 * 0.42);
  else if (ch24 > 120) alpha += Math.max(4, 24 - (ch24 - 120) * 0.05);
  else alpha -= Math.min(14, Math.abs(ch24) * 0.35);

  if (ch1 > 0 && ch1 <= 20) alpha += Math.min(11, ch1 * 0.75);
  if (buyRatio > 0.5) alpha += Math.min(16, (buyRatio - 0.5) * 65);
  if (volToLiq >= 0.4 && volToLiq <= 8) alpha += 11;
  else if (volToLiq > 0.15) alpha += 5;
  if (liq >= 250_000) alpha += 11;
  else if (liq >= 75_000) alpha += 7;
  else if (liq >= 25_000) alpha += 3;

  const alphaScore = Math.round(clamp(alpha - riskScore * 0.42, 5, 99));

  let verdict = "WATCHLIST";
  if (riskScore >= 70 || (onchainAudit?.freezeAuthorityActive && onchainAudit?.mintAuthorityActive)) {
    verdict = "RUG_ALERT";
  } else if (riskScore >= 50) {
    verdict = "HIGH_RISK";
  } else if (alphaScore >= 58 && riskScore <= 35) {
    verdict = "SAFE_ALPHA";
  }

  const maxClipUsd =
    verdict === "SAFE_ALPHA"
      ? Math.round(Math.min(5000, liq * 0.005))
      : verdict === "WATCHLIST"
        ? Math.round(Math.min(1000, liq * 0.0015))
        : 0;

  return {
    ...p,
    volToLiqRatio: Number(volToLiq.toFixed(2)),
    fdvToLiqRatio: Number(fdvToLiq.toFixed(1)),
    buyRatio: Number(buyRatio.toFixed(3)),
    buySellRatio: Number(buySellRatio.toFixed(2)),
    totalTrades24h: totalTrades,
    riskScore,
    alphaScore,
    dangerLevel,
    verdict,
    riskBreakdown,
    flags,
    positives,
    agentExecutionGuardrail: {
      action:
        verdict === "SAFE_ALPHA"
          ? "APPROVE_GUARDED_ENTRY"
          : verdict === "WATCHLIST"
            ? "MONITOR_SMALL_PROBE"
            : verdict === "HIGH_RISK"
              ? "RESTRICT_HUMAN_REVIEW"
              : "BLOCK_EXECUTION",
      maxClipUsd,
      maxSlippageBps: verdict === "SAFE_ALPHA" ? 75 : verdict === "WATCHLIST" ? 120 : 0,
      recommendedStopLossPct: verdict === "SAFE_ALPHA" ? 12 : verdict === "WATCHLIST" ? 8 : 0,
    },
    analyzedAt: new Date().toISOString(),
  };
}

// --- Deterministic benchmark fallback data (only used when allowFallback === true) ---------------

const hoursAgoIso = (h) => new Date(Date.now() - h * 3_600_000).toISOString();

export const BENCHMARK_FALLBACK_POOLS = [
  {
    address: "7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm",
    name: "JUP / SOL",
    dex: "RAYDIUM",
    baseTokenAddress: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    priceUsd: 0.942,
    liquidityUsd: 4_820_000,
    volume24hUsd: 6_910_000,
    fdvUsd: 9_420_000_000,
    priceChange1h: 2.1,
    priceChange24h: 8.4,
    buys24h: 4120,
    sells24h: 3680,
    createdAt: hoursAgoIso(4200),
  },
  {
    address: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
    name: "KMNO / USDC",
    dex: "ORCA",
    baseTokenAddress: "KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS",
    priceUsd: 0.148,
    liquidityUsd: 1_650_000,
    volume24hUsd: 2_420_000,
    fdvUsd: 1_480_000_000,
    priceChange1h: 3.6,
    priceChange24h: 14.2,
    buys24h: 1850,
    sells24h: 1490,
    createdAt: hoursAgoIso(2900),
  },
  {
    address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    name: "AEROX / SOL",
    dex: "RAYDIUM",
    priceUsd: 0.0084,
    liquidityUsd: 68_000,
    volume24hUsd: 495_000,
    fdvUsd: 8_400_000,
    priceChange1h: 14.4,
    priceChange24h: 64.2,
    buys24h: 980,
    sells24h: 510,
    createdAt: hoursAgoIso(54),
  },
  {
    address: "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF",
    name: "MEME99 / SOL",
    dex: "PUMPSWAP",
    priceUsd: 0.00042,
    liquidityUsd: 7_800,
    volume24hUsd: 380_000,
    fdvUsd: 4_200_000,
    priceChange1h: -34.2,
    priceChange24h: 215.0,
    buys24h: 1420,
    sells24h: 2190,
    createdAt: hoursAgoIso(3.2),
  },
];

// --- Tool 1: scan_solana_token_risk ------------------------------------------------------------

export async function scanSolanaTokenRisk({
  queryOrPoolAddress,
  mintAddress,
  includeOnchainMintAudit = true,
  allowFallback = false,
  coingeckoApiKey = "",
  solanaRpcUrl = "",
} = {}) {
  const target = firstString(queryOrPoolAddress, mintAddress);
  if (!target) {
    throw new TypeError("queryOrPoolAddress or mintAddress is required");
  }

  let dataSource = "";
  let pools = [];
  let upstreamError = null;

  try {
    if (mintAddress && BASE58_PUBKEY_RE.test(mintAddress.trim())) {
      const res = await fetchCoinGeckoOnchain(
        `/networks/solana/tokens/${encodeURIComponent(mintAddress.trim())}/pools`,
        { page: 1 },
        coingeckoApiKey
      );
      pools = unwrapPools(res.payload).map(normalizePool);
      dataSource = res.dataSource;
    }

    if (!pools.length && BASE58_PUBKEY_RE.test(target)) {
      try {
        const res = await fetchCoinGeckoOnchain(
          `/networks/solana/pools/${encodeURIComponent(target)}`,
          {},
          coingeckoApiKey
        );
        pools = unwrapPools(res.payload).map(normalizePool);
        dataSource = res.dataSource;
      } catch {
        const res = await fetchCoinGeckoOnchain(
          `/networks/solana/tokens/${encodeURIComponent(target)}/pools`,
          { page: 1 },
          coingeckoApiKey
        );
        pools = unwrapPools(res.payload).map(normalizePool);
        dataSource = res.dataSource;
      }
    }

    if (!pools.length) {
      const res = await fetchCoinGeckoOnchain(
        "/search/pools",
        { query: target, network: "solana", page: 1 },
        coingeckoApiKey
      );
      pools = unwrapPools(res.payload).map(normalizePool);
      dataSource = res.dataSource;
    }
  } catch (err) {
    upstreamError = err?.message || String(err);
  }

  if (!pools.length) {
    if (!allowFallback) {
      return {
        status: upstreamError ? "upstream_error" : "not_found",
        query: target,
        dataSource: "none",
        error: upstreamError || `No Solana DEX pool found for "${target}"`,
      };
    }
    const lower = target.toLowerCase();
    const matched = BENCHMARK_FALLBACK_POOLS.filter(
      (p) => p.address.toLowerCase() === lower || p.name.toLowerCase().includes(lower)
    );
    pools = (matched.length ? matched : [BENCHMARK_FALLBACK_POOLS[0]]).map(normalizePool);
    dataSource = "degraded_benchmark_fallback";
  }

  const topPool = pools[0];
  const resolvedMint = firstString(mintAddress, topPool.baseTokenAddress);
  let onchainAudit = null;
  if (includeOnchainMintAudit && resolvedMint && BASE58_PUBKEY_RE.test(resolvedMint)) {
    onchainAudit = await auditSplMintAuthorities({
      mintAddress: resolvedMint,
      rpcUrl: solanaRpcUrl,
    });
  }

  const scoredPrimary = scorePoolSevenFactors(topPool, onchainAudit);
  const additionalPools = pools.slice(1, 5).map((p) => scorePoolSevenFactors(p, null));

  return {
    status: "ok",
    query: target,
    dataSource,
    ...(upstreamError ? { upstreamNote: upstreamError } : {}),
    primaryPool: {
      name: scoredPrimary.name,
      dex: scoredPrimary.dex,
      poolAddress: scoredPrimary.address,
      baseTokenMint: scoredPrimary.baseTokenAddress || null,
      priceUsd: scoredPrimary.priceUsd,
      liquidityUsd: scoredPrimary.liquidityUsd,
      volume24hUsd: scoredPrimary.volume24hUsd,
      fdvUsd: scoredPrimary.fdvUsd,
      buys24h: scoredPrimary.buys24h,
      sells24h: scoredPrimary.sells24h,
      buyRatio: scoredPrimary.buyRatio,
      buySellRatio: scoredPrimary.buySellRatio,
      priceChange1h: scoredPrimary.priceChange1h,
      priceChange24h: scoredPrimary.priceChange24h,
      riskScore: scoredPrimary.riskScore,
      alphaScore: scoredPrimary.alphaScore,
      dangerLevel: scoredPrimary.dangerLevel,
      verdict: scoredPrimary.verdict,
      riskBreakdown: scoredPrimary.riskBreakdown,
      flags: scoredPrimary.flags,
      positives: scoredPrimary.positives,
      agentExecutionGuardrail: scoredPrimary.agentExecutionGuardrail,
    },
    onchainMintAudit: onchainAudit,
    otherPoolsCount: additionalPools.length,
    otherPools: additionalPools.map((p) => ({
      name: p.name,
      dex: p.dex,
      poolAddress: p.address,
      liquidityUsd: p.liquidityUsd,
      volume24hUsd: p.volume24hUsd,
      riskScore: p.riskScore,
      dangerLevel: p.dangerLevel,
    })),
    evaluatedAt: new Date().toISOString(),
  };
}

// --- Tool 2: audit_spl_mint_authorities --------------------------------------------------------

export async function auditSplMintAuthorities({ mintAddress, rpcUrl = "" } = {}) {
  const mint = firstString(mintAddress);
  if (!mint || !BASE58_PUBKEY_RE.test(mint)) {
    return {
      status: "invalid_input",
      mintAddress: mint || null,
      error: "Valid Solana SPL mint Base58 address (32-44 chars) is required.",
      flags: [],
    };
  }

  const endpoints = [
    ...(firstString(rpcUrl, process.env.SOLANA_RPC_URL)
      ? [firstString(rpcUrl, process.env.SOLANA_RPC_URL)]
      : []),
    ...DEFAULT_SOLANA_RPCS,
  ].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

  const rpcPost = async (endpoint, method, params) => {
    const json = await fetchJsonWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      },
      8000
    );
    if (json?.error) throw new Error(json.error.message || JSON.stringify(json.error));
    return json?.result;
  };

  let lastErr = null;
  for (const endpoint of endpoints) {
    try {
      const [acctRes, supplyRes, largestRes] = await Promise.all([
        rpcPost(endpoint, "getAccountInfo", [mint, { encoding: "jsonParsed" }]),
        rpcPost(endpoint, "getTokenSupply", [mint]).catch(() => null),
        rpcPost(endpoint, "getTokenLargestAccounts", [mint]).catch(() => null),
      ]);

      const value = acctRes?.value;
      if (!value) {
        return {
          status: "account_not_found",
          rpcEndpoint: endpoint,
          mintAddress: mint,
          error: "Mint account does not exist on Solana Mainnet-Beta.",
          flags: ["Mint account missing onchain"],
        };
      }

      const parsedType = value?.data?.parsed?.type;
      const parsedInfo = value?.data?.parsed?.info || {};
      const ownerProgram = value?.owner || "";
      const isToken2022 = ownerProgram === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

      const mintAuthority = parsedInfo.mintAuthority || null;
      const freezeAuthority = parsedInfo.freezeAuthority || null;
      const mintAuthorityActive = Boolean(mintAuthority);
      const freezeAuthorityActive = Boolean(freezeAuthority);
      const decimals = Number(parsedInfo.decimals ?? supplyRes?.value?.decimals ?? 0);
      const isInitialized = Boolean(parsedInfo.isInitialized);

      const totalSupplyUi = Number(supplyRes?.value?.uiAmount ?? 0);
      const rawSupply = String(supplyRes?.value?.amount ?? parsedInfo.supply ?? "0");

      let top1HolderPct = null;
      let top5HolderPct = null;
      let top10HolderPct = null;
      let holderHhi = null;
      const topHolders = [];

      if (totalSupplyUi > 0 && Array.isArray(largestRes?.value)) {
        const accounts = largestRes.value;
        let hhiSum = 0;
        accounts.forEach((acc, i) => {
          const uiAmt = Number(acc.uiAmount || 0);
          const pct = clamp((uiAmt / totalSupplyUi) * 100, 0, 100);
          const share = pct / 100;
          hhiSum += share * share;
          if (i < 5) {
            topHolders.push({
              address: acc.address,
              uiAmount: uiAmt,
              sharePct: Number(pct.toFixed(2)),
            });
          }
        });
        const sumSlice = (k) =>
          Number(
            clamp(
              (accounts.slice(0, k).reduce((s, a) => s + Number(a.uiAmount || 0), 0) / totalSupplyUi) * 100,
              0,
              100
            ).toFixed(2)
          );
        top1HolderPct = sumSlice(1);
        top5HolderPct = sumSlice(5);
        top10HolderPct = sumSlice(10);
        holderHhi = Number(hhiSum.toFixed(4));
      }

      const flags = [];
      let authorityRiskScore = 0;

      if (mintAuthorityActive) {
        authorityRiskScore += 40;
        flags.push(`CRITICAL: Active Mint Authority (${mintAuthority}) can dilute supply`);
      }
      if (freezeAuthorityActive) {
        authorityRiskScore += 35;
        flags.push(`CRITICAL: Active Freeze Authority (${freezeAuthority}) can freeze holder accounts`);
      }
      if (top10HolderPct !== null && top10HolderPct > 80) {
        authorityRiskScore += 20;
        flags.push(`EXTREME CONCENTRATION: Top 10 accounts hold ${top10HolderPct}% of supply`);
      } else if (top10HolderPct !== null && top10HolderPct > 60) {
        authorityRiskScore += 12;
        flags.push(`HIGH CONCENTRATION: Top 10 accounts hold ${top10HolderPct}% of supply`);
      }
      if (isToken2022) {
        authorityRiskScore += 5;
        flags.push("INFO: Token-2022 program (inspect transfer hooks / permanent delegate extensions)");
      }
      authorityRiskScore = Math.round(clamp(authorityRiskScore, 0, 100));

      const securityVerdict =
        mintAuthorityActive || freezeAuthorityActive
          ? "CRITICAL_AUTHORITY_ACTIVE"
          : authorityRiskScore >= 20
            ? "CAUTION_CONCENTRATED"
            : "PASS_IMMUTABLE";

      return {
        status: "verified_solana_rpc",
        rpcEndpoint: endpoint,
        mintAddress: mint,
        accountType: parsedType || "spl-mint",
        ownerProgram,
        isToken2022,
        isInitialized,
        decimals,
        rawSupply,
        totalSupplyUi,
        mintAuthorityActive,
        mintAuthority,
        freezeAuthorityActive,
        freezeAuthority,
        holderConcentration: {
          top1HolderPct,
          top5HolderPct,
          top10HolderPct,
          holderHhi,
          topHolders,
        },
        authorityRiskScore,
        securityVerdict,
        flags,
        auditedAt: new Date().toISOString(),
      };
    } catch (err) {
      lastErr = err?.message || String(err);
    }
  }

  return {
    status: "rpc_unavailable",
    mintAddress: mint,
    error: lastErr || "All Solana Mainnet-Beta RPC endpoints failed",
    flags: [],
    auditedAt: new Date().toISOString(),
  };
}

// --- Tool 3: scan_coingecko_longtail_pools -----------------------------------------------------

export async function scanCoingeckoLongtailPools({
  mode = "trending",
  minLiquidityUsd = 10_000,
  maxRiskScore = 75,
  dangerLevels,
  limit = 15,
  allowFallback = false,
  coingeckoApiKey = "",
} = {}) {
  const selectedMode = mode === "new" ? "new" : mode === "both" ? "both" : "trending";
  const safeLimit = clamp(limit, 1, 40);
  const allowedDanger = Array.isArray(dangerLevels) && dangerLevels.length
    ? new Set(dangerLevels.map((d) => String(d).toUpperCase()))
    : null;

  let dataSource = "";
  let rawPools = [];
  let upstreamError = null;

  try {
    if (selectedMode === "both") {
      const [tr, nw] = await Promise.all([
        fetchCoinGeckoOnchain("/networks/solana/trending_pools", { page: 1 }, coingeckoApiKey),
        fetchCoinGeckoOnchain("/networks/solana/new_pools", { page: 1 }, coingeckoApiKey),
      ]);
      dataSource = tr.dataSource;
      const seen = new Set();
      for (const item of [...unwrapPools(tr.payload), ...unwrapPools(nw.payload)]) {
        const norm = normalizePool(item);
        if (norm.address && !seen.has(norm.address)) {
          seen.add(norm.address);
          rawPools.push(norm);
        }
      }
    } else {
      const path =
        selectedMode === "new" ? "/networks/solana/new_pools" : "/networks/solana/trending_pools";
      const res = await fetchCoinGeckoOnchain(path, { page: 1 }, coingeckoApiKey);
      dataSource = res.dataSource;
      rawPools = unwrapPools(res.payload).map(normalizePool);
    }
  } catch (err) {
    upstreamError = err?.message || String(err);
  }

  if (!rawPools.length) {
    if (!allowFallback) {
      return {
        status: "upstream_error",
        dataSource: "none",
        mode: selectedMode,
        error: upstreamError || "Empty Solana pool list from CoinGecko Onchain API",
      };
    }
    rawPools = BENCHMARK_FALLBACK_POOLS.map(normalizePool);
    dataSource = "degraded_benchmark_fallback";
  }

  const scoredAll = rawPools.map((p) => scorePoolSevenFactors(p, null));
  const allLiquidities = scoredAll.map((p) => p.liquidityUsd);
  const marketLiquidityGini = computeGiniCoefficient(allLiquidities);

  const filtered = scoredAll
    .filter((p) => p.liquidityUsd >= Number(minLiquidityUsd))
    .filter((p) => p.riskScore <= Number(maxRiskScore))
    .filter((p) => (!allowedDanger ? true : allowedDanger.has(p.dangerLevel)))
    .sort((a, b) => (b.alphaScore !== a.alphaScore ? b.alphaScore - a.alphaScore : a.riskScore - b.riskScore))
    .slice(0, safeLimit)
    .map((pool, idx) => ({ rank: idx + 1, ...pool }));

  const filteredLiquidities = filtered.map((p) => p.liquidityUsd);
  const filteredLiquidityGini = computeGiniCoefficient(filteredLiquidities);
  const totalLiquidityUsd = Number(
    filteredLiquidities.reduce((sum, v) => sum + v, 0).toFixed(2)
  );
  const sortedLiq = [...filteredLiquidities].sort((a, b) => b - a);
  const top3Sum = sortedLiq.slice(0, 3).reduce((s, v) => s + v, 0);
  const top3SharePct = totalLiquidityUsd > 0 ? Number(((top3Sum / totalLiquidityUsd) * 100).toFixed(2)) : 0;
  const medianLiquidityUsd = sortedLiq.length
    ? sortedLiq[Math.floor(sortedLiq.length / 2)]
    : 0;

  const dangerDistribution = {
    LOW: scoredAll.filter((p) => p.dangerLevel === "LOW").length,
    MODERATE: scoredAll.filter((p) => p.dangerLevel === "MODERATE").length,
    HIGH: scoredAll.filter((p) => p.dangerLevel === "HIGH").length,
    CRITICAL: scoredAll.filter((p) => p.dangerLevel === "CRITICAL").length,
  };

  return {
    status: "ok",
    dataSource,
    ...(upstreamError ? { upstreamNote: upstreamError } : {}),
    mode: selectedMode,
    filters: {
      minLiquidityUsd: Number(minLiquidityUsd),
      maxRiskScore: Number(maxRiskScore),
      dangerLevels: allowedDanger ? [...allowedDanger] : "ALL",
      limit: safeLimit,
    },
    liquidityMetrics: {
      marketLiquidityGini,
      filteredLiquidityGini,
      totalFilteredLiquidityUsd: totalLiquidityUsd,
      medianFilteredLiquidityUsd: Number(medianLiquidityUsd.toFixed(2)),
      top3LiquiditySharePct: top3SharePct,
    },
    summary: {
      scannedCount: scoredAll.length,
      eligibleCount: filtered.length,
      dangerDistribution,
      averageRiskScore: scoredAll.length
        ? Number((scoredAll.reduce((s, p) => s + p.riskScore, 0) / scoredAll.length).toFixed(1))
        : 0,
    },
    pools: filtered,
    scannedAt: new Date().toISOString(),
  };
}

// --- Tool 4: analyze_perp_pmamm_hedge ----------------------------------------------------------

async function fetchHyperliquidAssetContext(assetSymbol) {
  const sym = assetSymbol.toUpperCase();
  const data = await fetchJsonWithTimeout(HYPERLIQUID_INFO_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs" }),
  });

  const universe = data?.[0]?.universe;
  const ctxs = data?.[1];
  if (!Array.isArray(universe) || !Array.isArray(ctxs)) {
    throw new Error("Unexpected Hyperliquid metaAndAssetCtxs payload");
  }

  const idx = universe.findIndex((u) => String(u?.name || "").toUpperCase() === sym);
  if (idx === -1 || !ctxs[idx]) {
    throw new Error(`Asset "${sym}" not found on Hyperliquid perpetuals`);
  }

  const c = ctxs[idx];
  const markPrice = Number(c.markPx || c.midPx || c.oraclePx);
  const oraclePrice = Number(c.oraclePx || markPrice);
  const prevDayPx = Number(c.prevDayPx || markPrice);
  const funding1h = Number(c.funding || 0);
  const funding8hPct = funding1h * 8 * 100;
  const fundingAprPct = funding1h * 24 * 365 * 100;
  const openInterestUsd = Number(c.openInterest || 0) * markPrice;
  const volume24hUsd = Number(c.dayNtlVlm || 0);

  return {
    venue: "Hyperliquid Perp",
    asset: sym,
    markPrice,
    oraclePrice,
    markOracleBasisBps:
      oraclePrice > 0 ? Number((((markPrice - oraclePrice) / oraclePrice) * 10_000).toFixed(2)) : 0,
    change24hPct: prevDayPx > 0 ? Number((((markPrice - prevDayPx) / prevDayPx) * 100).toFixed(2)) : 0,
    fundingRate1hPct: Number((funding1h * 100).toFixed(6)),
    fundingRate8hPct: Number(funding8hPct.toFixed(5)),
    fundingAprPct: Number(fundingAprPct.toFixed(2)),
    openInterestUsd: Number(openInterestUsd.toFixed(2)),
    volume24hUsd: Number(volume24hUsd.toFixed(2)),
  };
}

async function fetchCoinGeckoSpotRef(assetSymbol) {
  const cgId = COINGECKO_SIMPLE_IDS[assetSymbol.toUpperCase()];
  if (!cgId) return null;
  try {
    const json = await fetchJsonWithTimeout(
      `https://api.coingecko.com/api/v3/simple/price?ids=${cgId}&vs_currencies=usd&include_24hr_change=true`,
      { headers: { accept: "application/json" } },
      6500
    );
    const entry = json?.[cgId];
    if (entry?.usd && Number.isFinite(Number(entry.usd))) {
      return {
        venue: "CoinGecko Spot",
        priceUsd: Number(entry.usd),
        change24hPct: Number(Number(entry.usd_24h_change ?? 0).toFixed(2)),
      };
    }
  } catch {
    return null;
  }
  return null;
}

export async function analyzePerpPmammHedge({
  asset = "SOL",
  side = "long",
  collateralUsd = 500,
  leverage = 10,
  maintenanceMarginPct = 1.5,
  strikePrice,
  targetClosePrice,
  intradayWickDropPct = 9.5,
  timeRemainingDays = 7,
  annualVolPct,
  netYesEquivalent,
  marketYesPrice,
  poolLiquidityEff = 3_500_000,
  allowFallback = false,
} = {}) {
  const sym = firstString(asset, "SOL").toUpperCase();
  const isShort = String(side).toLowerCase() === "short";
  const collat = Math.max(1, Number(collateralUsd) || 500);
  const lev = clamp(leverage, 1, 100);
  const maintFrac = clamp(maintenanceMarginPct, 0.25, 25) / 100;
  const volPct = clamp(annualVolPct ?? DEFAULT_IV_PCT[sym] ?? 80, 5, 400);
  const remDays = clamp(timeRemainingDays, 0.05, 365);
  const timeRemainingSecs = remDays * 86_400;

  let hlFeed = null;
  let cgSpot = null;
  let dataSource = "live_hyperliquid";
  let upstreamError = null;

  try {
    [hlFeed, cgSpot] = await Promise.all([
      fetchHyperliquidAssetContext(sym),
      fetchCoinGeckoSpotRef(sym),
    ]);
  } catch (err) {
    upstreamError = err?.message || String(err);
  }

  if (!hlFeed) {
    if (!allowFallback) {
      return {
        status: "upstream_error",
        asset: sym,
        dataSource: "none",
        error: upstreamError || `Hyperliquid live feed unavailable for ${sym}`,
      };
    }
    const fallbackPrices = { SOL: 140, BTC: 95000, ETH: 3400, JUP: 0.95 };
    const px = fallbackPrices[sym] || 100;
    hlFeed = {
      venue: "Benchmark Fallback",
      asset: sym,
      markPrice: px,
      oraclePrice: px,
      markOracleBasisBps: 0,
      change24hPct: 0,
      fundingRate1hPct: 0.00125,
      fundingRate8hPct: 0.01,
      fundingAprPct: 10.95,
      openInterestUsd: 100_000_000,
      volume24hUsd: 250_000_000,
    };
    dataSource = "degraded_benchmark_fallback";
  }

  const spotPrice = hlFeed.markPrice;
  const effectiveStrike =
    Number(strikePrice) > 0
      ? Number(strikePrice)
      : Number((spotPrice * (isShort ? 0.95 : 1.05)).toFixed(4));
  const effectiveTarget =
    Number(targetClosePrice) > 0
      ? Number(targetClosePrice)
      : Number((spotPrice * (isShort ? 0.92 : 1.08)).toFixed(4));

  // Perp liquidation math
  const perpNotionalUsd = collat * lev;
  const perpBaseSize = spotPrice > 0 ? perpNotionalUsd / spotPrice : 0;
  const liqMoveFrac = Math.max(0.005, 1 / lev - maintFrac);
  const perpLiquidationPrice = isShort
    ? spotPrice * (1 + liqMoveFrac)
    : spotPrice * (1 - liqMoveFrac);

  const wickFrac = Math.abs(Number(intradayWickDropPct) || 9.5) / 100;
  const adverseWickPrice = isShort ? spotPrice * (1 + wickFrac) : spotPrice * (1 - wickFrac);
  const perpWickedOut = isShort
    ? adverseWickPrice >= perpLiquidationPrice
    : adverseWickPrice <= perpLiquidationPrice;

  const rawPerpTargetPnl = isShort
    ? Math.max(-collat, perpBaseSize * (spotPrice - effectiveTarget))
    : Math.max(-collat, perpBaseSize * (effectiveTarget - spotPrice));
  const perpPnlAfterWickUsd = perpWickedOut ? -collat : rawPerpTargetPnl;

  // pm-AMM binary Greeks & delta-hedge ratio
  const initGreeks = computeDigitalOptionGreeks({
    spotPrice,
    strikePrice: effectiveStrike,
    timeRemainingSecs,
    annualVolPct: volPct,
    fundingAprPct: hlFeed.fundingAprPct,
    marketYesPrice: marketYesPrice ?? 0.5,
  });

  const poolPriceRef = clamp(Number(marketYesPrice) || initGreeks.fairProbability, 0.02, 0.98);
  const uEq = phiInv(poolPriceRef);
  const reserveNo = poolLiquidityEff * (uEq * capitalPhi(uEq) + phi(uEq));
  const reserveYes = reserveNo - poolLiquidityEff * uEq;

  const binaryQuote = estimatePmAmmSwapOutput({
    reserveYes,
    reserveNo,
    lEff: poolLiquidityEff,
    amountUsdc: collat,
    side: isShort ? "no" : "yes",
    feeRate: 0.02,
  });

  const binarySharesBought = binaryQuote.estimatedTokens;
  const finishesInMoney = isShort ? effectiveTarget < effectiveStrike : effectiveTarget > effectiveStrike;
  const binaryPnlAtTargetUsd = finishesInMoney ? binarySharesBought - collat : -collat;

  // Delta-hedge sizing for binary prediction LP or directional YES inventory
  const yesInventory = Number(netYesEquivalent) || binarySharesBought;
  const recommendedPerpBase = -yesInventory * initGreeks.deltaPerDollar;
  const hedgeNotionalUsd = Math.abs(recommendedPerpBase) * spotPrice;
  const hedgeRatioPctOfBinaryNotional =
    collat > 0 ? Number(((hedgeNotionalUsd / collat) * 100).toFixed(2)) : 0;
  const dailyFundingRate = hlFeed.fundingAprPct / 100 / 365;
  const dailyFundingCarryUsd = -recommendedPerpBase * spotPrice * dailyFundingRate;

  const shockCurve = [-20, -10, -5, 0, 5, 10, 20].map((shockPct) => {
    const shockedSpot = spotPrice * (1 + shockPct / 100);
    const shockedG = computeDigitalOptionGreeks({
      spotPrice: shockedSpot,
      strikePrice: effectiveStrike,
      timeRemainingSecs,
      annualVolPct: volPct,
      fundingAprPct: hlFeed.fundingAprPct,
      marketYesPrice: poolPriceRef,
    });
    const unhedgedPnlUsd = yesInventory * (shockedG.fairProbability - initGreeks.fairProbability);
    const perpPnlUsd = recommendedPerpBase * (shockedSpot - spotPrice);
    return {
      shockPct,
      spotPrice: Number(shockedSpot.toFixed(4)),
      unhedgedBinaryPnlUsd: Number(unhedgedPnlUsd.toFixed(2)),
      perpHedgePnlUsd: Number(perpPnlUsd.toFixed(2)),
      deltaNeutralNetPnlUsd: Number((unhedgedPnlUsd + perpPnlUsd).toFixed(2)),
    };
  });

  return {
    status: "ok",
    dataSource,
    ...(upstreamError ? { upstreamNote: upstreamError } : {}),
    asset: sym,
    liveMarketComparison: {
      hyperliquid: hlFeed,
      coingeckoSpot: cgSpot,
      hlVsSpotBasisBps:
        cgSpot && cgSpot.priceUsd > 0
          ? Number((((spotPrice - cgSpot.priceUsd) / cgSpot.priceUsd) * 10_000).toFixed(2))
          : null,
    },
    perpLiquidationAnalysis: {
      side: isShort ? "SHORT" : "LONG",
      collateralUsd: collat,
      leverage: lev,
      maintenanceMarginPct: Number((maintFrac * 100).toFixed(2)),
      perpNotionalUsd: Number(perpNotionalUsd.toFixed(2)),
      perpBaseSize: Number(perpBaseSize.toFixed(4)),
      perpLiquidationPrice: Number(perpLiquidationPrice.toFixed(4)),
      liquidationBufferPct: Number((liqMoveFrac * 100).toFixed(2)),
      simulatedAdverseWickPct: Number((wickFrac * 100).toFixed(2)),
      adverseWickPrice: Number(adverseWickPrice.toFixed(4)),
      perpWickedOut,
      targetClosePrice: effectiveTarget,
      perpPnlAtTargetIfAliveUsd: Number(rawPerpTargetPnl.toFixed(2)),
      perpPnlAfterWickAndRecoveryUsd: Number(perpPnlAfterWickUsd.toFixed(2)),
    },
    pmAmmBinaryAlternative: {
      strikePrice: effectiveStrike,
      timeRemainingDays: remDays,
      impliedVolPct: volPct,
      binarySide: isShort ? "NO" : "YES",
      entryPoolPrice: poolPriceRef,
      quoteAfter2PctFee: binaryQuote,
      binarySharesBought: Number(binarySharesBought.toFixed(2)),
      binaryMaxLossUsd: collat,
      binaryImpliedLeverage: Number((binarySharesBought / collat).toFixed(3)),
      binaryPnlAtTargetUsd: Number(binaryPnlAtTargetUsd.toFixed(2)),
      binaryPnlAfterWickAndRecoveryUsd: Number(binaryPnlAtTargetUsd.toFixed(2)),
      pathIndependentAdvantageUsd: Number((binaryPnlAtTargetUsd - perpPnlAfterWickUsd).toFixed(2)),
    },
    deltaHedgeRatioAndGreeks: {
      digitalGreeks: initGreeks,
      hedgedYesInventoryShares: Number(yesInventory.toFixed(2)),
      hedgeDirection:
        Math.abs(hedgeNotionalUsd) < 0.5 ? "FLAT" : recommendedPerpBase < 0 ? "SHORT_PERP" : "LONG_PERP",
      recommendedPerpBase: Number(recommendedPerpBase.toFixed(6)),
      hedgeNotionalUsd: Number(hedgeNotionalUsd.toFixed(2)),
      hedgeRatioPctOfCollateral: hedgeRatioPctOfBinaryNotional,
      dailyFundingCarryUsd: Number(dailyFundingCarryUsd.toFixed(4)),
      shockCurve,
    },
    evaluatedAt: new Date().toISOString(),
  };
}
