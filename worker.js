import { UI_HTML } from "./ui.js";
const UA = "Mozilla/5.0 (compatible; CF-Orderbook-Heatmap/1.0)";
const DEFAULT_WATCHLIST = ["BTC", "ETH", "SOL", "HYPE"];
const KV_KEY = "wall_history_v1";
const MAX_HISTORY_SNAPSHOTS = 24;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
};

const mem = {
  hlMeta: { ts: 0, data: null },
  okxInst: { ts: 0, data: null },
  resp: new Map(),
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
    if (!res.ok) return { ok: false, status: res.status, error: "HTTP " + res.status };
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
      "Cache-Control": cacheSec > 0 ? "public, max-age=" + cacheSec : "no-store",
      ...CORS_HEADERS,
    },
  });
}

function textResp(text, status = 200, cacheSec = 0) {
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": cacheSec > 0 ? "public, max-age=" + cacheSec : "no-store",
      ...CORS_HEADERS,
    },
  });
}

async function getHlMetaMap() {
  const now = Date.now();
  if (mem.hlMeta.data && now - mem.hlMeta.ts < 15000) return mem.hlMeta.data;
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
  if (mem.okxInst.data && now - mem.okxInst.ts < 3600000) return mem.okxInst.data;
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

  let wide = null;
  if (wideRes?.ok && Array.isArray(wideRes.data?.levels)) {
    wide = {
      bids: parseLevels(wideRes.data.levels[0]),
      asks: parseLevels(wideRes.data.levels[1]),
    };
  }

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
  const instId = coin + "-USDT-SWAP";
  const [bookRes, oiRes, fundRes] = await Promise.all([
    fetchJson("https://www.okx.com/api/v5/market/books?instId=" + instId + "&sz=400"),
    fetchJson("https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=" + instId),
    fetchJson("https://www.okx.com/api/v5/public/funding-rate?instId=" + instId),
  ]);
  const b = bookRes.data?.data?.[0];
  if (!bookRes.ok || bookRes.data?.code !== "0" || !b) {
    return { ok: false, exchange: "okx", error: bookRes.error || bookRes.data?.msg || "NO_PAIR" };
  }
  const ctVal = ctValMap[instId];
  if (!ctVal) return { ok: false, exchange: "okx", error: "MISSING_CTVAL" };

  const parse = (arr) =>
    (arr || [])
      .map((l) => {
        const px = Number(l[0]);
        const szCoin = Number(l[1]) * ctVal;
        return { px, sz: szCoin, usd: px * szCoin, n: Number(l[3] || 1) };
      })
      .filter((x) => x.px > 0 && x.usd > 0);
  const bids = parse(b.bids);
  const asks = parse(b.asks);
  if (!bids.length || !asks.length) return { ok: false, exchange: "okx", error: "EMPTY_BOOK" };

  const bestBid = bids[0].px;
  const bestAsk = asks[0].px;
  const mid = (bestBid + bestAsk) / 2;
  const oiData = oiRes.ok && oiRes.data?.code === "0" ? oiRes.data.data?.[0] : null;
  const oiUsd = oiData ? Number(oiData.oiUsd || 0) || Number(oiData.oiCcy || 0) * mid : null;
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
  const symbol = coin + "USDT";
  const [bookRes, tickerRes] = await Promise.all([
    fetchJson("https://api.bybit.com/v5/market/orderbook?category=linear&symbol=" + symbol + "&limit=500"),
    fetchJson("https://api.bybit.com/v5/market/tickers?category=linear&symbol=" + symbol),
  ]);
  const br = bookRes.data?.result;
  if (!bookRes.ok || bookRes.data?.retCode !== 0 || !br?.b?.length || !br?.a?.length) {
    return { ok: false, exchange: "bybit", error: bookRes.error || bookRes.data?.retMsg || "NO_BOOK" };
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
    range_pct: "±" + roundNum(pct * 100, 2) + "%",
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
      const edge = side === "bid" ? Math.floor(l.px / step) * step : Math.ceil(l.px / step) * step;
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
  const fPct = (weightedFunding8h || 0) * 100;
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
    leverage: t.lev + "x",
    est_price: roundNum(refPrice * (1 - 1 / t.lev + mmr), dec),
    dist_pct: roundNum((-1 / t.lev + mmr) * 100, 2),
    est_oi_at_risk_usd: roundNum(totalOiUsd * longShare * t.w, 0),
  }));
  const shorts = tiers.map((t) => ({
    leverage: t.lev + "x",
    est_price: roundNum(refPrice * (1 + 1 / t.lev - mmr), dec),
    dist_pct: roundNum((1 / t.lev - mmr) * 100, 2),
    est_oi_at_risk_usd: roundNum(totalOiUsd * shortShare * t.w, 0),
  }));
  return {
    bias: tilt > 0.04 ? "LONG-CROWDED" : tilt < -0.04 ? "SHORT-CROWDED" : "BALANCED",
    long_share_est_pct: roundNum(longShare * 100, 1),
    short_share_est_pct: roundNum(shortShare * 100, 1),
    long_liq_zones: longs,
    short_liq_zones: shorts,
    note: "Proxy estimasi dari OI + funding 8h (asumsi MMR 0.5%), bukan feed likuidasi resmi.",
  };
}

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
      persistence: seen + "/" + totalSnaps + " (" + pct + "%)",
      wall_type: pct >= 60 ? "PERSISTENT" : pct >= 25 ? "MODERATE" : "FRESH/SPOOF?",
    };
  });
}

