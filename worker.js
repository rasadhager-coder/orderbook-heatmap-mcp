const shortSrc = (s) =>
  s === "ok" ? "ok" : String(s || "err").replace(/^HTTP\s+/i, "");

const fmtWall = (w) => {
  const pTag = w.wall_type
    ? "|" + (w.wall_type === "PERSISTENT" ? "P" : w.wall_type === "MODERATE" ? "M" : "F")
    : "";
  return `${w.price_bucket}(${fmtSigned(w.dist_pct)}%/${fmtUsd(w.total_usd)}/${w.exchanges}ex${pTag})`;
};

function formatCompactCoin(d) {
  const src = Object.entries(d?.sources_status || {})
    .map(([k, v]) => `${EX_SHORT[k] || k}:${shortSrc(v)}`)
    .join(" ");

  if (!d?.ok) {
    return `[${d?.symbol || "?"}] ERR ${d?.error || "failed"} | src: ${src}`;
  }

  const ts = String(d.timestamp || "").slice(11, 19);
  const lines = [
    `[${d.symbol}] px:${d.ref_price} | ${ts}Z | bkt:${d.bucket_bps}bps | src:${src} | kv:${d.kv_history_enabled ? "on" : "off"}${d.cached ? " | c" : ""}`,
  ];

  const cov = Object.entries(d.depth_coverage || {})
    .map(([ex, c]) => `${EX_SHORT[ex] || ex}[${c.bid_range_pct}/${fmtSigned(c.ask_range_pct, 2)}% s${c.spread_bps}]`)
    .join(" ");
  if (cov) lines.push(`COV: ${cov}`);

  const imb = (d.imbalance || [])
    .map((b) => `${b.range_pct}:${b.ratio_bid_ask}(${fmtSigned(b.imbalance_pct, 1)}%)`)
    .join(" ");
  if (imb) lines.push(`IMB: ${imb}`);

  lines.push(`BID: ${(d.top_bid_walls || []).map(fmtWall).join(" ") || "-"}`);
  lines.push(`ASK: ${(d.top_ask_walls || []).map(fmtWall).join(" ") || "-"}`);

  if (d.hl_wide_walls) {
    const wb = (d.hl_wide_walls.bids || [])
      .map((l) => `${l.px}(${fmtSigned(l.dist_pct)}%/${fmtUsd(l.usd)})`)
      .join(" ");
    const wa = (d.hl_wide_walls.asks || [])
      .map((l) => `${l.px}(${fmtSigned(l.dist_pct)}%/${fmtUsd(l.usd)})`)
      .join(" ");
    lines.push(`HLwB: ${wb || "-"}`);
    lines.push(`HLwA: ${wa || "-"}`);
  }

  const f = d.hl_recent_taker_flow;
  if (f) {
    const plus = f.net_delta_usd > 0 ? "+" : "";
    lines.push(
      `FLOW hl(${f.window_sec}s/${f.trades_count}tr): ${plus}${fmtUsd(f.net_delta_usd)} B/S:${f.buy_sell_ratio}`
    );
  }

  const drv = d.derivatives;
  if (drv) {
    const exOi = Object.entries(drv.by_exchange || {})
      .map(([ex, v]) => `${EX_SHORT[ex] || ex}:${fmtUsd(v.oi_usd)}`)
      .join(" ");
    lines.push(
      `DRV: OI ${fmtUsd(drv.total_oi_usd)} | F8h ${fmtSigned(drv.oi_weighted_funding_8h_pct, 4)}%(${fmtSigned(drv.oi_weighted_funding_apr_pct, 1)}%apr) | ${exOi}`
    );
  }

  const lp = d.liquidation_proxy;
  if (lp) {
    lines.push(`LIQ*: ${lp.bias} L${lp.long_share_est_pct}%/S${lp.short_share_est_pct}%`);
    lines.push(
      `  L: ${(lp.long_liq_zones || []).map((z) => `${z.leverage}@${z.est_price}(${fmtUsd(z.est_oi_at_risk_usd)})`).join(" ")}`
    );
    lines.push(
      `  S: ${(lp.short_liq_zones || []).map((z) => `${z.leverage}@${z.est_price}(${fmtUsd(z.est_oi_at_risk_usd)})`).join(" ")}`
    );
  }

  return lines.join("\n");
}

function formatCompactBatch(b) {
  const ts = String(b?.timestamp || "").slice(11, 19);
  const head = `=== HEATMAP BATCH ${ts}Z | mode:${b.mode} | n:${b.count} ===`;
  const body = (b.results || []).map(formatCompactCoin).join("\n\n");
  return `${head}\n${body}\n\n${COMPACT_LEGEND}`;
}

// ---------- MCP JSON-RPC 2.0 HANDLER (STATELESS) ----------

const MCP_TOOLS = [
  {
    name: "orderbook_heatmap",
    description:
      "Realtime aggregated order book walls (Hyperliquid + OKX + Bybit), multi-horizon imbalance, HL taker delta, OI, normalized 8h funding, dan proxy zona likuidasi untuk 1 aset crypto.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Ticker crypto, misal BTC, ETH, SOL, HYPE" },
        bucket_bps: { type: "number", description: "Lebar bucket harga dalam bps (default 25 = 0.25%)" },
        top: { type: "number", description: "Jumlah top bid/ask wall (default 6)" },
        compact: { type: "boolean", description: "Output teks padat hemat token (default true). Set false untuk JSON." },
      },
      required: ["symbol"],
    },
  },
  {
    name: "orderbook_batch",
    description:
      "One-shot order book heatmap + OI/funding scan untuk watchlist hingga 7 aset crypto (otomatis hemat subrequest).",
    inputSchema: {
      type: "object",
      properties: {
        symbols: { type: "string", description: "Comma-separated, default BTC,ETH,SOL,HYPE" },
        bucket_bps: { type: "number", description: "Lebar bucket dalam bps (default 25)" },
        top: { type: "number", description: "Top walls per sisi (default 5)" },
        compact: { type: "boolean", description: "Output teks padat hemat token (default true). Set false untuk JSON." },
      },
    },
  },
];

