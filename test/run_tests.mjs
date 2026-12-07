import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  analyzePerpPmammHedge,
  auditSplMintAuthorities,
  computeDigitalOptionGreeks,
  computeGiniCoefficient,
  estimatePmAmmSwapOutput,
  scanCoingeckoLongtailPools,
  scanSolanaTokenRisk,
  scorePoolSevenFactors,
} from "../src/engine.mjs";
import {
  TOOLS,
  handleJsonRpcMessage,
  runBatchActor,
  safeChargeEvent,
  startStandbyServer,
} from "../src/main.mjs";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WSOL_MINT = "So11111111111111111111111111111111111111112";

// --- 1. Deterministic Math & Quant Verification ------------------------------------------------

test("7-factor rug-risk engine separates safe deep pools from micro-cap rug traps", () => {
  const safePool = scorePoolSevenFactors(
    {
      address: "safe1",
      name: "JUP / USDC",
      dex: "ORCA",
      priceUsd: 0.95,
      liquidityUsd: 3_200_000,
      volume24hUsd: 4_100_000,
      fdvUsd: 9_500_000_000,
      priceChange1h: 1.4,
      priceChange24h: 6.2,
      buys24h: 3200,
      sells24h: 2700,
      ageHours: 3600,
    },
    {
      status: "verified_solana_rpc",
      mintAuthorityActive: false,
      freezeAuthorityActive: false,
      top10HolderPct: 38,
      flags: [],
    }
  );

  const rugPool = scorePoolSevenFactors(
    {
      address: "rug1",
      name: "SCAM / SOL",
      dex: "PUMPSWAP",
      priceUsd: 0.0001,
      liquidityUsd: 3_500,
      volume24hUsd: 420_000,
      fdvUsd: 6_500_000,
      priceChange1h: -32,
      priceChange24h: 310,
      buys24h: 180,
      sells24h: 920,
      ageHours: 1.5,
    },
    {
      status: "verified_solana_rpc",
      mintAuthorityActive: true,
      freezeAuthorityActive: true,
      top10HolderPct: 89,
      flags: ["Active Mint Authority", "Active Freeze Authority"],
    }
  );

  assert.equal(Object.keys(safePool.riskBreakdown).length, 7);
  assert.ok(safePool.riskScore < 30, `expected safePool risk < 30, got ${safePool.riskScore}`);
  assert.equal(safePool.dangerLevel, "LOW");
  assert.equal(safePool.verdict, "SAFE_ALPHA");

  assert.ok(rugPool.riskScore >= 70, `expected rugPool risk >= 70, got ${rugPool.riskScore}`);
  assert.equal(rugPool.dangerLevel, "CRITICAL");
  assert.equal(rugPool.verdict, "RUG_ALERT");
  assert.equal(rugPool.agentExecutionGuardrail.action, "BLOCK_EXECUTION");
});

test("Gini coefficient returns 0 for equal liquidity and >0.5 for skewed pools", () => {
  assert.equal(computeGiniCoefficient([100, 100, 100, 100]), 0);
  const skewed = computeGiniCoefficient([1000, 1000, 1000, 1_000_000]);
  assert.ok(skewed > 0.65 && skewed <= 1, `unexpected skewed Gini: ${skewed}`);
});

test("pm-AMM digital option Greeks & swap math stay bounded and fee-aware", () => {
  const g = computeDigitalOptionGreeks({
    spotPrice: 140,
    strikePrice: 140,
    timeRemainingSecs: 7 * 86_400,
    annualVolPct: 78,
    fundingAprPct: 8,
    marketYesPrice: 0.45,
  });
  assert.ok(g.fairProbability > 0.43 && g.fairProbability < 0.53);
  assert.ok(g.deltaPerDollar > 0);

  const q = estimatePmAmmSwapOutput({
    reserveYes: 1_500_000,
    reserveNo: 1_500_000,
    lEff: 3_500_000,
    amountUsdc: 500,
    side: "yes",
  });
  assert.equal(q.feeUsdc, 10);
  assert.ok(q.estimatedTokens > 500);
  assert.ok(q.priceAfter > q.priceBefore);
});

// --- 2. Live Mainnet-Beta & Public API Integration Tests ----------------------------------------

