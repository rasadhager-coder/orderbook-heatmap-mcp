/**
 * All-in-One Crypto Order Book Heatmap & Liquidation Proxy Worker
 * Sources: Hyperliquid (raw + wide + recentTrades) + OKX (SWAP + ctVal + OI + Funding) + Bybit (linear + ticker)
 * Endpoints:
 *   GET  /health
 *   GET  /heatmap?symbol=BTC&bucket_bps=25&top=6[&lite=1][&compact=1]
 *   GET  /batch?symbols=BTC,ETH,SOL,HYPE&bucket_bps=25&top=5[&lite=1][&compact=1]
 *   GET  /history?symbol=BTC
 *   POST /mcp   (Stateless JSON-RPC 2.0 MCP endpoint, default compact text)
 */

const UA = "Mozilla/5.0 (compatible; CF-Orderbook-Heatmap/1.0)";
const DEFAULT_WATCHLIST = ["BTC", "ETH", "SOL", "HYPE"];
const KV_KEY = "wall_history_v1";
const MAX_HISTORY_SNAPSHOTS = 24; // 24 x 15m cron = 6 jam riwayat tembok

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
};

// Isolate-level warm cache (hemat subrequest & rate limit)
const mem = {
  hlMeta: { ts: 0, data: null },     // TTL 15s
  okxInst: { ts: 0, data: null },    // TTL 1h
  resp: new Map(),                   // TTL 10s
};

const roundNum = (n, d = 2) => {
  if (!Number.isFinite(n)) return null;
  const f = 10 ** d;
  return Math.round(n * f) / f;
};

const priceDecimals = (px) => {
  if (px >= 10000) return 1;
  if (px >= 1000) return 2;
  if (px >= 10) return 3;
  if (px >= 1) return 4;
  return 6;
};

async function fetchJson(url, options = {}, timeoutMs = 4500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: ctrl.signal,
      headers: {
        "User-Agent": UA,
        Accept: "application/json",
        ...(options.headers || {}),
      },
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const text = await res.text();
    try {
      return { ok: true, status: res.status, data: JSON.parse(text) };
    } catch {
      return { ok: false, status: res.status, error: "NON_JSON_BODY" };
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err?.name === "AbortError" ? "TIMEOUT" : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function jsonResp(payload, status = 200, cacheSec = 0) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheSec > 0 ? `public, max-age=${cacheSec}` : "no-store",
      ...CORS_HEADERS,
    },
  });
}

// ---------- SHARED CACHED METADATA ----------

async function getHlMetaMap() {
  const now = Date.now();
  if (mem.hlMeta.data && now - mem.hlMeta.ts < 15_000) return mem.hlMeta.data;

  const r = await fetchJson("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs" }),
  });

  if (!r.ok || !Array.isArray(r.data) || r.data.length < 2) {
    return { ok: false, error: r.error || "BAD_HL_META", map: {} };
  }

  const [meta, ctxs] = r.data;
  const map = {};
  (meta?.universe || []).forEach((u, i) => {
    const c = ctxs[i];
    if (!u?.name || !c) return;
    const markPx = Number(c.markPx || c.midPx || 0);
    const oiCoin = Number(c.openInterest || 0);
    const funding1h = Number(c.funding || 0);
    map[u.name.toUpperCase()] = {
      mark_px: markPx,
      oracle_px: Number(c.oraclePx || 0),
      oi_usd: oiCoin * markPx,
      oi_coin: oiCoin,
      funding_1h: funding1h,
      funding_8h: funding1h * 8,
      funding_apr_pct: funding1h * 24 * 365 * 100,
      vol_24h_usd: Number(c.dayNtlVlm || 0),
      premium: Number(c.premium || 0),
    };
  });

  const out = { ok: true, map };
  mem.hlMeta = { ts: now, data: out };
  return out;
}

