// Netlify Function: 盤中取「即時價」(證交所基本市況報導網站, 非官方介面)，取不到就改用「最新收盤價」(證交所 OpenAPI)
const MIS = { "00662": "662", "00670L": "670", "00631L": "631", "00675L": "675", "00685L": "685", "T00": "idx", "00865B": "865" };
const EX = ["tse_00662.tw", "tse_00670L.tw", "tse_00631L.tw", "tse_00675L.tw", "tse_00685L.tw", "tse_t00.tw", "tse_00865B.tw", "otc_00865B.tw"].join("|");
const IDS = ["662", "670", "631", "675", "685", "idx"];
const UA = "Mozilla/5.0";
const num = (v) => parseFloat(String(v).replace(/,/g, ""));
const fmt = (d) => {
  d = String(d).replace(/\D/g, "");
  if (d.length === 7) d = String(parseInt(d.slice(0, 3), 10) + 1911) + d.slice(3);
  return d.length === 8 ? d.slice(0, 4) + "/" + d.slice(4, 6) + "/" + d.slice(6) : "";
};
const getOpen = async (path) => {
  const r = await fetch("https://openapi.twse.com.tw/v1" + path, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(path + " " + r.status);
  return r.json();
};

async function live(out) {
  const home = await fetch("https://mis.twse.com.tw/stock/index.jsp", { headers: { "User-Agent": UA } });
  const cookie = (home.headers.getSetCookie ? home.headers.getSetCookie() : []).map((c) => c.split(";")[0]).join("; ");
  const url = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=" + encodeURIComponent(EX) + "&json=1&delay=0&_=" + Date.now();
  const r = await fetch(url, { headers: { Cookie: cookie, "User-Agent": UA, Referer: "https://mis.twse.com.tw/stock/index.jsp" } });
  const txt = await r.text();
  if (!r.ok) throw new Error("MIS http " + r.status + " " + txt.slice(0, 100));
  let j;
  try { j = JSON.parse(txt); } catch (e) { throw new Error("MIS non-JSON: " + txt.slice(0, 120)); }
  if (!(j.msgArray || []).length) throw new Error("MIS empty msgArray, rtcode=" + j.rtcode);
  for (const m of j.msgArray || []) {
    const id = MIS[String(m.c).toUpperCase()];
    let z = num(m.z), t = m.t;
    // 該秒沒有成交時 z 是 "-"，改用內層 trade 的最近一筆成交價
    if (!(z > 0) && m.trade && num(m.trade.z) > 0) { z = num(m.trade.z); t = m.trade.t || m.t; }
    if (id && z > 0) out[id] = { price: z, live: true, time: t, date: fmt(m.d), prev: num(m.y) > 0 ? num(m.y) : undefined };
  }
}


// ETF 預估淨值與折溢價：證交所基本市況報導網站 all_etf.txt（投信揭露，約 15 秒延遲）
const NAVCODE = { "00662": "662", "00670L": "670", "00631L": "631", "00675L": "675", "00685L": "685", "00865B": "865" };
async function nav(out) {
  const r = await fetch("https://mis.twse.com.tw/stock/data/all_etf.txt?_=" + Date.now(), { headers: { "User-Agent": UA, Referer: "https://mis.twse.com.tw/stock/etf_nav.jsp?ex=tse" } });
  const txt = await r.text();
  if (!r.ok) throw new Error("NAV http " + r.status);
  let j;
  try { j = JSON.parse(txt); } catch (e) { throw new Error("NAV non-JSON: " + txt.slice(0, 120)); }
  const res = {};
  const walk = (x) => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (!x || typeof x !== "object") return;
    const id = NAVCODE[String(x.a || "").toUpperCase()];
    if (id && x.e !== undefined) {
      const price = num(x.e), navv = num(x.f);
      let prem = num(x.g);
      if (!isFinite(prem) && price > 0 && navv > 0) prem = Math.round(((price - navv) / navv) * 10000) / 100;
      if (navv > 0 && isFinite(prem)) res[id] = { price, nav: navv, prem, prevNav: num(x.h), time: x.j, date: fmt(x.i) };
    }
    Object.values(x).forEach(walk);
  };
  walk(j);
  if (!res["865"]) {
    // 櫃買掛牌的 ETF 可能在另一個檔案（路徑為推測，失敗就略過）
    try {
      const r2 = await fetch("https://mis.twse.com.tw/stock/data/all_etf_otc.txt?_=" + Date.now(), { headers: { "User-Agent": UA, Referer: "https://mis.twse.com.tw/stock/etf_nav.jsp?ex=otc" } });
      if (r2.ok) walk(JSON.parse(await r2.text()));
    } catch (e) {}
  }
  out._navMissing = Object.values(NAVCODE).filter((id) => !res[id]);
  if (!Object.keys(res).length) throw new Error("NAV no matching ETF");
  out.nav = res;
}


