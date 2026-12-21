// Supabase Edge Function: quotes
// 브라우저(GitHub Pages)에서는 Yahoo Finance를 직접 호출할 수 없으므로(CORS),
// 이 함수가 서버에서 대신 조회해 JSON으로 돌려줍니다. Supabase 무료 플랜 한도 안에서 충분히 동작합니다.
//
// 요청:  POST { symbols: [{symbol:"QQQM", market:"US"}, {symbol:"005930", market:"KR"}], fx: true }
// 응답:  { quotes: { QQQM: {price, prevClose, currency, name, time, resolved} }, errors: { SYMBOL: "사유" }, fx: { USDKRW, time }, fxHist: { "2026-12-18": 1412.3 } }
// 날짜별 환율: 요청에 fxDates: ["2026-12-18", ...] 를 넣으면 그날(휴일이면 직전 거래일) USD/KRW 종가를 돌려줍니다.
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const HOSTS = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];
const MAX_SYMBOLS = 60;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// 앱에서 입력한 티커를 Yahoo 심볼 후보 목록으로 바꿉니다.
export function candidates(symbol: string, market: string): string[] {
  const s = String(symbol || "").trim().toUpperCase();
  if (!s) return [];
  if (s.includes(".") && market === "KR") return [s];                    // 005930.KS 처럼 이미 접미사가 있음
  if (market === "KR") return /^[0-9A-Z]{6}$/.test(s) ? [`${s}.KS`, `${s}.KQ`] : [s];
  return [s.replace(/\./g, "-")];                                         // BRK.B -> BRK-B
}

// Yahoo chart 응답에서 현재가/전일 종가를 뽑습니다.
export function parseChart(data: any) {
  const r = data?.chart?.result?.[0];
  if (!r) throw new Error(data?.chart?.error?.description || "결과 없음");
  const meta = r.meta || {};
  const ts: number[] = r.timestamp || [];
  const closes: (number | null)[] = r.indicators?.quote?.[0]?.close || [];
  const bars: { t: number; c: number }[] = [];
  for (let i = 0; i < ts.length; i++) if (Number.isFinite(closes[i] as number)) bars.push({ t: ts[i], c: closes[i] as number });

  let price = Number(meta.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) price = bars.length ? bars[bars.length - 1].c : NaN;
  if (!Number.isFinite(price) || price <= 0) throw new Error("가격 없음");

  // 전일 종가: 마지막 봉이 '오늘 장'이면 그 앞 봉, 아니면 마지막 봉
  let prev: number | null = null;
  const offset = Number(meta.gmtoffset) || 0;
  const day = (t: number) => new Date((t + offset) * 1000).toISOString().slice(0, 10);
  const mt = Number(meta.regularMarketTime) || (bars.length ? bars[bars.length - 1].t : 0);
  if (bars.length) {
    const last = bars[bars.length - 1];
    if (day(last.t) === day(mt) && bars.length >= 2) prev = bars[bars.length - 2].c;
    else if (day(last.t) !== day(mt)) prev = last.c;
  }
  if (prev === null && Number.isFinite(Number(meta.previousClose)) && Number(meta.previousClose) > 0) prev = Number(meta.previousClose);

  return {
    price,
    prevClose: prev,
    currency: meta.currency || null,
    name: meta.shortName || meta.longName || null,
    time: mt ? new Date(mt * 1000).toISOString() : new Date().toISOString(),
  };
}

async function fetchChart(sym: string) {
  let lastErr = "조회 실패";
  for (const host of HOSTS) {
    try {
      const res = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(sym)}?range=5d&interval=1d`, {
        headers: { "User-Agent": UA, "Accept": "application/json" },
      });
      if (res.status === 404) return { notFound: true } as any;
      if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
      return parseChart(await res.json());
    } catch (e) {
      lastErr = (e as Error).message || String(e);
    }
  }
  throw new Error(lastErr);
}

// 배당 이력(배당락일·금액) 파싱: Yahoo chart 응답의 events.dividends
export function parseDividends(data: any) {
  const r = data?.chart?.result?.[0];
  if (!r) throw new Error(data?.chart?.error?.description || "결과 없음");
  const raw = r.events?.dividends || {};
  const events = Object.entries(raw)
    .map(([k, v]: [string, any]) => ({ t: Number(v?.date ?? k), amount: Number(v?.amount) }))
    .filter((e) => Number.isFinite(e.t) && e.t > 0 && Number.isFinite(e.amount) && e.amount > 0)
    .sort((a, b) => a.t - b.t);
  return { currency: r.meta?.currency || null, events };
}

async function fetchDividends(sym: string) {
  let lastErr = "배당 조회 실패";
  for (const host of HOSTS) {
    try {
      const res = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(sym)}?range=2y&interval=1mo&events=div`, {
        headers: { "User-Agent": UA, "Accept": "application/json" },
      });
      if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
      return parseDividends(await res.json());
    } catch (e) { lastErr = (e as Error).message || String(e); }
  }
  throw new Error(lastErr);
}