async function getOkxCtValMap() {
  const now = Date.now();
  if (mem.okxInst.data && now - mem.okxInst.ts < 3_600_000) return mem.okxInst.data;

  const r = await fetchJson("https://www.okx.com/api/v5/public/instruments?instType=SWAP");
  if (!r.ok || r.data?.code !== "0" || !Array.isArray(r.data?.data)) {
    return { ok: false, error: r.error || r.data?.msg || "BAD_OKX_INST", map: {} };
  }

  const map = {};
  for (const inst of r.data.data) {
    if (inst?.instId && inst.instId.endsWith("-USDT-SWAP")) {
      map[inst.instId] = Number(inst.ctVal || 1);
    }
  }

  const out = { ok: true, map };
  mem.okxInst = { ts: now, data: out };
  return out;
}

// ---------- PER-COIN EXCHANGE FETCHERS ----------

async function fetchHyperliquidCoin(coin, includeExtras) {
  const jobs = [
    fetchJson("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "l2Book", coin }),
    }),
  ];

  if (includeExtras) {
    jobs.push(
      fetchJson("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "l2Book", coin, nSigFigs: 4 }),
      }),
      fetchJson("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "recentTrades", coin }),
      })
    );
  }

  const [rawRes, wideRes, tradesRes] = await Promise.all(jobs);
  if (!rawRes.ok || !Array.isArray(rawRes.data?.levels)) {
    return { ok: false, exchange: "hyperliquid", error: rawRes.error || "NO_BOOK" };
  }

  const parseLevels = (arr) =>
    (arr || [])
      .map((l) => {
        const px = Number(l.px);
        const sz = Number(l.sz);
        return { px, sz, usd: px * sz, n: Number(l.n || 1) };
      })
      .filter((x) => x.px > 0 && x.usd > 0);

  const bids = parseLevels(rawRes.data.levels[0]);
  const asks = parseLevels(rawRes.data.levels[1]);
  if (!bids.length || !asks.length) {
    return { ok: false, exchange: "hyperliquid", error: "EMPTY_BOOK" };
  }

  const bestBid = bids[0].px;
  const bestAsk = asks[0].px;
  const mid = (bestBid + bestAsk) / 2;

  // HL wide book (dipisah agar tidak double-count dengan raw)
  let wide = null;
  if (wideRes?.ok && Array.isArray(wideRes.data?.levels)) {
    wide = {
      bids: parseLevels(wideRes.data.levels[0]),
      asks: parseLevels(wideRes.data.levels[1]),
    };
  }

  // Recent trades taker delta
  let flow = null;
  if (tradesRes?.ok && Array.isArray(tradesRes.data) && tradesRes.data.length > 0) {
    let buyUsd = 0;
    let sellUsd = 0;
    let minTs = Infinity;
    let maxTs = 0;
    for (const t of tradesRes.data) {
      const usd = Number(t.px) * Number(t.sz);
      if (!Number.isFinite(usd)) continue;
      if (t.side === "B") buyUsd += usd;
      else if (t.side === "A") sellUsd += usd;
      const ts = Number(t.time || 0);
      if (ts > 0) {
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;
      }
    }
    const windowSec = minTs < Infinity && maxTs >= minTs ? Math.round((maxTs - minTs) / 1000) : 0;
    flow = {
      trades_count: tradesRes.data.length,
      window_sec: windowSec,
      taker_buy_usd: roundNum(buyUsd, 0),
      taker_sell_usd: roundNum(sellUsd, 0),
      net_delta_usd: roundNum(buyUsd - sellUsd, 0),
      buy_sell_ratio: roundNum(sellUsd > 0 ? buyUsd / sellUsd : buyUsd > 0 ? 99 : 1, 2),
    };
  }

  return {
    ok: true,
    exchange: "hyperliquid",
    best_bid: bestBid,
    best_ask: bestAsk,
    mid,
    spread_bps: roundNum(((bestAsk - bestBid) / mid) * 10000, 2),
    bids,
    asks,
    wide,
    flow,
  };
}