async function analyzeCoin(coinRaw, opts, env) {
  const coin = String(coinRaw || "BTC").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const bucketBps = Math.max(5, Math.min(200, Number(opts.bucketBps || 25)));
  const topN = Math.max(3, Math.min(12, Number(opts.topN || 6)));
  const includeExtras = opts.includeExtras !== false;

  const cacheKey = coin + ":" + bucketBps + ":" + topN + ":" + (includeExtras ? 1 : 0);
  const cached = mem.resp.get(cacheKey);
  if (!opts.skipCache && cached && Date.now() - cached.ts < 10000) {
    return { ...cached.data, cached: true };
  }

  const [hlMetaRes, okxInstRes] = opts.meta
    ? opts.meta
    : await Promise.all([getHlMetaMap(), getOkxCtValMap()]);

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

  const refPrice = books.reduce((s, b) => s + b.mid, 0) / books.length;
  const dec = priceDecimals(refPrice);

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

  const imbalance = [
    computeBandMetrics(books, refPrice, 0.005),
    computeBandMetrics(books, refPrice, 0.01),
    computeBandMetrics(books, refPrice, 0.02),
    computeBandMetrics(books, refPrice, 0.05),
  ];

  let bidWalls = aggregateWalls(books, "bid", refPrice, bucketBps, topN);
  let askWalls = aggregateWalls(books, "ask", refPrice, bucketBps, topN);

  const historyAll = await readHistory(env);
  if (historyAll?.[coin]) {
    bidWalls = attachPersistence(bidWalls, historyAll[coin].bids);
    askWalls = attachPersistence(askWalls, historyAll[coin].asks);
  }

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
    hlWideWalls = { note: "Hyperliquid nSigFigs=4", bids: wb, asks: wa };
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
      oi_weighted_funding_8h_pct: oiWeightedFunding8h !== null ? roundNum(oiWeightedFunding8h * 100, 4) : null,
      oi_weighted_funding_apr_pct: oiWeightedFunding8h !== null ? roundNum(oiWeightedFunding8h * 3 * 365 * 100, 2) : null,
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
  const includeExtras = opts.lite ? false : coins.length <= 4;
  const meta = await Promise.all([getHlMetaMap(), getOkxCtValMap()]);
  const results = await Promise.all(
    coins.map((c) => analyzeCoin(c, { ...opts, includeExtras, meta }, env))
  );
  return {
    timestamp: new Date().toISOString(),
    mode: includeExtras ? "full" : "lite_batch",
    count: results.length,
    results,
  };
}

const EX_SHORT = { hyperliquid: "hl", okx: "okx", bybit: "byb" };
const COMPACT_LEGEND = "leg: P=persist>=60% M=mod F=fresh/spoof? | ex=jml exchange | LIQ*=proxy OI+F8h";

const fmtUsd = (n) => {
  if (!Number.isFinite(n)) return "n/a";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= 1e9) return sign + "$" + (abs / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return sign + "$" + (abs / 1e6).toFixed(1) + "M";
  if (abs >= 1e3) return sign + "$" + (abs / 1e3).toFixed(0) + "K";
  return sign + "$" + abs.toFixed(0);
};

const fmtSigned = (n, d = 2) => {
  if (!Number.isFinite(n)) return "n/a";
  return (n >= 0 ? "+" : "") + n.toFixed(d);
};

const shortSrc = (s) => (s === "ok" ? "ok" : String(s || "err").replace(/^HTTP\s+/i, ""));