// 날짜별 USD/KRW 환율(종가). 그날 값이 없으면(주말·휴일) 직전 거래일 값을 씁니다.
export function parseFxHistory(data: any, dates: string[]) {
  const r = data?.chart?.result?.[0];
  if (!r) throw new Error(data?.chart?.error?.description || "결과 없음");
  const off = Number(r.meta?.gmtoffset) || 0;
  const ts: number[] = r.timestamp || [];
  const closes: (number | null)[] = r.indicators?.quote?.[0]?.close || [];
  const bars: { d: string; c: number }[] = [];
  for (let i = 0; i < ts.length; i++) {
    const c = Number(closes[i]);
    if (Number.isFinite(c) && c > 0) bars.push({ d: new Date((ts[i] + off) * 1000).toISOString().slice(0, 10), c });
  }
  bars.sort((a, b) => a.d.localeCompare(b.d));
  const out: Record<string, number> = {};
  for (const date of dates) {
    let hit: { d: string; c: number } | null = null;
    for (const b of bars) { if (b.d <= date) hit = b; else break; }
    if (hit && (Date.parse(date) - Date.parse(hit.d)) <= 7 * 86400000) out[date] = Math.round(hit.c * 100) / 100;
  }
  return out;
}

async function fetchFxHistory(dates: string[]) {
  const list = [...new Set(dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort().slice(0, 200);
  if (!list.length) return {};
  const p1 = Math.floor(Date.parse(list[0] + "T00:00:00Z") / 1000) - 10 * 86400;
  const p2 = Math.floor(Date.parse(list[list.length - 1] + "T00:00:00Z") / 1000) + 2 * 86400;
  let lastErr = "환율 조회 실패";
  for (const host of HOSTS) {
    try {
      const res = await fetch(`https://${host}/v8/finance/chart/KRW%3DX?period1=${p1}&period2=${p2}&interval=1d`, {
        headers: { "User-Agent": UA, "Accept": "application/json" },
      });
      if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
      return parseFxHistory(await res.json(), list);
    } catch (e) { lastErr = (e as Error).message || String(e); }
  }
  throw new Error(lastErr);
}

export async function quoteOne(symbol: string, market: string) {
  let lastErr = "심볼을 찾을 수 없음";
  for (const c of candidates(symbol, market)) {
    try {
      const q: any = await fetchChart(c);
      if (q?.notFound) continue;
      return { ...q, resolved: c };
    } catch (e) {
      lastErr = (e as Error).message;
    }
  }
  throw new Error(lastErr);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  // 로그인한 사용자만 사용할 수 있게 함 (Verify JWT 설정과 무관하게 동작)
  const auth = req.headers.get("Authorization") || "";
  try {
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
    const { data, error } = await sb.auth.getUser();
    if (error || !data?.user) return json({ error: "로그인이 필요합니다." }, 401);
  } catch (_e) {
    return json({ error: "인증 확인 실패" }, 401);
  }

  let body: any = {};
  try {
    const raw = await req.text();
    if (raw.length > 20000) return json({ error: "요청이 너무 큽니다." }, 413);
    body = JSON.parse(raw);
  } catch (_e) { /* empty */ }
  const list: { symbol: string; market: string }[] = (Array.isArray(body.symbols) ? body.symbols : [])
    .map((x: any) => (typeof x === "string" ? { symbol: x, market: "US" } : { symbol: String(x?.symbol || ""), market: x?.market === "KR" ? "KR" : "US" }))
    .map((x: any) => ({ ...x, symbol: x.symbol.trim().toUpperCase() }))
    .filter((x: any) => /^[A-Z0-9.\-=^]{1,15}$/.test(x.symbol))
    .slice(0, MAX_SYMBOLS);

  const quotes: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  const wantDiv = new Set<string>((Array.isArray(body.divs) ? body.divs : []).map((x: any) => String(x).trim().toUpperCase()));
  const dividends: Record<string, unknown> = {};
  const divErrors: Record<string, string> = {};
  const jobs = list.map(async ({ symbol, market }) => {
    const key = symbol.toUpperCase();
    try {
      const q: any = await quoteOne(symbol, market);
      quotes[key] = q;
      if (wantDiv.has(key)) {
        try { dividends[key] = await fetchDividends(q.resolved); }
        catch (e) { divErrors[key] = (e as Error).message; }
      }
    } catch (e) { errors[key] = (e as Error).message; }
  });

  let fx: unknown = null;
  if (body.fx) {
    jobs.push((async () => {
      try {
        const q: any = await fetchChart("KRW=X");
        if (q?.price > 0) fx = { USDKRW: q.price, time: q.time };
      } catch (_e) { /* fx 실패는 무시 */ }
    })());
  }
  let fxHist: Record<string, number> = {};
  if (Array.isArray(body.fxDates) && body.fxDates.length) {
    jobs.push((async () => {
      try { fxHist = await fetchFxHistory(body.fxDates.map((d: unknown) => String(d))); } catch (_e) { /* 실패 시 빈 값 */ }
    })());
  }
  await Promise.all(jobs);
  return json({ quotes, errors, fx, dividends, divErrors, fxHist });
});
