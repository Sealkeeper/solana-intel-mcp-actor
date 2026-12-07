# Solana Onchain Risk & Perp-Edge MCP Server

**Zero-Bloat, Live-Data Solana Rug-Risk Firewall, SPL Mint Auditor & Perp-vs-Binary Hedge Intelligence for AI Trading Agents.**

Built on pure **Node.js 22** with **zero third-party runtime dependencies**, this Apify Actor runs in two modes out of the box:
1. **Apify Standby MCP Server** (Streamable HTTP `/mcp` + Legacy SSE `/sse` JSON-RPC 2.0) for Claude Desktop, Cursor, Windsurf, LangChain, and autonomous trading agents.
2. **Standard Apify Batch Actor** writing structured intelligence directly to Apify Dataset & Key-Value Store.

---

## Why AI Agents Pay for This MCP Server (Zero Hallucinations)

Autonomous trading agents lose capital when they rely on stale training weights or fragile web scrapers. Every tool in this server queries **live onchain and market infrastructure** in real time:

- **Solana Mainnet-Beta JSON-RPC** (`getAccountInfo` `jsonParsed`, `getTokenSupply`, `getTokenLargestAccounts`) with multi-RPC failover.
- **CoinGecko Onchain / GeckoTerminal v2 API** (zero-config public tier or Pro Analyst API via `COINGECKO_API_KEY`).
- **Hyperliquid Info API** (`metaAndAssetCtxs` for live mark price, oracle price, 1h/8h/APR funding rates, open interest, and 24h volume).

---

## 4 Live MCP Tools Included

| Tool Name | Live Data Source | What It Computes |
| :--- | :--- | :--- |
| **`scan_solana_token_risk`** | CoinGecko Onchain DEX + Solana RPC | Live DEX price, liquidity, 24h volume, buy/sell ratio + **7-Factor Continuous Rug-Risk Score (0–100)**, Alpha Score, and pre-trade agent guardrail (`APPROVE_GUARDED_ENTRY`, `MONITOR_SMALL_PROBE`, `RESTRICT_HUMAN_REVIEW`, `BLOCK_EXECUTION`). |
| **`audit_spl_mint_authorities`** | Solana Mainnet-Beta JSON-RPC | Verifies `mintAuthority`, `freezeAuthority`, Token vs Token-2022 program, total supply, Top-1/Top-5/Top-10 holder concentration, and Holder HHI. |
| **`scan_coingecko_longtail_pools`** | CoinGecko Onchain `/trending_pools` & `/new_pools` | Pulls live Solana pools, computes **Market & Filtered Liquidity Gini Coefficient**, Top-3 liquidity share, and filters by min liquidity, max risk score, and danger tier (`LOW`, `MODERATE`, `HIGH`, `CRITICAL`). |
| **`analyze_perp_pmamm_hedge`** | Hyperliquid Info API + CoinGecko Spot | Live mark/oracle basis & funding APR, exact **perp liquidation threshold vs non-liquidatable pm-AMM binary option payoff** under intraday wicks, Black-Scholes digital Greeks, and exact **delta-hedge perp sizing**. |

---

## Pay-Per-Event Pricing (80% Developer Revenue Share)

Configured via `.actor/pay_per_event.json` for instant activation in **Apify Console → Monetization → Pay per event**:

| Event Name | Trigger | Suggested Price (USD) |
| :--- | :--- | :--- |
| `actor-start` | Batch Actor initialization (Standby readiness probes are **never** charged) | `$0.010` |
| `tool-call` | Single MCP tool execution (`tools/call` or batch run) | `$0.025` |

---

## Quick Connect: Claude Desktop & Cursor

### Option A: Hosted Apify Standby MCP (Streamable HTTP)

Replace `<YOUR_USERNAME>` and `<YOUR_APIFY_TOKEN>` with your Apify account details:

```json
{
  "mcpServers": {
    "solana-intel-mcp": {
      "url": "https://<YOUR_USERNAME>--solana-onchain-risk-perp-mcp.apify.actor/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_APIFY_TOKEN>"
      }
    }
  }
}
```

### Option B: Local Stdio (Zero-Config, Free Local Execution)

```json
{
  "mcpServers": {
    "solana-intel-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/apify_solana_intel_mcp/src/main.mjs", "--stdio"],
      "env": {
        "SOLANA_RPC_URL": "https://api.mainnet-beta.solana.com"
      }
    }
  }
}
```

---

## Local Development & Verification

```bash
# Run full live-data + deterministic + HTTP Standby + Batch Dataset test suite
npm test

# Start Apify Standby MCP HTTP/SSE server locally (http://127.0.0.1:3000/mcp)
APIFY_META_ORIGIN=STANDBY npm start

# Run Standard Apify Batch Actor locally (writes ./storage/datasets/default/000000001.json)
npm start
```

---

## Free MCP Directory Submission Templates

This repository ships ready-to-submit manifests for both **Glama.ai** and **Smithery.ai**:

### `glama.json` (Glama MCP Directory)

```json
{
  "$schema": "https://glama.ai/mcp/schemas/server.json",
  "maintainers": ["Sealkeeper"],
  "name": "solana-onchain-risk-perp-mcp",
  "version": "1.0.0",
  "description": "Zero-bloat Solana Onchain Risk & Perp-Edge MCP Server: live SPL mint authority audits, 7-factor CoinGecko DEX rug-risk scoring, liquidity Gini scanning, and Hyperliquid perp vs pm-AMM binary hedge analysis.",
  "type": "mcp_server",
  "status": "active"
}
```

### `smithery.yaml` (Smithery.ai Registry)

```yaml
startCommand:
  type: stdio
  configSchema:
    type: object
    properties:
      solanaRpcUrl:
        type: string
        title: "Solana RPC URL"
        default: "https://api.mainnet-beta.solana.com"
        description: "Optional custom Solana Mainnet-Beta JSON-RPC endpoint."
      coingeckoApiKey:
        type: string
        title: "CoinGecko Pro API Key"
        description: "Optional CoinGecko Pro Analyst API key."
  commandFunction: |-
    (config) => ({
      command: "node",
      args: ["src/main.mjs", "--stdio"],
      env: {
        ...(config.solanaRpcUrl ? { SOLANA_RPC_URL: config.solanaRpcUrl } : {}),
        ...(config.coingeckoApiKey ? { COINGECKO_API_KEY: config.coingeckoApiKey } : {})
      }
    })
```

---

## License

MIT
