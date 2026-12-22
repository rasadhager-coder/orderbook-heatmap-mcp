export const UI_HTML = `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Orderbook Terminal</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#0b0f14;color:#e5e7eb;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding-bottom:28px}
.top{position:sticky;top:0;z-index:10;background:#0b0f14ee;backdrop-filter:blur(8px);border-bottom:1px solid #1f2937;padding:10px 12px}
.row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.chips{display:flex;gap:6px;overflow-x:auto;padding-bottom:6px;scrollbar-width:none}
.chips::-webkit-scrollbar{display:none}
button,select,input{background:#151c26;color:#e5e7eb;border:1px solid #283445;border-radius:8px;padding:7px 11px;font:inherit}
button{cursor:pointer;white-space:nowrap}
button.act{background:#0ea5e9;border-color:#0ea5e9;color:#06121a;font-weight:700}
input{flex:1;min-width:90px;text-transform:uppercase}
.wrap{padding:10px 12px;display:flex;flex-direction:column;gap:10px}
.card{background:#121821;border:1px solid #1f2937;border-radius:12px;padding:11px}
.hd{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:4px}
.sym{font-size:16px;font-weight:700}
.px{font-size:16px;font-weight:700;color:#38bdf8}
.mut{color:#94a3b8;font-size:11px}
.ok{color:#4ade80}.bad{color:#f87171}.warn{color:#fbbf24}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:6px}
.lbl{font-size:11px;font-weight:700;color:#94a3b8;margin:8px 0 4px;text-transform:uppercase;letter-spacing:.4px}
.bar{position:relative;display:flex;justify-content:space-between;gap:6px;padding:4px 7px;margin:3px 0;border-radius:6px;overflow:hidden;background:#0e141c;font-size:12px;font-variant-numeric:tabular-nums}
.bar i{position:absolute;top:0;bottom:0;left:0;opacity:.22;pointer-events:none}
.bar.bid i{background:#22c55e}
.bar.ask i{background:#ef4444}
.bar span{position:relative;z-index:1}
.pill{display:inline-block;padding:2px 6px;border-radius:5px;background:#1b2431;font-size:11px;margin:2px 3px 0 0;font-variant-numeric:tabular-nums}
.liq{font-size:11px;color:#cbd5e1;font-variant-numeric:tabular-nums;margin-top:3px;word-break:break-word}
.err{color:#fca5a5;padding:12px;background:#2a1215;border:1px solid #7f1d1d;border-radius:10px}
</style>
</head>
<body>
<div class="top">
  <div class="chips" id="chips"></div>
  <div class="row">
    <input id="symIn" placeholder="Ticker (mis. NEAR, SUI)" autocomplete="off">
    <select id="bps">
      <option value="5">5bps</option>
      <option value="10" selected>10bps</option>
      <option value="25">25bps</option>
      <option value="50">50bps</option>
    </select>
    <button id="goBtn" class="act">Cek</button>
    <button id="refBtn">&#8635;</button>
    <button id="copyBtn">Copy</button>
  </div>
</div>
<div class="wrap" id="out"><div class="mut">Memuat...</div></div>
<script>
var WATCH = ['ALL', 'BTC', 'ETH', 'SOL', 'HYPE'];
var EX = { hyperliquid: 'hl', okx: 'okx', bybit: 'byb', hl4: 'hl4', hl3: 'hl3' };
var mode = 'BTC';
var loading = false;

function el(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function fmtUsd(n) {
  if (typeof n !== 'number' || !isFinite(n)) return 'n/a';
  var sg = n < 0 ? '-' : '';
  var a = Math.abs(n);
  if (a >= 1e9) return sg + '$' + (a / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return sg + '$' + (a / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return sg + '$' + (a / 1e3).toFixed(0) + 'K';
  return sg + '$' + a.toFixed(0);
}
function fmtS(n, d) {
  if (typeof n !== 'number' || !isFinite(n)) return 'n/a';
  return (n >= 0 ? '+' : '') + n.toFixed(d == null ? 2 : d);
}
function renderChips() {
  var h = '';
  for (var i = 0; i < WATCH.length; i++) {
    var w = WATCH[i];
    h += '<button class="' + (mode === w ? 'act' : '') + '" data-w="' + w + '">' + w + '</button>';
  }
  el('chips').innerHTML = h;
  var bs = el('chips').querySelectorAll('button');
  for (var j = 0; j < bs.length; j++) {
    bs[j].onclick = function() {
      var target = this.getAttribute('data-w');
      mode = target;
      el('symIn').value = target === 'ALL' ? '' : target;
      renderChips();
      loadData();
    };
  }
}
function barHtml(px, dist, usd, maxUsd, side, extra) {
  var pct = maxUsd > 0 ? Math.max(4, Math.round((usd / maxUsd) * 100)) : 0;
  return '<div class="bar ' + side + '"><i style="width:' + pct + '%"></i>'
    + '<span><b>' + esc(px) + '</b> <span class="mut">' + fmtS(dist) + '%' + (extra ? ' ' + esc(extra) : '') + '</span></span>'
    + '<span><b>' + fmtUsd(usd) + '</b></span></div>';
}
function renderImbPills(title, list) {
  if (!list || !list.length) return '';
  var ip = [];
  for (var i = 0; i < list.length; i++) {
    var b = list[i];
    var cls = b.imbalance_pct > 5 ? 'ok' : (b.imbalance_pct < -5 ? 'bad' : '');
    ip.push('<span class="pill ' + cls + '">' + esc(b.range_pct) + ': ' + b.ratio_bid_ask + ' (' + fmtS(b.imbalance_pct, 1) + '%)</span>');
  }
  return '<div class="lbl">' + esc(title) + '</div><div>' + ip.join('') + '</div>';
}
function renderHlPair(labelB, labelA, hw) {
  var wb = hw && hw.bids ? hw.bids : [];
  var wa = hw && hw.asks ? hw.asks : [];
  if (!wb.length && !wa.length) return '';
  var maxHl = 0;
  for (var m = 0; m < wb.length; m++) if (wb[m].usd > maxHl) maxHl = wb[m].usd;
  for (var n = 0; n < wa.length; n++) if (wa[n].usd > maxHl) maxHl = wa[n].usd;
  var h = '<div class="grid2"><div><div class="lbl">' + esc(labelB) + '</div>';
  for (var m2 = 0; m2 < wb.length; m2++) h += barHtml(wb[m2].px, wb[m2].dist_pct, wb[m2].usd, maxHl, 'bid', '');
  h += '</div><div><div class="lbl">' + esc(labelA) + '</div>';
  for (var n2 = 0; n2 < wa.length; n2++) h += barHtml(wa[n2].px, wa[n2].dist_pct, wa[n2].usd, maxHl, 'ask', '');
  h += '</div></div>';
  return h;
}
function renderCard(d) {
  var st = d.sources_status || {};
  var srcParts = [];
  for (var k in st) {
    var ok = st[k] === 'ok';
    srcParts.push('<span class="' + (ok ? 'ok' : 'bad') + '">' + (EX[k] || esc(k)) + ':' + (ok ? 'ok' : esc(String(st[k]).replace(/^HTTP\\s+/i, ''))) + '</span>');
  }
  if (!d.ok) {
    return '<div class="card"><div class="hd"><span class="sym">' + esc(d.symbol) + '</span><span class="bad">ERR</span></div>'
      + '<div class="mut">' + esc(d.error || 'Gagal') + ' | ' + srcParts.join(' ') + '</div></div>';
  }
  var ts = String(d.timestamp || '').slice(11, 19) + 'Z';
  var h = '<div class="card">';
  h += '<div class="hd"><span class="sym">' + esc(d.symbol) + '</span><span class="px">' + esc(d.ref_price) + '</span></div>';
  h += '<div class="mut">' + ts + ' &middot; bkt ' + esc(d.bucket_bps) + 'bps (step ' + esc(d.bucket_step) + ') &middot; ' + srcParts.join(' ') + (d.cached ? ' &middot; cached' : '') + '</div>';

  var cov = d.depth_coverage || {};
  var cp = [];
  for (var ex in cov) {
    var c = cov[ex];
    var sp = c.spread_bps != null ? ' s' + c.spread_bps : '';
    var ct = c.ct_val != null ? ' ct:' + c.ct_val : '';
    cp.push('<span class="pill">' + (EX[ex] || esc(ex)) + ' ' + c.bid_range_pct + '/' + fmtS(c.ask_range_pct, 2) + '%' + sp + ct + '</span>');
  }
  if (cp.length) h += '<div style="margin-top:4px">' + cp.join('') + '</div>';

  h += renderImbPills('Imbalance (Raw 3-Ex)', d.imbalance);
  h += renderImbPills('Imbalance Macro (HL3)', d.macro_imbalance);

  var bw = d.top_bid_walls || [];
  var aw = d.top_ask_walls || [];
  var maxW = 0;
  for (var x = 0; x < bw.length; x++) if (bw[x].total_usd > maxW) maxW = bw[x].total_usd;
  for (var y = 0; y < aw.length; y++) if (aw[y].total_usd > maxW) maxW = aw[y].total_usd;
  h += '<div class="grid2"><div><div class="lbl">Bid Walls (Raw)</div>';
  for (var bi = 0; bi < bw.length; bi++) {
    var pt = bw[bi].wall_type ? bw[bi].wall_type.charAt(0) : '';
    h += barHtml(bw[bi].price_bucket, bw[bi].dist_pct, bw[bi].total_usd, maxW, 'bid', bw[bi].exchanges + 'ex' + (pt ? '|' + pt : ''));
  }
  h += '</div><div><div class="lbl">Ask Walls (Raw)</div>';
  for (var ai = 0; ai < aw.length; ai++) {
    var pt2 = aw[ai].wall_type ? aw[ai].wall_type.charAt(0) : '';
    h += barHtml(aw[ai].price_bucket, aw[ai].dist_pct, aw[ai].total_usd, maxW, 'ask', aw[ai].exchanges + 'ex' + (pt2 ? '|' + pt2 : ''));
  }
  h += '</div></div>';

  h += renderHlPair('HL Macro Bid (n3)', 'HL Macro Ask (n3)', d.hl_macro_walls);
  h += renderHlPair('HL Tactical Bid (n4)', 'HL Tactical Ask (n4)', d.hl_wide_walls);

  var tf = d.taker_flow;
  if (tf) {
    var fLines = [];
    for (var fex in tf) {
      var f = tf[fex];
      if (!f) continue;
      var fc = f.net_delta_usd >= 0 ? 'ok' : 'bad';
      var warn = f.low_sample ? ' <span class="warn">[sampel singkat]</span>' : '';
      fLines.push((EX[fex] || esc(fex)) + ': <span class="' + fc + '"><b>' + (f.net_delta_usd >= 0 ? '+' : '') + fmtUsd(f.net_delta_usd) + '</b></span> &middot; B/S ' + esc(f.buy_sell_ratio) + ' &middot; ' + esc(f.window_sec) + 's/' + esc(f.trades_count) + 'tr' + warn);
    }
    if (fLines.length) h += '<div class="lbl">Taker Flow</div><div class="liq">' + fLines.join('<br>') + '</div>';
  }

  var drv = d.derivatives;
  if (drv) {
    var exOi = [];
    var be = drv.by_exchange || {};
    for (var e in be) {
      var iv = be[e].funding_interval_h && be[e].funding_interval_h !== 8 && e !== 'hyperliquid' ? '[' + be[e].funding_interval_h + 'h]' : '';
      exOi.push((EX[e] || esc(e)) + ':' + fmtUsd(be[e].oi_usd) + iv);
    }
    h += '<div class="lbl">Derivatives</div><div class="liq">OI <b>' + fmtUsd(drv.total_oi_usd) + '</b> &middot; F8h <b>' + fmtS(drv.oi_weighted_funding_8h_pct, 4) + '%</b> (' + fmtS(drv.oi_weighted_funding_apr_pct, 1) + '% apr)<br><span class="mut">' + exOi.join(' &middot; ') + '</span></div>';
  }

  var lp = d.liquidation_proxy;
  if (lp) {
    var bc = lp.bias === 'LONG-CROWDED' ? 'warn' : (lp.bias === 'SHORT-CROWDED' ? 'ok' : '');
    var lz = [];
    for (var p = 0; p < (lp.long_liq_zones || []).length; p++) {
      var z = lp.long_liq_zones[p];
      lz.push(z.leverage + '@' + z.est_price + '(' + fmtUsd(z.est_oi_at_risk_usd) + ')');
    }
    var sz = [];
    for (var q = 0; q < (lp.short_liq_zones || []).length; q++) {
      var z2 = lp.short_liq_zones[q];
      sz.push(z2.leverage + '@' + z2.est_price + '(' + fmtUsd(z2.est_oi_at_risk_usd) + ')');
    }
    h += '<div class="lbl">Liq Proxy* <span class="' + bc + '">' + esc(lp.bias) + ' L' + lp.long_share_est_pct + '%/S' + lp.short_share_est_pct + '%</span></div>';
    h += '<div class="liq"><b class="ok">L:</b> ' + esc(lz.join(' ')) + '</div>';
    h += '<div class="liq"><b class="bad">S:</b> ' + esc(sz.join(' ')) + '</div>';
    h += '<div class="mut" style="margin-top:3px">*Estimasi model dari OI + funding 8h (MMR 0.5%), bukan feed likuidasi resmi.</div>';
  }

  h += '</div>';
  return h;
}
function getUrl(compact) {
  var bps = el('bps').value;
  if (mode === 'ALL') {
    return '/batch?symbols=BTC,ETH,SOL,HYPE&bucket_bps=' + encodeURIComponent(bps) + (compact ? '&compact=1' : '');
  }
  return '/heatmap?symbol=' + encodeURIComponent(mode) + '&bucket_bps=' + encodeURIComponent(bps) + (compact ? '&compact=1' : '');
}
function loadData() {
  if (loading) return;
  loading = true;
  el('out').innerHTML = '<div class="mut">Menarik data ' + esc(mode) + '...</div>';
  fetch(getUrl(false))
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (mode === 'ALL') {
        var list = data.results || [];
        var h = '<div class="mut">Batch ' + esc(String(data.timestamp || '').slice(11, 19)) + 'Z &middot; mode: ' + esc(data.mode) + '</div>';
        for (var i = 0; i < list.length; i++) h += renderCard(list[i]);
        el('out').innerHTML = h;
      } else {
        el('out').innerHTML = renderCard(data);
      }
    })
    .catch(function(err) {
      el('out').innerHTML = '<div class="err">Gagal tarik data: ' + esc(err && err.message ? err.message : err) + '</div>';
    })
    .finally(function() { loading = false; });
}
function submitCustom() {
  var v = el('symIn').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!v) return;
  mode = v;
  renderChips();
  loadData();
}
el('goBtn').onclick = submitCustom;
el('symIn').addEventListener('keydown', function(e) { if (e.key === 'Enter') submitCustom(); });
el('bps').onchange = loadData;
el('refBtn').onclick = loadData;
el('copyBtn').onclick = function() {
  var btn = el('copyBtn');
  btn.textContent = '...';
  fetch(getUrl(true))
    .then(function(r) { return r.text(); })
    .then(function(txt) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(txt).then(function() {
          btn.textContent = 'OK!';
          setTimeout(function() { btn.textContent = 'Copy'; }, 1200);
        }).catch(function() {
          prompt('Copy teks compact:', txt);
          btn.textContent = 'Copy';
        });
      }
      prompt('Copy teks compact:', txt);
      btn.textContent = 'Copy';
    })
    .catch(function() {
      btn.textContent = 'Err';
      setTimeout(function() { btn.textContent = 'Copy'; }, 1200);
    });
};
renderChips();
loadData();
</script>
</body>
</html>`;