async function fetchOkxCoin(coin, ctValMap) {
  const instId = `${coin}-USDT-SWAP`;
  const [bookRes, oiRes, fundRes] = await Promise.all([
    fetchJson(`https://www.okx.com/api/v5/market/books?instId=${instId}&sz=400`),
    fetchJson(`https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=${instId}`),
    fetchJson(`https://www.okx.com/api/v5/public/funding-rate?instId=${instId}`),
  ]);

  const b = bookRes.data?.data?.[0];
  if (!bookRes.ok || bookRes.data?.code !== "0" || !b) {
    return {
      ok: false,
      exchange: "okx",
      error: bookRes.error || bookRes.data?.msg || "NO_PAIR",
    };
  }

  // Konversi kontrak OKX -> koin pakai ctVal
  const ctVal = ctValMap[instId];
  if (!ctVal) {
    return { ok: false, exchange: "okx", error: "MISSING_CTVAL" };
  }

  const parse = (arr) =>
    (arr || [])
      .map((l) => {
        const px = Number(l[0]);
        const contracts = Number(l[1]);
        const szCoin = contracts * ctVal;
        return { px, sz: szCoin, usd: px * szCoin, n: Number(l[3] || 1) };
      })
      .filter((x) => x.px > 0 && x.usd > 0);

  const bids = parse(b.bids);
  const asks = parse(b.asks);
  if (!bids.length || !asks.length) {
    return { ok: false, exchange: "okx", error: "EMPTY_BOOK" };
  }

  const bestBid = bids[0].px;
  const bestAsk = asks[0].px;
  const mid = (bestBid + bestAsk) / 2;

  const oiData = oiRes.ok && oiRes.data?.code === "0" ? oiRes.data.data?.[0] : null;
  const oiUsd = oiData
    ? Number(oiData.oiUsd || 0) || Number(oiData.oiCcy || 0) * mid
    : null;

  const fData = fundRes.ok && fundRes.data?.code === "0" ? fundRes.data.data?.[0] : null;
  const funding8h = fData ? Number(fData.fundingRate || 0) : null;

  return {
    ok: true,
    exchange: "okx",
    ct_val: ctVal,
    best_bid: bestBid,
    best_ask: bestAsk,
    mid,
    spread_bps: roundNum(((bestAsk - bestBid) / mid) * 10000, 2),
    bids,
    asks,
    oi_usd: oiUsd,
    funding_8h: funding8h,
    funding_apr_pct: funding8h !== null ? funding8h * 3 * 365 * 100 : null,
  };
}