const fmtWall = (w) => {
  let pTag = "";
  if (w.wall_type) {
    pTag = w.wall_type === "PERSISTENT" ? "|P" : w.wall_type === "MODERATE" ? "|M" : "|F";
  }
  return w.price_bucket + "(" + fmtSigned(w.dist_pct) + "%/" + fmtUsd(w.total_usd) + "/" + w.exchanges + "ex" + pTag + ")";
};

function formatCompactCoin(d) {
  const src = Object.entries(d?.sources_status || {})
    .map(([k, v]) => (EX_SHORT[k] || k) + ":" + shortSrc(v))
    .join(" ");
  if (!d?.ok) return "[" + (d?.symbol || "?") + "] ERR " + (d?.error || "failed") + " | src: " + src;

  const ts = String(d.timestamp || "").slice(11, 19);
  const lines = [
    "[" + d.symbol + "] px:" + d.ref_price + " | " + ts + "Z | bkt:" + d.bucket_bps + "bps | src:" + src + " | kv:" + (d.kv_history_enabled ? "on" : "off") + (d.cached ? " | c" : ""),
  ];

  const cov = Object.entries(d.depth_coverage || {})
    .map(([ex, c]) => (EX_SHORT[ex] || ex) + "[" + c.bid_range_pct + "/" + fmtSigned(c.ask_range_pct, 2) + "% s" + c.spread_bps + "]")
    .join(" ");
  if (cov) lines.push("COV: " + cov);

  const imb = (d.imbalance || [])
    .map((b) => b.range_pct + ":" + b.ratio_bid_ask + "(" + fmtSigned(b.imbalance_pct, 1) + "%)")
    .join(" ");
  if (imb) lines.push("IMB: " + imb);

  lines.push("BID: " + ((d.top_bid_walls || []).map(fmtWall).join(" ") || "-"));
  lines.push("ASK: " + ((d.top_ask_walls || []).map(fmtWall).join(" ") || "-"));

  if (d.hl_wide_walls) {
    const wb = (d.hl_wide_walls.bids || []).map((l) => l.px + "(" + fmtSigned(l.dist_pct) + "%/" + fmtUsd(l.usd) + ")").join(" ");
    const wa = (d.hl_wide_walls.asks || []).map((l) => l.px + "(" + fmtSigned(l.dist_pct) + "%/" + fmtUsd(l.usd) + ")").join(" ");
    lines.push("HLwB: " + (wb || "-"));
    lines.push("HLwA: " + (wa || "-"));
  }

  const f = d.hl_recent_taker_flow;
  if (f) {
    const plus = f.net_delta_usd > 0 ? "+" : "";
    lines.push("FLOW hl(" + f.window_sec + "s/" + f.trades_count + "tr): " + plus + fmtUsd(f.net_delta_usd) + " B/S:" + f.buy_sell_ratio);
  }

  const drv = d.derivatives;
  if (drv) {
    const exOi = Object.entries(drv.by_exchange || {})
      .map(([ex, v]) => (EX_SHORT[ex] || ex) + ":" + fmtUsd(v.oi_usd))
      .join(" ");
    lines.push("DRV: OI " + fmtUsd(drv.total_oi_usd) + " | F8h " + fmtSigned(drv.oi_weighted_funding_8h_pct, 4) + "%(" + fmtSigned(drv.oi_weighted_funding_apr_pct, 1) + "%apr) | " + exOi);
  }

  const lp = d.liquidation_proxy;
  if (lp) {
    lines.push("LIQ*: " + lp.bias + " L" + lp.long_share_est_pct + "%/S" + lp.short_share_est_pct + "%");
    lines.push("  L: " + (lp.long_liq_zones || []).map((z) => z.leverage + "@" + z.est_price + "(" + fmtUsd(z.est_oi_at_risk_usd) + ")").join(" "));
    lines.push("  S: " + (lp.short_liq_zones || []).map((z) => z.leverage + "@" + z.est_price + "(" + fmtUsd(z.est_oi_at_risk_usd) + ")").join(" "));
  }
  return lines.join("\n");
}

function formatCompactBatch(b) {
  const ts = String(b?.timestamp || "").slice(11, 19);
  return "=== HEATMAP BATCH " + ts + "Z | mode:" + b.mode + " | n:" + b.count + " ===\n" + (b.results || []).map(formatCompactCoin).join("\n\n") + "\n\n" + COMPACT_LEGEND;
}