test("Live Solana Mainnet-Beta RPC: audit_spl_mint_authorities on USDC & wSOL", async () => {
  const usdc = await auditSplMintAuthorities({ mintAddress: USDC_MINT });
  assert.equal(usdc.status, "verified_solana_rpc", `USDC RPC failed: ${usdc.error}`);
  assert.equal(usdc.decimals, 6);
  assert.equal(usdc.mintAuthorityActive, true);
  assert.equal(usdc.freezeAuthorityActive, true);
  assert.ok(usdc.totalSupplyUi > 1_000_000_000, `Unexpected USDC supply: ${usdc.totalSupplyUi}`);
  assert.equal(usdc.securityVerdict, "CRITICAL_AUTHORITY_ACTIVE");

  const wsol = await auditSplMintAuthorities({ mintAddress: WSOL_MINT });
  assert.equal(wsol.status, "verified_solana_rpc", `wSOL RPC failed: ${wsol.error}`);
  assert.equal(wsol.decimals, 9);
  assert.equal(wsol.mintAuthorityActive, false);
  assert.equal(wsol.freezeAuthorityActive, false);
});

test("Live CoinGecko DEX API: scan_solana_token_risk for JUP", async () => {
  const res = await scanSolanaTokenRisk({
    queryOrPoolAddress: "JUP",
    includeOnchainMintAudit: true,
    allowFallback: false,
  });
  assert.equal(res.status, "ok", `CoinGecko scan failed: ${res.error}`);
  assert.match(res.dataSource, /^live_/);
  assert.ok(res.primaryPool.liquidityUsd > 0);
  assert.ok(res.primaryPool.priceUsd > 0);
  assert.equal(Object.keys(res.primaryPool.riskBreakdown).length, 7);
});

test("Live CoinGecko DEX API: scan_coingecko_longtail_pools returns Gini & danger metrics", async () => {
  const res = await scanCoingeckoLongtailPools({
    mode: "trending",
    minLiquidityUsd: 10_000,
    maxRiskScore: 80,
    limit: 10,
    allowFallback: false,
  });
  assert.equal(res.status, "ok", `CoinGecko pools scan failed: ${res.error}`);
  assert.match(res.dataSource, /^live_/);
  assert.ok(res.pools.length >= 1);
  assert.ok(
    res.liquidityMetrics.marketLiquidityGini >= 0 && res.liquidityMetrics.marketLiquidityGini <= 1
  );
  assert.ok(["LOW", "MODERATE", "HIGH", "CRITICAL"].includes(res.pools[0].dangerLevel));
});

test("Live Hyperliquid Info API: analyze_perp_pmamm_hedge for SOL", async () => {
  const res = await analyzePerpPmammHedge({
    asset: "SOL",
    side: "long",
    collateralUsd: 500,
    leverage: 10,
    intradayWickDropPct: 9.5,
    allowFallback: false,
  });
  assert.equal(res.status, "ok", `Hyperliquid hedge check failed: ${res.error}`);
  assert.equal(res.dataSource, "live_hyperliquid");
  assert.ok(res.liveMarketComparison.hyperliquid.markPrice > 1);
  assert.equal(res.perpLiquidationAnalysis.perpWickedOut, true);
  assert.equal(res.perpLiquidationAnalysis.perpPnlAfterWickAndRecoveryUsd, -500);
  assert.ok(res.deltaHedgeRatioAndGreeks.shockCurve.length === 7);
});

// --- 3. MCP JSON-RPC 2.0 + Standby HTTP/SSE + Safe Charging + Batch Dataset --------------------

test("MCP JSON-RPC 2.0 initialize, tools/list, and tools/call with offline safeChargeEvent", async () => {
  const initRes = await handleJsonRpcMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", clientInfo: { name: "test-client", version: "1.0" } },
  });
  assert.equal(initRes.result.protocolVersion, "2024-11-05");
  assert.equal(initRes.result.serverInfo.name, "solana-onchain-risk-perp-mcp");

  const listRes = await handleJsonRpcMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  assert.equal(listRes.result.tools.length, 4);
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    TOOLS.map((t) => t.name)
  );

  const callRes = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "audit_spl_mint_authorities",
        arguments: { mintAddress: WSOL_MINT },
      },
    },
    { requestId: "req-test-123" }
  );
  assert.equal(callRes.result.isError, false);
  const parsedBody = JSON.parse(callRes.result.content[0].text);
  assert.equal(parsedBody.status, "verified_solana_rpc");
  assert.equal(parsedBody._billing.eventName, "tool-call");
  assert.equal(parsedBody._billing.mode, "offline-dry-run");
  assert.equal(parsedBody._billing.requestId, "req-test-123");
});

