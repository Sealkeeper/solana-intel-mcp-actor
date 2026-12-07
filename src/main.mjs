#!/usr/bin/env node
/**
 * Solana Onchain Risk & Perp-Edge MCP Server (Apify Actor + Standby Streamable HTTP/SSE + Stdio)
 *
 * Dual-mode entrypoint:
 *   1. Standard Apify Actor batch mode: reads INPUT, charges `actor-start` + `tool-call`, writes Dataset + OUTPUT.json.
 *   2. Apify Standby / MCP HTTP+SSE mode (APIFY_META_ORIGIN=STANDBY or --standby):
 *      - GET  / and /health : Readiness probe (200 OK, zero charge)
 *      - POST /mcp          : MCP Streamable HTTP JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`)
 *      - GET  /mcp | /sse   : MCP SSE stream (`event: endpoint` -> `/messages?sessionId=...`)
 *      - POST /messages     : Legacy SSE JSON-RPC 2.0 message endpoint
 *   3. Local Stdio mode (--stdio): line-delimited JSON-RPC 2.0 for Claude Desktop / Cursor / Smithery.
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  analyzePerpPmammHedge,
  auditSplMintAuthorities,
  scanCoingeckoLongtailPools,
  scanSolanaTokenRisk,
} from "./engine.mjs";

export const SERVER_INFO = {
  name: "solana-onchain-risk-perp-mcp",
  version: "1.0.0",
};

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];

export const TOOLS = [
  {
    name: "scan_solana_token_risk",
    description:
      "Fetch live CoinGecko Onchain / GeckoTerminal DEX pool metrics (price, liquidity, 24h volume, buys/sells ratio) plus Solana Mainnet-Beta SPL mint security and compute a 7-factor continuous Rug-Risk score (0-100), Alpha score, and agent execution guardrail.",
    inputSchema: {
      type: "object",
      properties: {
        queryOrPoolAddress: {
          type: "string",
          description: "Solana token ticker (e.g. 'JUP', 'SOL'), pool address, or mint address.",
        },
        mintAddress: {
          type: "string",
          description: "Optional explicit SPL token mint address for direct pool lookup & authority audit.",
        },
        includeOnchainMintAudit: {
          type: "boolean",
          default: true,
          description: "Whether to cross-verify Mint/Freeze authorities via Solana Mainnet-Beta RPC.",
        },
        allowFallback: {
          type: "boolean",
          default: false,
          description: "Return deterministic benchmark snapshot if CoinGecko API is unreachable.",
        },
      },
      required: ["queryOrPoolAddress"],
    },
  },
  {
    name: "audit_spl_mint_authorities",
    description:
      "Query live Solana Mainnet-Beta JSON-RPC (getAccountInfo jsonParsed, getTokenSupply, getTokenLargestAccounts) to inspect Mint Authority, Freeze Authority, Token-2022 program status, supply, and Top-1/Top-5/Top-10 holder concentration.",
    inputSchema: {
      type: "object",
      properties: {
        mintAddress: {
          type: "string",
          description: "Solana SPL token mint Base58 address (e.g. EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v).",
        },
        rpcUrl: {
          type: "string",
          description: "Optional custom Solana JSON-RPC endpoint URL.",
        },
      },
      required: ["mintAddress"],
    },
  },
  {
    name: "scan_coingecko_longtail_pools",
    description:
      "Pull live trending or newly created Solana DEX pools from CoinGecko Onchain API, compute the market & filtered Liquidity Gini Coefficient, score every pool across 7 rug-risk factors, and filter by minimum liquidity, max risk score, and danger tier.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["trending", "new", "both"],
          default: "trending",
          description: "Scan trending pools, newly created pools, or both.",
        },
        minLiquidityUsd: {
          type: "number",
          default: 10000,
          description: "Minimum USD pool reserve filter.",
        },
        maxRiskScore: {
          type: "number",
          default: 75,
          description: "Maximum 7-factor rug-risk score (0-100).",
        },
        dangerLevels: {
          type: "array",
          items: { type: "string", enum: ["LOW", "MODERATE", "HIGH", "CRITICAL"] },
          description: "Optional list of danger levels to include.",
        },
        limit: {
          type: "number",
          default: 15,
          description: "Max pools returned (1-40).",
        },
        allowFallback: {
          type: "boolean",
          default: false,
          description: "Return deterministic benchmark fallback pools if upstream API fails.",
        },
      },
    },
  },
  {
    name: "analyze_perp_pmamm_hedge",
    description:
      "Fetch live Hyperliquid mark price, oracle price, and funding rates (1h/8h/APR), compare against CoinGecko spot, calculate perpetual liquidation thresholds vs non-liquidatable pm-AMM binary option payoffs under intraday wicks, and output exact delta-hedge perp sizing.",
    inputSchema: {
      type: "object",
      properties: {
        asset: {
          type: "string",
          default: "SOL",
          description: "Perpetual asset ticker on Hyperliquid (e.g. 'SOL', 'BTC', 'ETH', 'JUP').",
        },
        side: {
          type: "string",
          enum: ["long", "short"],
          default: "long",
          description: "Directional bias for perp vs binary comparison.",
        },
        collateralUsd: {
          type: "number",
          default: 500,
          description: "Collateral capital in USD.",
        },
        leverage: {
          type: "number",
          default: 10,
          description: "Perp leverage multiplier (1-100x).",
        },
        maintenanceMarginPct: {
          type: "number",
          default: 1.5,
          description: "Perp maintenance margin percentage.",
        },
        strikePrice: {
          type: "number",
          description: "Binary barrier strike price in USD (defaults to +/-5% from live mark).",
        },
        targetClosePrice: {
          type: "number",
          description: "Target settlement price in USD for payoff comparison.",
        },
        intradayWickDropPct: {
          type: "number",
          default: 9.5,
          description: "Simulated adverse intraday wick percentage.",
        },
        timeRemainingDays: {
          type: "number",
          default: 7,
          description: "Days until binary market expiration.",
        },
        annualVolPct: {
          type: "number",
          description: "Annualized implied volatility percentage.",
        },
        allowFallback: {
          type: "boolean",
          default: false,
          description: "Use deterministic benchmark prices if Hyperliquid API is unreachable.",
        },
      },
    },
  },
];

// --- Safe Apify Runtime & Pay-Per-Event Wrapper ------------------------------------------------

let cachedApifySdk = undefined;

async function getOptionalApifySdk() {
  if (cachedApifySdk !== undefined) return cachedApifySdk;
  try {
    const mod = await import("apify");
    cachedApifySdk = mod?.Actor || null;
  } catch {
    cachedApifySdk = null;
  }
  return cachedApifySdk;
}

function getLocalStorageDir() {
  return path.resolve(process.env.APIFY_LOCAL_STORAGE_DIR || path.join(process.cwd(), "storage"));
}

/**
 * Safely charge an Apify Pay-Per-Event event.
 * - Uses official `apify` SDK Actor.charge() if installed and initialized.
 * - Else uses Apify Platform REST endpoint POST /v2/actor-runs/{runId}/charge when APIFY_TOKEN & APIFY_ACTOR_RUN_ID exist.
 * - Else degrades gracefully to an offline dry-run receipt (never crashes local/CI runs).
 */