// 借券成交明細（證交所資料，經 FinMind 取得）：近 1 週加權平均費率，沒有就看近 1 個月
const ETFCODE = { "662": "00662", "670": "00670L", "631": "00631L", "675": "00675L", "685": "00685L", "865": "00865B" };
let LEND = { t: 0, v: null };
const ymd = (d) => d.toISOString().slice(0, 10);
async function lending(out) {
  if (LEND.v && Date.now() - LEND.t < 30 * 60 * 1000) { out.lend = LEND.v; return; }
  const now = Date.now();
  const start = ymd(new Date(now - 35 * 86400000)), cut7 = ymd(new Date(now - 7 * 86400000)), cut30 = ymd(new Date(now - 30 * 86400000));
  const token = process.env.FINMIND_TOKEN;
  const res = {};
  let firstErr = null;
  await Promise.all(Object.keys(ETFCODE).map(async (id) => {
    try {
      const url = "https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockSecuritiesLending&data_id=" + ETFCODE[id] + "&start_date=" + start + (token ? "&token=" + token : "");
      const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
      const j = await r.json();
      if (!r.ok || j.status !== 200) throw new Error("FinMind " + (j.status || r.status) + " " + String(j.msg || "").slice(0, 80));
      const rows = (j.data || []).filter((x) => num(x.fee_rate) >= 0 && num(x.volume) > 0);
      let use = rows.filter((x) => x.date >= cut7), span = "近 1 週";
      if (!use.length) { use = rows.filter((x) => x.date >= cut30); span = "近 1 個月"; }
      if (!use.length) { res[id] = { n: 0, span: "近 1 個月" }; return; }
      let v = 0, s = 0, mn = Infinity, mx = -Infinity, last = "";
      use.forEach((x) => { const vol = num(x.volume), fr = num(x.fee_rate); v += vol; s += vol * fr; mn = Math.min(mn, fr); mx = Math.max(mx, fr); if (x.date > last) last = x.date; });
      res[id] = { n: use.length, rate: Math.round((s / v) * 100) / 100, min: mn, max: mx, last: last.slice(5).replace("-", "/"), span };
    } catch (e) { if (!firstErr) firstErr = e; }
  }));
  if (Object.keys(res).length) { out.lend = res; LEND = { t: Date.now(), v: res }; }
  else if (firstErr) throw firstErr;
}


// 近 3 個月收盤（FinMind 股價資料），暫存 6 小時；00662 於 2026/11/17 分割（1 拆 5），分割前價格換算成分割後
let HIST = { t: 0, v: null };
const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
async function history(out) {
  if (HIST.v && Date.now() - HIST.t < 6 * 3600 * 1000) { out.hist = HIST.v; return; }
  const start = ymd(new Date(Date.now() - 100 * 86400000));
  const token = process.env.FINMIND_TOKEN;
  const res = {};
  let firstErr = null;
  await Promise.all(["662", "670", "631", "675", "685"].map(async (id) => {
    try {
      const url = "https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=" + ETFCODE[id] + "&start_date=" + start + (token ? "&token=" + token : "");
      const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
      const j = await r.json();
      if (!r.ok || j.status !== 200) throw new Error("FinMind " + (j.status || r.status) + " " + String(j.msg || "").slice(0, 80));
      let pts = (j.data || []).filter((x) => num(x.close) > 0).map((x) => [x.date, num(x.close)]);
      if (id === "662") {
        const pre = pts.filter((p) => p[0] < "2026-11-17").map((p) => p[1]), post = pts.filter((p) => p[0] >= "2026-11-17").map((p) => p[1]);
        if (pre.length && post.length && median(pre) / median(post) > 3) pts = pts.map((p) => [p[0], p[0] < "2026-11-17" ? Math.round((p[1] / 5) * 100) / 100 : p[1]]);
      }
      pts = pts.slice(-66);
      if (pts.length >= 5) res[id] = pts;
    } catch (e) { if (!firstErr) firstErr = e; }
  }));
  if (Object.keys(res).length) { out.hist = res; HIST = { t: Date.now(), v: res }; }
  else if (firstErr) throw firstErr;
}

async function closing(out) {
  try {
    const rows = await getOpen("/exchangeReport/STOCK_DAY_ALL");
    for (const x of rows) {
      const id = MIS[String(x.Code).trim().toUpperCase()];
      const p = num(x.ClosingPrice);
      if (id && id !== "idx" && p > 0 && !out[id]) { const ch = num(x.Change); out[id] = { price: p, live: false, date: fmt(x.Date), prev: isFinite(ch) ? Math.round((p - ch) * 100) / 100 : undefined }; }
    }
  } catch (e) {}
  if (!out.idx) {
    try {
      const h = await getOpen("/indicesReport/MI_5MINS_HIST");
      const dk = (r) => String(r.Date || r["日期"]);
      const last = h.slice().sort((a, b) => dk(a).localeCompare(dk(b))).pop();
      const key = Object.keys(last).find((k) => /Closing|收盤/.test(k));
      const p = num(last[key]);
      if (p > 0) out.idx = { price: p, live: false, date: fmt(dk(last)) };
    } catch (e) {}
  }
}

exports.handler = async (event) => {
  const out = {};
  let liveError = null;
  try { await live(out); } catch (e) { liveError = String((e && e.message) || e); }
  if (IDS.some((id) => !out[id])) await closing(out);
  let navError = null, lendError = null, histError = null;
  await Promise.all([
    nav(out).catch((e) => { navError = String((e && e.message) || e); }),
    lending(out).catch((e) => { lendError = String((e && e.message) || e); }),
    history(out).catch((e) => { histError = String((e && e.message) || e); })
  ]);
  const navMissing = out._navMissing; delete out._navMissing;
  if (event && event.queryStringParameters && event.queryStringParameters.debug) out._debug = { liveError, navError, lendError, histError, navMissing, liveCount: IDS.filter((id) => out[id] && out[id].live).length };
  if (!IDS.some((id) => out[id])) return { statusCode: 502, body: JSON.stringify({ error: "fetch failed" }) };
  return { statusCode: 200, headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=20" }, body: JSON.stringify(out) };
};