const MCP_TOOLS = [
  {
    name: "orderbook_heatmap",
    description: "Realtime aggregated order book walls (Hyperliquid + OKX + Bybit), multi-horizon imbalance, HL taker delta, OI, normalized 8h funding, dan proxy zona likuidasi untuk 1 aset crypto.",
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
    description: "One-shot order book heatmap + OI/funding scan untuk watchlist hingga 7 aset crypto (otomatis hemat subrequest).",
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
  if (method === "notifications/initialized") return new Response(null, { status: 202, headers: CORS_HEADERS });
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
  if (method === "tools/list") return jsonResp({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
  if (method === "tools/call") {
    const toolName = params?.name;
    const args = params?.arguments || {};
    const useCompact = args.compact !== false;
    let text;
    if (toolName === "orderbook_heatmap") {
      const data = await analyzeCoin(args.symbol || "BTC", { bucketBps: args.bucket_bps || 25, topN: args.top || 6, includeExtras: true }, env);
      text = useCompact ? formatCompactCoin(data) + "\n" + COMPACT_LEGEND : JSON.stringify(data);
    } else if (toolName === "orderbook_batch") {
      const data = await analyzeBatch(args.symbols || DEFAULT_WATCHLIST.join(","), { bucketBps: args.bucket_bps || 25, topN: args.top || 5 }, env);
      text = useCompact ? formatCompactBatch(data) : JSON.stringify(data);
    } else {
      return jsonResp({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown tool: " + toolName } });
    }
    return jsonResp({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
  }
  return jsonResp({ jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message: "Method not found: " + method } });
}

export default {
  async fetch(request, env) {
    try {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/favicon.ico") return new Response(null, { status: 204 }); // <-- cari baris ini
      if (path === "/ui") {                                                    // <-- tempel mulai sini
        return new Response(UI_HTML, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" },
        });
      }                                                                        // <-- sampai sini

      const compactFlag = ["1", "true", "text"].includes((url.searchParams.get("compact") || "").toLowerCase());
      if (path === "/mcp" && request.method === "POST") return await handleMcp(request, env);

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
        if (compactFlag) return textResp(formatCompactCoin(data) + "\n" + COMPACT_LEGEND, data.ok ? 200 : 502, 5);
        return jsonResp(data, data.ok ? 200 : 502, 5);
      }

      if (path === "/batch") {
        const symbols = url.searchParams.get("symbols") || DEFAULT_WATCHLIST.join(",");
        const bucketBps = Number(url.searchParams.get("bucket_bps") || 25);
        const topN = Number(url.searchParams.get("top") || 5);
        const lite = url.searchParams.get("lite") === "1";
        const data = await analyzeBatch(symbols, { bucketBps, topN, lite }, env);
        if (compactFlag) return textResp(formatCompactBatch(data), 200, 5);
        return jsonResp(data, 200, 5);
      }

      if (path === "/history") {
        const symbol = (url.searchParams.get("symbol") || "BTC").toUpperCase();
        const hist = await readHistory(env);
        if (hist === null) return jsonResp({ ok: false, error: "HEATMAP_KV belum di-bind di wrangler.toml" }, 400);
        return jsonResp({ ok: true, symbol, snapshots: hist[symbol] || null });
      }

      return jsonResp({ error: "Not found" }, 404);
    } catch (err) {
      return jsonResp({ ok: false, error: String(err?.message || err) }, 500);
    }
  },

  async scheduled(_event, env) {
    if (!env?.HEATMAP_KV) return;
    const prev = (await readHistory(env)) || {};
    const nowIso = new Date().toISOString();
    const batch1 = await analyzeBatch("BTC,ETH", { bucketBps: 25, topN: 5, lite: true, skipCache: true }, env);
    const batch2 = await analyzeBatch("SOL,HYPE", { bucketBps: 25, topN: 5, lite: true, skipCache: true }, env);
    for (const r of [...batch1.results, ...batch2.results]) {
      if (!r.ok) continue;
      if (!prev[r.symbol]) prev[r.symbol] = { bids: [], asks: [] };
      prev[r.symbol].bids.push({ t: nowIso, px: r.ref_price, prices: r.top_bid_walls.map((w) => w.price_bucket) });
      prev[r.symbol].asks.push({ t: nowIso, px: r.ref_price, prices: r.top_ask_walls.map((w) => w.price_bucket) });
      if (prev[r.symbol].bids.length > MAX_HISTORY_SNAPSHOTS) prev[r.symbol].bids = prev[r.symbol].bids.slice(-MAX_HISTORY_SNAPSHOTS);
      if (prev[r.symbol].asks.length > MAX_HISTORY_SNAPSHOTS) prev[r.symbol].asks = prev[r.symbol].asks.slice(-MAX_HISTORY_SNAPSHOTS);
    }
    await env.HEATMAP_KV.put(KV_KEY, JSON.stringify(prev));
  },
};