export async function safeChargeEvent({ eventName, count = 1, requestId = "" } = {}) {
  const safeCount = Math.max(1, Math.floor(Number(count) || 1));
  const idempotencyKey = crypto.randomUUID();
  const token = process.env.APIFY_TOKEN || "";
  const runId = process.env.APIFY_ACTOR_RUN_ID || "";
  const apiBase = (process.env.APIFY_API_BASE_URL || "https://api.apify.com").replace(/\/+$/, "");

  const sdkActor = await getOptionalApifySdk();
  if (sdkActor && typeof sdkActor.charge === "function" && token && runId) {
    try {
      const res = await sdkActor.charge({ eventName, count: safeCount });
      return {
        eventName,
        count: safeCount,
        charged: true,
        mode: "apify-sdk",
        idempotencyKey,
        requestId: requestId || null,
        detail: res || null,
      };
    } catch (err) {
      return {
        eventName,
        count: safeCount,
        charged: false,
        mode: "apify-sdk-degraded",
        error: err?.message || String(err),
        requestId: requestId || null,
      };
    }
  }

  if (token && runId) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(`${apiBase}/v2/actor-runs/${encodeURIComponent(runId)}/charge`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
            "idempotency-key": idempotencyKey,
          },
          body: JSON.stringify({
            eventName,
            count: safeCount,
            ...(requestId ? { requestId } : {}),
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Apify charge HTTP ${res.status}`);
        }
        const json = await res.json().catch(() => ({}));
        return {
          eventName,
          count: safeCount,
          charged: true,
          mode: "apify-rest-api",
          idempotencyKey,
          requestId: requestId || null,
          detail: json,
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        eventName,
        count: safeCount,
        charged: false,
        mode: "apify-rest-degraded",
        error: err?.message || String(err),
        requestId: requestId || null,
      };
    }
  }

  return {
    eventName,
    count: safeCount,
    charged: false,
    mode: "offline-dry-run",
    idempotencyKey,
    requestId: requestId || null,
    timestamp: new Date().toISOString(),
  };
}

async function readActorInput() {
  if (process.env.APIFY_INPUT_JSON) {
    try {
      return JSON.parse(process.env.APIFY_INPUT_JSON);
    } catch {
      // fall through
    }
  }

  const sdkActor = await getOptionalApifySdk();
  if (sdkActor && typeof sdkActor.getInput === "function") {
    try {
      const val = await sdkActor.getInput();
      if (val && typeof val === "object") return val;
    } catch {
      // fall through
    }
  }

  const token = process.env.APIFY_TOKEN || "";
  const kvsId = process.env.APIFY_DEFAULT_KEY_VALUE_STORE_ID || "";
  const inputKey = process.env.APIFY_INPUT_KEY || "INPUT";
  const apiBase = (process.env.APIFY_API_BASE_URL || "https://api.apify.com").replace(/\/+$/, "");

  if (token && kvsId) {
    try {
      const res = await fetch(
        `${apiBase}/v2/key-value-stores/${encodeURIComponent(kvsId)}/records/${encodeURIComponent(inputKey)}`,
        { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) }
      );
      if (res.ok) return await res.json();
    } catch {
      // fall through
    }
  }

  const localInputPath = path.join(getLocalStorageDir(), "key_value_stores", "default", "INPUT.json");
  try {
    const raw = await fs.readFile(localInputPath, "utf8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function writeActorOutputs(item) {
  const sdkActor = await getOptionalApifySdk();
  if (sdkActor && typeof sdkActor.pushData === "function") {
    try {
      await sdkActor.pushData(item);
      await sdkActor.setValue?.("OUTPUT", item);
      return { storage: "apify-sdk" };
    } catch {
      // fall through
    }
  }

  const token = process.env.APIFY_TOKEN || "";
  const datasetId = process.env.APIFY_DEFAULT_DATASET_ID || "";
  const kvsId = process.env.APIFY_DEFAULT_KEY_VALUE_STORE_ID || "";
  const apiBase = (process.env.APIFY_API_BASE_URL || "https://api.apify.com").replace(/\/+$/, "");

  if (token && datasetId) {
    try {
      await fetch(`${apiBase}/v2/datasets/${encodeURIComponent(datasetId)}/items`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(item),
        signal: AbortSignal.timeout(8000),
      });
      if (kvsId) {
        await fetch(`${apiBase}/v2/key-value-stores/${encodeURIComponent(kvsId)}/records/OUTPUT`, {
          method: "PUT",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(item),
          signal: AbortSignal.timeout(8000),
        });
      }
      return { storage: "apify-rest-api" };
    } catch {
      // fall through to local storage
    }
  }

  const baseDir = getLocalStorageDir();
  const dsDir = path.join(baseDir, "datasets", "default");
  const kvsDir = path.join(baseDir, "key_value_stores", "default");
  await fs.mkdir(dsDir, { recursive: true });
  await fs.mkdir(kvsDir, { recursive: true });
  await fs.writeFile(path.join(dsDir, "000000001.json"), JSON.stringify(item, null, 2), "utf8");
  await fs.writeFile(path.join(kvsDir, "OUTPUT.json"), JSON.stringify(item, null, 2), "utf8");
  return { storage: "local-fs", datasetDir: dsDir, kvsDir };
}

// --- Tool Dispatcher & MCP JSON-RPC 2.0 Handler ------------------------------------------------

export async function executeToolCall(name, args = {}) {
  switch (name) {
    case "scan_solana_token_risk":
      return scanSolanaTokenRisk(args);
    case "audit_spl_mint_authorities":
      return auditSplMintAuthorities(args);
    case "scan_coingecko_longtail_pools":
      return scanCoingeckoLongtailPools(args);
    case "analyze_perp_pmamm_hedge":
      return analyzePerpPmammHedge(args);
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

export async function handleJsonRpcMessage(req, context = {}) {
  if (!req || typeof req !== "object" || req.jsonrpc !== "2.0" || !req.method) {
    return {
      jsonrpc: "2.0",
      id: req?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 Request" },
    };
  }

  const { id, method, params } = req;
  const requestId = context.requestId || "";

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }

  try {
    if (method === "initialize") {
      const requestedVersion = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : "2024-11-05";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: TOOLS },
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing params.name in tools/call" },
        };
      }

      const data = await executeToolCall(toolName, toolArgs);
      const chargeReceipt = await safeChargeEvent({
        eventName: "tool-call",
        count: 1,
        requestId,
      });

      const isError = data?.status === "upstream_error" || data?.status === "invalid_input";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ...data, _billing: chargeReceipt }, null, 2),
            },
          ],
          isError,
        },
      };
    }

    if (id === undefined || id === null) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    if (id === undefined || id === null) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: err?.message || String(err) },
    };
  }
}

// --- Mode 1: Standard Apify Actor Batch Runner -------------------------------------------------

export async function runBatchActor(explicitInput = null) {
  const sdkActor = await getOptionalApifySdk();
  if (sdkActor && typeof sdkActor.init === "function") {
    try {
      await sdkActor.init();
    } catch {
      // Safe offline continuation
    }
  }

  const input = explicitInput ?? (await readActorInput());
  const startCharge = await safeChargeEvent({ eventName: "actor-start", count: 1 });

  const toolName = input.tool || "scan_coingecko_longtail_pools";
  const toolArgs = {
    queryOrPoolAddress: input.queryOrPoolAddress || "SOL",
    mintAddress: input.mintAddress || "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    mode: input.poolMode || input.mode || "trending",
    minLiquidityUsd: input.minLiquidityUsd ?? 10000,
    maxRiskScore: input.maxRiskScore ?? 75,
    dangerLevels: input.dangerLevels,
    limit: input.limit ?? 15,
    asset: input.asset || "SOL",
    side: input.side || "long",
    collateralUsd: input.collateralUsd ?? 500,
    leverage: input.leverage ?? 10,
    strikePrice: input.strikePrice,
    targetClosePrice: input.targetClosePrice,
    intradayWickDropPct: input.intradayWickDropPct ?? 9.5,
    timeRemainingDays: input.timeRemainingDays ?? 7,
    annualVolPct: input.annualVolPct,
    allowFallback: Boolean(input.allowFallback),
    coingeckoApiKey: input.coingeckoApiKey || "",
    solanaRpcUrl: input.solanaRpcUrl || "",
  };

  const result = await executeToolCall(toolName, toolArgs);
  const toolCharge = await safeChargeEvent({ eventName: "tool-call", count: 1 });

  const record = {
    actor: SERVER_INFO.name,
    version: SERVER_INFO.version,
    mode: "batch",
    toolExecuted: toolName,
    billingReceipts: [startCharge, toolCharge],
    result,
    completedAt: new Date().toISOString(),
  };

  const storageInfo = await writeActorOutputs(record);

  if (sdkActor && typeof sdkActor.exit === "function" && !explicitInput) {
    try {
      await sdkActor.exit();
    } catch {
      // Safe offline continuation
    }
  }

  return { record, storageInfo };
}

// --- Mode 2: Apify Standby / MCP Streamable HTTP + SSE Server ----------------------------------

function readRequestBody(req, maxBytes = 1_048_576) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, accept, authorization, mcp-session-id, x-actor-request-id",
    ...extraHeaders,
  });
  res.end(body);
}

export function createStandbyHttpServer() {
  const sseSessions = new Map();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();
    const requestId = String(req.headers["x-actor-request-id"] || "");

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        "access-control-allow-headers": "content-type, accept, authorization, mcp-session-id, x-actor-request-id",
      });
      res.end();
      return;
    }

    // Health & Apify Standby readiness probe (never charges!)
    if (method === "GET" && (pathname === "/" || pathname === "/health")) {
      return sendJson(res, 200, {
        status: "ok",
        server: SERVER_INFO,
        apifyMetaOrigin: process.env.APIFY_META_ORIGIN || "LOCAL",
        mcpEndpoint: "/mcp",
        sseEndpoint: "/sse",
        tools: TOOLS.map((t) => t.name),
      });
    }

    // Legacy SSE stream (/sse) or Streamable HTTP GET /mcp SSE listener
    if (method === "GET" && (pathname === "/sse" || pathname === "/mcp")) {
      const sessionId = crypto.randomUUID();
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "access-control-allow-origin": "*",
        "mcp-session-id": sessionId,
      });

      const endpointUrl = `/messages?sessionId=${encodeURIComponent(sessionId)}`;
      res.write(`event: endpoint\ndata: ${endpointUrl}\n\n`);

      const keepAlive = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 20_000);

      sseSessions.set(sessionId, { res, keepAlive });
      req.on("close", () => {
        clearInterval(keepAlive);
        sseSessions.delete(sessionId);
      });
      return;
    }

    if (method === "DELETE" && pathname === "/mcp") {
      const sid = String(req.headers["mcp-session-id"] || "");
      const session = sseSessions.get(sid);
      if (session) {
        clearInterval(session.keepAlive);
        session.res.end();
        sseSessions.delete(sid);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // Legacy SSE message POST (/messages?sessionId=...)
    if (method === "POST" && pathname === "/messages") {
      const sid = url.searchParams.get("sessionId") || "";
      const session = sseSessions.get(sid);
      let bodyStr = "";
      try {
        bodyStr = await readRequestBody(req);
        const rpcReq = JSON.parse(bodyStr);
        const rpcRes = await handleJsonRpcMessage(rpcReq, { requestId });
        if (rpcRes && session && !session.res.writableEnded) {
          session.res.write(`event: message\ndata: ${JSON.stringify(rpcRes)}\n\n`);
        }
        return sendJson(res, 202, rpcRes || { ok: true });
      } catch (err) {
        return sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err?.message || "Parse error" },
        });
      }
    }

    // Streamable HTTP MCP endpoint (/mcp)
    if (method === "POST" && pathname === "/mcp") {
      try {
        const bodyStr = await readRequestBody(req);
        const parsed = JSON.parse(bodyStr);
        const sessionHeader = String(req.headers["mcp-session-id"] || "") || crypto.randomUUID();
        const wantsSse = String(req.headers.accept || "").includes("text/event-stream") &&
          !String(req.headers.accept || "").includes("application/json");

        if (Array.isArray(parsed)) {
          const results = [];
          for (const item of parsed) {
            const out = await handleJsonRpcMessage(item, { requestId });
            if (out) results.push(out);
          }
          if (!results.length) {
            res.writeHead(202, { "mcp-session-id": sessionHeader });
            res.end();
            return;
          }
          return sendJson(res, 200, results, { "mcp-session-id": sessionHeader });
        }

        const responsePayload = await handleJsonRpcMessage(parsed, { requestId });
        if (!responsePayload) {
          res.writeHead(202, { "mcp-session-id": sessionHeader });
          res.end();
          return;
        }

        if (wantsSse) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            "mcp-session-id": sessionHeader,
          });
          res.write(`event: message\ndata: ${JSON.stringify(responsePayload)}\n\n`);
          res.end();
          return;
        }

        return sendJson(res, 200, responsePayload, { "mcp-session-id": sessionHeader });
      } catch (err) {
        return sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err?.message || "Invalid JSON payload" },
        });
      }
    }

    return sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
  });

  return server;
}

export async function startStandbyServer({
  port = Number(process.env.ACTOR_WEB_SERVER_PORT || process.env.APIFY_CONTAINER_PORT || process.env.PORT || 3000),
  host = "0.0.0.0",
} = {}) {
  const sdkActor = await getOptionalApifySdk();
  if (sdkActor && typeof sdkActor.init === "function") {
    try {
      await sdkActor.init();
    } catch {
      // Safe offline continuation
    }
  }

  const server = createStandbyHttpServer();
  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return { server, port: actualPort, url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${actualPort}` };
}

// --- Mode 3: Local Stdio MCP Server ------------------------------------------------------------

export function startStdioServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed);
      const res = await handleJsonRpcMessage(req);
      if (res) process.stdout.write(JSON.stringify(res) + "\n");
    } catch {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n"
      );
    }
  });
}

// --- Direct CLI Entrypoint Guard ---------------------------------------------------------------

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const args = new Set(process.argv.slice(2));
  const isStandby =
    process.env.APIFY_META_ORIGIN === "STANDBY" || args.has("--standby") || args.has("--http");
  const isStdio = args.has("--stdio");

  if (isStdio) {
    startStdioServer();
  } else if (isStandby) {
    startStandbyServer()
      .then(({ url }) => {
        console.log(`[${SERVER_INFO.name}] Standby MCP Server listening on ${url} (MCP: ${url}/mcp, SSE: ${url}/sse)`);
      })
      .catch((err) => {
        console.error("Failed to start Standby MCP server:", err);
        process.exitCode = 1;
      });
  } else {
    runBatchActor()
      .then(({ storageInfo }) => {
        console.log(`[${SERVER_INFO.name}] Batch Actor run completed ->`, JSON.stringify(storageInfo));
      })
      .catch((err) => {
        console.error("Batch Actor run failed:", err);
        process.exitCode = 1;
      });
  }
}