async function handleMcp(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const { id, method, params } = body || {};

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  if (method === "initialize") {
    return jsonResp({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "orderbook-heatmap-mcp", version: "1.0.0" },
      },
    });
  }

  if (method === "tools/list") {
    return jsonResp({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const args = params?.arguments || {};
    const useCompact = args.compact !== false;
    let text;

    if (toolName === "orderbook_heatmap") {
      const data = await analyzeCoin(
        args.symbol || "BTC",
        { bucketBps: args.bucket_bps || 25, topN: args.top || 6, includeExtras: true },
        env
      );
      text = useCompact
        ? `${formatCompactCoin(data)}\n${COMPACT_LEGEND}`
        : JSON.stringify(data);
    } else if (toolName === "orderbook_batch") {
      const data = await analyzeBatch(
        args.symbols || DEFAULT_WATCHLIST.join(","),
        { bucketBps: args.bucket_bps || 25, topN: args.top || 5 },
        env
      );
      text = useCompact ? formatCompactBatch(data) : JSON.stringify(data);
    } else {
      return jsonResp({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      });
    }

    return jsonResp({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text }],
      },
    });
  }

  return jsonResp({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

// ---------- ENTRYPOINT ----------

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const compactFlag = ["1", "true", "text"].includes(
      (url.searchParams.get("compact") || "").toLowerCase()
    );

    if (path === "/mcp" && request.method === "POST") {
      return handleMcp(request, env);
    }

    if (path === "/" || path === "/health") {
      return jsonResp({
        service: "orderbook-heatmap-mcp",
        status: "ok",
        kv_history_bound: Boolean(env?.HEATMAP_KV),
        endpoints: [
          "GET /heatmap?symbol=BTC&bucket_bps=25&top=6&compact=1",
          "GET /batch?symbols=BTC,ETH,SOL,HYPE&bucket_bps=25&top=5&compact=1",
          "GET /history?symbol=BTC",
          "POST /mcp",
        ],
      });
    }

    if (path === "/heatmap" || path === "/scan") {
      const symbol = url.searchParams.get("symbol") || "BTC";
      const bucketBps = Number(url.searchParams.get("bucket_bps") || 25);
      const topN = Number(url.searchParams.get("top") || 6);
      const lite = url.searchParams.get("lite") === "1";
      const data = await analyzeCoin(symbol, { bucketBps, topN, includeExtras: !lite }, env);
      if (compactFlag) {
        return textResp(`${formatCompactCoin(data)}\n${COMPACT_LEGEND}`, data.ok ? 200 : 502, 5);
      }
      return jsonResp(data, data.ok ? 200 : 502, 5);
    }

    if (path === "/batch") {
      const symbols = url.searchParams.get("symbols") || DEFAULT_WATCHLIST.join(",");
      const bucketBps = Number(url.searchParams.get("bucket_bps") || 25);
      const topN = Number(url.searchParams.get("top") || 5);
      const lite = url.searchParams.get("lite") === "1";
      const data = await analyzeBatch(symbols, { bucketBps, topN, lite }, env);
      if (compactFlag) {
        return textResp(formatCompactBatch(data), 200, 5);
      }
      return jsonResp(data, 200, 5);
    }

    if (path === "/history") {
      const symbol = (url.searchParams.get("symbol") || "BTC").toUpperCase();
      const hist = await readHistory(env);
      if (hist === null) {
        return jsonResp(
          { ok: false, error: "HEATMAP_KV belum di-bind di wrangler.toml" },
          400
        );
      }
      return jsonResp({ ok: true, symbol, snapshots: hist[symbol] || null });
    }

    return jsonResp({ error: "Not found" }, 404);
  },

  // Cron opsional: simpan ringkasan top walls 4 koin ke 1 KV key untuk deteksi spoofing
  async scheduled(_event, env) {
    if (!env?.HEATMAP_KV) return;
    const prev = (await readHistory(env)) || {};
    const nowIso = new Date().toISOString();

    const batch1 = await analyzeBatch("BTC,ETH", { bucketBps: 25, topN: 5, lite: true, skipCache: true }, env);
    const batch2 = await analyzeBatch("SOL,HYPE", { bucketBps: 25, topN: 5, lite: true, skipCache: true }, env);
    const all = [...batch1.results, ...batch2.results];

    for (const r of all) {
      if (!r.ok) continue;
      if (!prev[r.symbol]) prev[r.symbol] = { bids: [], asks: [] };
      prev[r.symbol].bids.push({
        t: nowIso,
        px: r.ref_price,
        prices: r.top_bid_walls.map((w) => w.price_bucket),
      });
      prev[r.symbol].asks.push({
        t: nowIso,
        px: r.ref_price,
        prices: r.top_ask_walls.map((w) => w.price_bucket),
      });
      if (prev[r.symbol].bids.length > MAX_HISTORY_SNAPSHOTS) {
        prev[r.symbol].bids = prev[r.symbol].bids.slice(-MAX_HISTORY_SNAPSHOTS);
      }
      if (prev[r.symbol].asks.length > MAX_HISTORY_SNAPSHOTS) {
        prev[r.symbol].asks = prev[r.symbol].asks.slice(-MAX_HISTORY_SNAPSHOTS);
      }
    }

    await env.HEATMAP_KV.put(KV_KEY, JSON.stringify(prev));
  },
};