async function fetchBybitCoin(coin) {
  const symbol = `${coin}USDT`;
  const [bookRes, tickerRes] = await Promise.all([
    fetchJson(`https://api.bybit.com/v5/market/orderbook?category=linear&symbol=${symbol}&limit=500`),
    fetchJson(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${symbol}`),
  ]);

  const br = bookRes.data?.result;
  if (!bookRes.ok || bookRes.data?.retCode !== 0 || !br?.b?.length || !br?.a?.length) {
    return {
      ok: false,
      exchange: "bybit",
      error: bookRes.error || bookRes.data?.retMsg || "NO_BOOK",
    };
  }

  const parse = (arr) =>
    (arr || [])
      .map((l) => {
        const px = Number(l[0]);
        const sz = Number(l[1]);
        return { px, sz, usd: px * sz, n: 1 };
      })
      .filter((x) => x.px > 0 && x.usd > 0);

  const bids = parse(br.b);
  const asks = parse(br.a);
  const bestBid = bids[0].px;
  const bestAsk = asks[0].px;
  const mid = (bestBid + bestAsk) / 2;

  const t = tickerRes.ok && tickerRes.data?.retCode === 0 ? tickerRes.data?.result?.list?.[0] : null;
  const oiUsd = t ? Number(t.openInterestValue || 0) || Number(t.openInterest || 0) * mid : null;
  const fRaw = t ? Number(t.fundingRate || 0) : null;
  // Bybit linear ticker tidak expose funding interval; mayoritas 8h -> asumsi 8h
  const funding8h = fRaw;

  return {
    ok: true,
    exchange: "bybit",
    best_bid: bestBid,
    best_ask: bestAsk,
    mid,
    spread_bps: roundNum(((bestAsk - bestBid) / mid) * 10000, 2),
    bids,
    asks,
    oi_usd: oiUsd,
    funding_8h: funding8h,
    funding_apr_pct: funding8h !== null ? funding8h * 3 * 365 * 100 : null,
    vol_24h_usd: t ? Number(t.turnover24h || 0) : null,
    mark_px: t ? Number(t.markPrice || 0) : null,
  };
}

// ---------- ANALYTICS: BUCKETING, WALLS, IMBALANCE, LIQ PROXY ----------

function computeBandMetrics(books, refPrice, pct) {
  let bidUsd = 0;
  let askUsd = 0;
  const low = refPrice * (1 - pct);
  const high = refPrice * (1 + pct);
  for (const bk of books) {
    for (const l of bk.bids) if (l.px >= low && l.px <= refPrice) bidUsd += l.usd;
    for (const l of bk.asks) if (l.px >= refPrice && l.px <= high) askUsd += l.usd;
  }
  const total = bidUsd + askUsd;
  return {
    range_pct: `±${roundNum(pct * 100, 2)}%`,
    bid_usd: roundNum(bidUsd, 0),
    ask_usd: roundNum(askUsd, 0),
    ratio_bid_ask: roundNum(askUsd > 0 ? bidUsd / askUsd : bidUsd > 0 ? 99 : 1, 2),
    imbalance_pct: roundNum(total > 0 ? ((bidUsd - askUsd) / total) * 100 : 0, 1),
  };
}

function aggregateWalls(books, side, refPrice, bucketBps, topN) {
  const step = refPrice * (bucketBps / 10000);
  const dec = priceDecimals(refPrice);
  const buckets = new Map();

  for (const bk of books) {
    const levels = side === "bid" ? bk.bids : bk.asks;
    for (const l of levels) {
      // Bid dibulatkan ke bawah, ask ke atas agar tidak melewati mid
      const edge =
        side === "bid"
          ? Math.floor(l.px / step) * step
          : Math.ceil(l.px / step) * step;
      const key = Number(edge.toFixed(dec));
      let rec = buckets.get(key);
      if (!rec) {
        rec = { price_bucket: key, total_usd: 0, breakdown: {} };
        buckets.set(key, rec);
      }
      rec.total_usd += l.usd;
      rec.breakdown[bk.exchange] = (rec.breakdown[bk.exchange] || 0) + l.usd;
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => b.total_usd - a.total_usd)
    .slice(0, topN)
    .map((w) => {
      const exCount = Object.keys(w.breakdown).length;
      const cleanBreakdown = {};
      for (const [k, v] of Object.entries(w.breakdown)) cleanBreakdown[k] = roundNum(v, 0);
      return {
        price_bucket: w.price_bucket,
        dist_pct: roundNum(((w.price_bucket - refPrice) / refPrice) * 100, 2),
        total_usd: roundNum(w.total_usd, 0),
        exchanges: exCount,
        quality: exCount >= 2 ? "MULTI-EX" : "SINGLE-EX",
        breakdown: cleanBreakdown,
      };
    });
}

function buildLiquidationProxy(refPrice, totalOiUsd, weightedFunding8h) {
  if (!refPrice || !totalOiUsd || totalOiUsd <= 0) return null;

  // Bias crowding ringan berdasarkan funding 8h (clamp supaya realistis)
  const fPct = (weightedFunding8h || 0) * 100; // e.g. +0.01% = 0.01
  const tilt = Math.max(-0.25, Math.min(0.25, fPct * 8));
  const longShare = 0.5 + tilt;
  const shortShare = 0.5 - tilt;
  const mmr = 0.005;

  const tiers = [
    { lev: 100, w: 0.08 },
    { lev: 50, w: 0.17 },
    { lev: 25, w: 0.30 },
    { lev: 10, w: 0.28 },
    { lev: 5, w: 0.17 },
  ];
  const dec = priceDecimals(refPrice);

  const longs = tiers.map((t) => ({
    leverage: `${t.lev}x`,
    est_price: roundNum(refPrice * (1 - 1 / t.lev + mmr), dec),
    dist_pct: roundNum((-1 / t.lev + mmr) * 100, 2),
    est_oi_at_risk_usd: roundNum(totalOiUsd * longShare * t.w, 0),
  }));

  const shorts = tiers.map((t) => ({
    leverage: `${t.lev}x`,
    est_price: roundNum(refPrice * (1 + 1 / t.lev - mmr), dec),
    dist_pct: roundNum((1 / t.lev - mmr) * 100, 2),
    est_oi_at_risk_usd: roundNum(totalOiUsd * shortShare * t.w, 0),
  }));

  return {
    bias:
      tilt > 0.04 ? "LONG-CROWDED" : tilt < -0.04 ? "SHORT-CROWDED" : "BALANCED",
    long_share_est_pct: roundNum(longShare * 100, 1),
    short_share_est_pct: roundNum(shortShare * 100, 1),
    long_liq_zones: longs,
    short_liq_zones: shorts,
    note: "Proxy estimasi dari OI + funding 8h (asumsi MMR 0.5%), bukan feed likuidasi resmi.",
  };
}

// ---------- KV PERSISTENCE (ANTI-SPOOFING) ----------

async function readHistory(env) {
  if (!env?.HEATMAP_KV) return null;
  try {
    const raw = await env.HEATMAP_KV.get(KV_KEY, "json");
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return null;
  }
}

function attachPersistence(walls, prevList) {
  if (!Array.isArray(prevList) || !prevList.length) return walls;
  const totalSnaps = prevList.length;
  return walls.map((w) => {
    let seen = 0;
    for (const snap of prevList) {
      const hit = (snap.prices || []).some(
        (p) => Math.abs(p - w.price_bucket) / w.price_bucket <= 0.0035
      );
      if (hit) seen += 1;
    }
    const pct = Math.round((seen / totalSnaps) * 100);
    return {
      ...w,
      persistence: `${seen}/${totalSnaps} (${pct}%)`,
      wall_type: pct >= 60 ? "PERSISTENT" : pct >= 25 ? "MODERATE" : "FRESH/SPOOF?",
    };
  });
}

// ---------- CORE ANALYZER ----------

async function analyzeCoin(coinRaw, opts, env) {
  const coin = String(coinRaw || "BTC").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const bucketBps = Math.max(5, Math.min(200, Number(opts.bucketBps || 25)));
  const topN = Math.max(3, Math.min(12, Number(opts.topN || 6)));
  const includeExtras = opts.includeExtras !== false;

  const cacheKey = `${coin}:${bucketBps}:${topN}:${includeExtras ? 1 : 0}`;
  const cached = mem.resp.get(cacheKey);
  if (!opts.skipCache && cached && Date.now() - cached.ts < 10_000) {
    return { ...cached.data, cached: true };
  }

  const [hlMetaRes, okxInstRes] = await Promise.all([getHlMetaMap(), getOkxCtValMap()]);

  const [hlRes, okxRes, bybitRes] = await Promise.all([
    fetchHyperliquidCoin(coin, includeExtras),
    fetchOkxCoin(coin, okxInstRes.map || {}),
    fetchBybitCoin(coin),
  ]);

  const books = [hlRes, okxRes, bybitRes].filter((x) => x.ok);
  const sourcesStatus = {
    hyperliquid: hlRes.ok ? "ok" : hlRes.error,
    okx: okxRes.ok ? "ok" : okxRes.error,
    bybit: bybitRes.ok ? "ok" : bybitRes.error,
  };

  if (!books.length) {
    return {
      symbol: coin,
      ok: false,
      error: "Semua exchange gagal / pair tidak ditemukan",
      sources_status: sourcesStatus,
      timestamp: new Date().toISOString(),
    };
  }

  // Reference price: rata-rata mid exchange aktif
  const refPrice = books.reduce((s, b) => s + b.mid, 0) / books.length;
  const dec = priceDecimals(refPrice);

  // Agregasi OI & Funding tertimbang OI
  const hlMeta = hlMetaRes.map?.[coin] || null;
  const perpStats = {};
  let totalOiUsd = 0;
  let weightedFundNum = 0;
  let weightedFundDen = 0;

  if (hlMeta && hlMeta.oi_usd > 0) {
    perpStats.hyperliquid = {
      oi_usd: roundNum(hlMeta.oi_usd, 0),
      funding_8h_pct: roundNum(hlMeta.funding_8h * 100, 4),
      funding_apr_pct: roundNum(hlMeta.funding_apr_pct, 2),
      vol_24h_usd: roundNum(hlMeta.vol_24h_usd, 0),
    };
    totalOiUsd += hlMeta.oi_usd;
    weightedFundNum += hlMeta.funding_8h * hlMeta.oi_usd;
    weightedFundDen += hlMeta.oi_usd;
  }

  if (okxRes.ok && okxRes.oi_usd > 0) {
    perpStats.okx = {
      oi_usd: roundNum(okxRes.oi_usd, 0),
      funding_8h_pct: okxRes.funding_8h !== null ? roundNum(okxRes.funding_8h * 100, 4) : null,
      funding_apr_pct: okxRes.funding_apr_pct !== null ? roundNum(okxRes.funding_apr_pct, 2) : null,
    };
    totalOiUsd += okxRes.oi_usd;
    if (okxRes.funding_8h !== null) {
      weightedFundNum += okxRes.funding_8h * okxRes.oi_usd;
      weightedFundDen += okxRes.oi_usd;
    }
  }

  if (bybitRes.ok && bybitRes.oi_usd > 0) {
    perpStats.bybit = {
      oi_usd: roundNum(bybitRes.oi_usd, 0),
      funding_8h_pct: bybitRes.funding_8h !== null ? roundNum(bybitRes.funding_8h * 100, 4) : null,
      funding_apr_pct: bybitRes.funding_apr_pct !== null ? roundNum(bybitRes.funding_apr_pct, 2) : null,
      vol_24h_usd: bybitRes.vol_24h_usd ? roundNum(bybitRes.vol_24h_usd, 0) : null,
    };
    totalOiUsd += bybitRes.oi_usd;
    if (bybitRes.funding_8h !== null) {
      weightedFundNum += bybitRes.funding_8h * bybitRes.oi_usd;
      weightedFundDen += bybitRes.oi_usd;
    }
  }

  const oiWeightedFunding8h = weightedFundDen > 0 ? weightedFundNum / weightedFundDen : null;

  // Depth Coverage per exchange (biar tau sejauh mana data kebaca)
  const depthCoverage = {};
  for (const bk of books) {
    const lowBid = bk.bids[bk.bids.length - 1].px;
    const highAsk = bk.asks[bk.asks.length - 1].px;
    depthCoverage[bk.exchange] = {
      mid: roundNum(bk.mid, dec),
      spread_bps: bk.spread_bps,
      bid_range_pct: roundNum(((lowBid - bk.mid) / bk.mid) * 100, 2),
      ask_range_pct: roundNum(((highAsk - bk.mid) / bk.mid) * 100, 2),
      levels_bid: bk.bids.length,
      levels_ask: bk.asks.length,
    };
  }

  // Imbalance multi-horizon
  const imbalance = [
    computeBandMetrics(books, refPrice, 0.005),
    computeBandMetrics(books, refPrice, 0.01),
    computeBandMetrics(books, refPrice, 0.02),
    computeBandMetrics(books, refPrice, 0.05),
  ];

  // Top Walls gabungan lintas exchange
  let bidWalls = aggregateWalls(books, "bid", refPrice, bucketBps, topN);
  let askWalls = aggregateWalls(books, "ask", refPrice, bucketBps, topN);

  // Jika KV terpasang, cek persistence tembok
  const historyAll = await readHistory(env);
  if (historyAll?.[coin]) {
    bidWalls = attachPersistence(bidWalls, historyAll[coin].bids);
    askWalls = attachPersistence(askWalls, historyAll[coin].asks);
  }

  // Hyperliquid Wide Walls terpisah (tidak double-count dengan raw)
  let hlWideWalls = null;
  if (hlRes.ok && hlRes.wide) {
    const wb = hlRes.wide.bids
      .sort((a, b) => b.usd - a.usd)
      .slice(0, 4)
      .map((l) => ({
        px: roundNum(l.px, dec),
        dist_pct: roundNum(((l.px - refPrice) / refPrice) * 100, 2),
        usd: roundNum(l.usd, 0),
      }));
    const wa = hlRes.wide.asks
      .sort((a, b) => b.usd - a.usd)
      .slice(0, 4)
      .map((l) => ({
        px: roundNum(l.px, dec),
        dist_pct: roundNum(((l.px - refPrice) / refPrice) * 100, 2),
        usd: roundNum(l.usd, 0),
      }));
    hlWideWalls = { note: "Hyperliquid nSigFigs=4 (dipisah supaya tidak double-count)", bids: wb, asks: wa };
  }

  const out = {
    ok: true,
    symbol: coin,
    timestamp: new Date().toISOString(),
    ref_price: roundNum(refPrice, dec),
    bucket_bps: bucketBps,
    sources_active: books.length,
    sources_status: sourcesStatus,
    depth_coverage: depthCoverage,
    imbalance,
    top_bid_walls: bidWalls,
    top_ask_walls: askWalls,
    hl_wide_walls: hlWideWalls,
    hl_recent_taker_flow: hlRes.ok ? hlRes.flow : null,
    derivatives: {
      total_oi_usd: roundNum(totalOiUsd, 0),
      oi_weighted_funding_8h_pct:
        oiWeightedFunding8h !== null ? roundNum(oiWeightedFunding8h * 100, 4) : null,
      oi_weighted_funding_apr_pct:
        oiWeightedFunding8h !== null ? roundNum(oiWeightedFunding8h * 3 * 365 * 100, 2) : null,
      by_exchange: perpStats,
    },
    liquidation_proxy: buildLiquidationProxy(refPrice, totalOiUsd, oiWeightedFunding8h),
    kv_history_enabled: Boolean(env?.HEATMAP_KV),
    cached: false,
  };

  mem.resp.set(cacheKey, { ts: Date.now(), data: out });
  if (mem.resp.size > 40) mem.resp.clear();
  return out;
}

async function analyzeBatch(symbolsParam, opts, env) {
  const coins = String(symbolsParam || DEFAULT_WATCHLIST.join(","))
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .slice(0, 7);

  // Jaga subrequest CF free tier: >4 koin otomatis matikan extras HL (trades + wide)
  const includeExtras = opts.lite ? false : coins.length <= 4;
  const results = await Promise.all(
    coins.map((c) => analyzeCoin(c, { ...opts, includeExtras }, env))
  );

  return {
    timestamp: new Date().toISOString(),
    mode: includeExtras ? "full" : "lite_batch",
    count: results.length,
    results,
  };
}

// ---------- COMPACT OUTPUT FORMATTER (HEMAT TOKEN) ----------

const EX_SHORT = { hyperliquid: "hl", okx: "okx", bybit: "byb" };
const COMPACT_LEGEND =
  "leg: P=persist>=60% M=mod F=fresh/spoof? | ex=jml exchange | LIQ*=proxy OI+F8h";

function textResp(text, status = 200, cacheSec = 0) {
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": cacheSec > 0 ? `public, max-age=${cacheSec}` : "no-store",
      ...CORS_HEADERS,
    },
  });
}

const fmtUsd = (n) => {
  if (!Number.isFinite(n)) return "n/a";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(0)}K`;
  return `${sign}$${abs.toFixed(0)}`;
};

const fmtSigned = (n, d = 2) => {
  if (!Number.isFinite(n)) return 'n/a';
  return (n >= 0 ? '+' : '') + n.toFixed(d);
};