test("Standby HTTP/MCP server passes readiness probe, POST /mcp, and GET /sse", async () => {
  const prevOrigin = process.env.APIFY_META_ORIGIN;
  process.env.APIFY_META_ORIGIN = "STANDBY";
  const { server, url } = await startStandbyServer({ port: 0, host: "127.0.0.1" });

  try {
    // 1. Readiness probe (GET /)
    const healthRes = await fetch(`${url}/`, {
      headers: { "x-apify-container-server-readiness-probe": "1" },
    });
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, "ok");
    assert.equal(healthJson.apifyMetaOrigin, "STANDBY");

    // 2. Streamable HTTP POST /mcp (tools/list + tools/call)
    const listHttp = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-actor-request-id": "standby-req-1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
    });
    assert.equal(listHttp.status, 200);
    const listHttpJson = await listHttp.json();
    assert.equal(listHttpJson.result.tools.length, 4);

    const callHttp = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-actor-request-id": "standby-req-2" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "analyze_perp_pmamm_hedge",
          arguments: { asset: "SOL", collateralUsd: 250, leverage: 8, allowFallback: true },
        },
      }),
    });
    assert.equal(callHttp.status, 200);
    const callHttpJson = await callHttp.json();
    const toolData = JSON.parse(callHttpJson.result.content[0].text);
    assert.equal(toolData.status, "ok");
    assert.equal(toolData._billing.requestId, "standby-req-2");

    // 3. SSE endpoint handshake (GET /sse)
    const ac = new AbortController();
    const sseRes = await fetch(`${url}/sse`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    const sseText = new TextDecoder().decode(firstChunk.value);
    assert.match(sseText, /event: endpoint/);
    assert.match(sseText, /\/messages\?sessionId=/);
    ac.abort();
  } finally {
    if (prevOrigin === undefined) delete process.env.APIFY_META_ORIGIN;
    else process.env.APIFY_META_ORIGIN = prevOrigin;
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Standard Apify Batch Actor mode writes Dataset item and OUTPUT.json cleanly", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "apify-solana-mcp-test-"));
  const prevStorageDir = process.env.APIFY_LOCAL_STORAGE_DIR;
  process.env.APIFY_LOCAL_STORAGE_DIR = tmpDir;

  try {
    const { record, storageInfo } = await runBatchActor({
      tool: "audit_spl_mint_authorities",
      mintAddress: WSOL_MINT,
    });

    assert.equal(record.mode, "batch");
    assert.equal(record.toolExecuted, "audit_spl_mint_authorities");
    assert.equal(record.billingReceipts.length, 2);
    assert.equal(record.billingReceipts[0].eventName, "actor-start");
    assert.equal(record.billingReceipts[1].eventName, "tool-call");
    assert.equal(record.result.status, "verified_solana_rpc");

    const dsFile = path.join(storageInfo.datasetDir, "000000001.json");
    const kvsFile = path.join(storageInfo.kvsDir, "OUTPUT.json");
    const dsData = JSON.parse(await fs.readFile(dsFile, "utf8"));
    const kvsData = JSON.parse(await fs.readFile(kvsFile, "utf8"));
    assert.equal(dsData.result.mintAddress, WSOL_MINT);
    assert.equal(kvsData.toolExecuted, "audit_spl_mint_authorities");

    const directCharge = await safeChargeEvent({ eventName: "actor-start", count: 1 });
    assert.equal(directCharge.mode, "offline-dry-run");
  } finally {
    if (prevStorageDir === undefined) delete process.env.APIFY_LOCAL_STORAGE_DIR;
    else process.env.APIFY_LOCAL_STORAGE_DIR = prevStorageDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
