// Supabase Edge Function: quotes
// 브라우저(GitHub Pages)에서는 Yahoo Finance를 직접 호출할 수 없으므로(CORS),
// 이 함수가 서버에서 대신 조회해 JSON으로 돌려줍니다. Supabase 무료 플랜 한도 안에서 충분히 동작합니다.
//
// 요청:  POST { symbols: [{symbol:"QQQM", market:"US"}, {symbol:"005930", market:"KR"}], fx: true }
// 응답:  { quotes: { QQQM: {price, prevClose, currency, name, time, resolved} }, errors: { SYMBOL: "사유" }, fx: { USDKRW, time }, fxHist: { "2026-12-18": 1412.3 } }
// 날짜별 환율: 요청에 fxDates: ["2026-12-18", ...] 를 넣으면 그날(휴일이면 직전 거래일) USD/KRW 종가를 돌려줍니다.
//
// 한국 종목(시장 KR, 6자리 코드)은 네이버 증권의 공개 시세(polling.finance.naver.com)를 먼저 조회해 거의 실시간 가격을 받고,
// 네이버 조회가 실패하면 자동으로 Yahoo(약 15~20분 지연)로 받습니다. 각 시세에는 source: "naver" | "yahoo" 가 붙습니다.
// 장 전·장 후 가격: 요청에 ext: true 를 넣으면 미국 종목은 Yahoo의 장 전·장 후 거래가,
// 한국 종목은 네이버가 주는 시간외(넥스트레이드) 가격이 있을 때 quotes[SYMBOL].ext = { price, time, session: "pre" | "post" } 로 함께 돌려줍니다.
// 월별 종가: 요청에 monthly: { symbols: ["QQQ", "KRW=X"], from: "2021-01" } 를 넣으면 monthly: { QQQ: { "2021-01": 330.1, ... } } 로
// 달마다 마지막 종가(배당 반영 수정 종가)를 돌려줍니다. 이번 달은 지금 가격이에요. 종목은 4개까지.
// 응답의 meta.naver 에 네이버 조회 결과("ok" 또는 실패 사유)를 적습니다. 필드가 늘었을 뿐 기존 응답 형식은 그대로입니다.
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const HOSTS = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];
const MAX_SYMBOLS = 60;
const NAVER = "https://polling.finance.naver.com";
const NAVER_TIMEOUT = 5000;
const YAHOO_TIMEOUT = 8000;

function timeoutSignal(ms: number): AbortSignal | undefined {
  try { return AbortSignal.timeout(ms); } catch (_e) { return undefined; }
}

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
        headers: { "User-Agent": UA, "Accept": "application/json" }, signal: timeoutSignal(YAHOO_TIMEOUT),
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
        headers: { "User-Agent": UA, "Accept": "application/json" }, signal: timeoutSignal(YAHOO_TIMEOUT),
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
        headers: { "User-Agent": UA, "Accept": "application/json" }, signal: timeoutSignal(YAHOO_TIMEOUT),
      });
      if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
      return parseFxHistory(await res.json(), list);
    } catch (e) { lastErr = (e as Error).message || String(e); }
  }
  throw new Error(lastErr);
}

// 월별 종가(배당 반영). 키는 그 봉이 속한 달(YYYY-MM)입니다.
export function parseMonthly(data: any): Record<string, number> {
  const r = data?.chart?.result?.[0];
  if (!r) throw new Error(data?.chart?.error?.description || "결과 없음");
  // 월봉 시각은 그 달 1일 0시(거래소 현지)예요. 지금의 gmtoffset을 쓰면 서머타임 달이 앞달로 밀리니, 12시간을 더해 UTC 날짜로 달을 정해요.
  const ts: number[] = r.timestamp || [];
  const adj: (number | null)[] = r.indicators?.adjclose?.[0]?.adjclose || [];
  const closes: (number | null)[] = r.indicators?.quote?.[0]?.close || [];
  const out: Record<string, number> = {};
  for (let i = 0; i < ts.length; i++) {
    const v = Number(adj[i] ?? closes[i]);
    if (!Number.isFinite(v) || v <= 0) continue;
    out[new Date((ts[i] + 43200) * 1000).toISOString().slice(0, 7)] = Math.round(v * 10000) / 10000;
  }
  return out;
}

async function fetchMonthly(sym: string, from: string) {
  const p1 = Math.floor(Date.parse(from + "-01T00:00:00Z") / 1000) - 40 * 86400;
  const p2 = Math.floor(Date.now() / 1000) + 86400;
  let lastErr = "월별 시세 조회 실패";
  for (const host of HOSTS) {
    try {
      const res = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(sym)}?period1=${p1}&period2=${p2}&interval=1mo`, {
        headers: { "User-Agent": UA, "Accept": "application/json" }, signal: timeoutSignal(YAHOO_TIMEOUT),
      });
      if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
      return parseMonthly(await res.json());
    } catch (e) { lastErr = (e as Error).message || String(e); }
  }
  throw new Error(lastErr);
}

/* ---------- 네이버 증권 (한국 종목) ---------- */

// "71,200" / "-1,200" / 71200 -> 숫자. 숫자가 아니면 NaN.
export function numKR(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return NaN;
  const t = v.replace(/[,\s원]/g, "").replace(/[−–]/g, "-");
  if (!/^[+-]?\d+(\.\d+)?$/.test(t)) return NaN;
  return Number(t);
}

// 앱의 티커에서 네이버 종목코드(6자리, 숫자 또는 영문 포함)를 뽑습니다. 005930.KS -> 005930
export function krCode(symbol: string): string | null {
  const s = String(symbol || "").trim().toUpperCase().replace(/\.(KS|KQ)$/, "");
  return /^[0-9][0-9A-Z]{5}$/.test(s) ? s : null;
}

// 넥스트레이드 같은 시간외 시세(있을 때만). 값이 이상하면 null.
function naverExt(o: any, regular: number): { price: number; time: string; session: "pre" | "post" } | null {
  if (!o || typeof o !== "object") return null;
  const price = numKR(o.overPrice);
  if (!Number.isFinite(price) || price <= 0) return null;
  if (regular > 0 && Math.abs(price / regular - 1) > 0.35) return null;
  const type = String(o.tradingSessionType || o.overMarketStatus || "").toUpperCase();
  const session = type.includes("PRE") ? "pre" : type.includes("AFTER") || type.includes("POST") ? "post" : null;
  if (!session) return null;
  const t = Date.parse(String(o.localTradedAt || ""));
  if (!Number.isFinite(t)) return null;
  return { price, time: new Date(t).toISOString(), session };
}

// 전일 대비 금액의 부호를 등락 구분(상승/하락)으로 맞춥니다. (네이버는 부호 없이 줄 때가 있음)
function signedChange(change: number, dir: any): number {
  if (!Number.isFinite(change)) return NaN;
  const code = String(dir?.code ?? dir ?? "");
  const name = String(dir?.name ?? "").toUpperCase();
  if (code === "4" || code === "5" || name.includes("FALL") || name.includes("LOWER")) return -Math.abs(change);
  if (code === "1" || code === "2" || name.includes("RIS") || name.includes("UPPER")) return Math.abs(change);
  if (code === "3" || name.includes("EVEN") || name.includes("UNCHANGED")) return 0;
  return change;
}

// 마지막 거래일 15:30(한국시간) 추정: 장 마감 뒤 받은 시세에 거래 시각이 없을 때만 씁니다.
export function lastKrClose(nowMs: number): string {
  const kst = new Date(nowMs + 9 * 3600000);
  const d = new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate(), 15, 30) - 9 * 3600000);
  const minutes = kst.getUTCHours() * 60 + kst.getUTCMinutes();
  if (minutes < 15 * 60 + 30) d.setUTCDate(d.getUTCDate() - 1);
  while ([0, 6].includes(new Date(d.getTime() + 9 * 3600000).getUTCDay())) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString();
}

type KrQuote = { price: number; prevClose: number | null; currency: string; name: string | null; time: string; resolved: string; source: string; ext?: unknown };

// 네이버 응답 두 가지 형식을 읽습니다.
//  A) /api/realtime/domestic/stock/<코드>       -> { datas: [{ itemCode, stockName, closePrice, compareToPreviousClosePrice, compareToPreviousPrice, localTradedAt, stockExchangeType, overMarketPriceInfo }] }
//  B) /api/realtime?query=SERVICE_ITEM:<코드,…> -> { result: { time, areas: [{ datas: [{ cd, nm, nv, sv, cv, rf, ms }] }] } }
export function parseNaver(data: any, nowMs = Date.now()): Record<string, KrQuote> {
  const out: Record<string, KrQuote> = {};
  const rows: any[] = [];
  if (Array.isArray(data?.datas)) rows.push(...data.datas);
  for (const a of (Array.isArray(data?.result?.areas) ? data.result.areas : [])) if (Array.isArray(a?.datas)) rows.push(...a.datas);
  const respTime = Number(data?.result?.time);
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const code = String(r.itemCode ?? r.cd ?? "").trim().toUpperCase();
    if (!krCode(code)) continue;
    const price = numKR(r.closePrice ?? r.nv);
    if (!Number.isFinite(price) || price <= 0) continue;
    let prev = numKR(r.sv ?? r.pcv);
    if (!(prev > 0)) {
      const ch = signedChange(numKR(r.compareToPreviousClosePrice ?? r.cv), r.compareToPreviousPrice ?? r.rf);
      if (Number.isFinite(ch) && price - ch > 0) prev = price - ch;
    }
    if (!(prev > 0)) {
      const pct = numKR(r.fluctuationsRatio ?? r.cr);
      if (Number.isFinite(pct) && pct > -100) prev = price / (1 + pct / 100);
    }
    // 전일 종가가 현재가와 너무 다르면(±35% 초과) 잘못 읽은 값으로 보고 버립니다.
    const prevClose = prev > 0 && Math.abs(price / prev - 1) <= 0.35 ? Math.round(prev * 100) / 100 : null;
    let t = Date.parse(String(r.localTradedAt || ""));
    if (!Number.isFinite(t)) {
      const open = String(r.marketStatus ?? r.ms ?? "").toUpperCase() === "OPEN";
      t = open && Number.isFinite(respTime) && respTime > 0 ? respTime : Date.parse(lastKrClose(nowMs));
    }
    const ex = String(r.stockExchangeType?.code ?? r.stockExchangeType?.nameEng ?? "").toUpperCase();
    const suffix = ex.startsWith("KQ") || ex.includes("KOSDAQ") ? ".KQ" : ex.startsWith("KS") || ex.includes("KOSPI") ? ".KS" : "";
    const q: KrQuote = {
      price,
      prevClose,
      currency: "KRW",
      name: typeof (r.stockName ?? r.nm) === "string" ? String(r.stockName ?? r.nm).slice(0, 60) : null,
      time: new Date(t).toISOString(),
      resolved: code + suffix,
      source: "naver",
    };
    const ext = naverExt(r.overMarketPriceInfo, price);
    if (ext) q.ext = ext;
    out[code] = q;
  }
  return out;
}

async function naverGet(path: string): Promise<any> {
  const res = await fetch(NAVER + path, {
    headers: { "User-Agent": UA, "Accept": "application/json, text/plain, */*", "Referer": "https://finance.naver.com/" },
    signal: timeoutSignal(NAVER_TIMEOUT),
  });
  if (!res.ok) throw new Error(`네이버 HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  let text: string;
  try { text = new TextDecoder(/euc-kr|ks_c_5601|cp949/.test(ct) ? "euc-kr" : "utf-8").decode(buf); }
  catch (_e) { text = new TextDecoder().decode(buf); }
  return JSON.parse(text);
}

// 한국 종목 여러 개를 네이버에서 조회합니다. 못 받은 코드는 결과에서 빠지며, 호출한 쪽이 Yahoo로 대신 받습니다.
export async function fetchNaver(codes: string[], get: (path: string) => Promise<any> = naverGet): Promise<{ quotes: Record<string, KrQuote>; error: string | null }> {
  const want = [...new Set(codes.map(krCode).filter((c): c is string => !!c))];
  const quotes: Record<string, KrQuote> = {};
  let error: string | null = null;
  const take = (data: any) => { const got = parseNaver(data); for (const c of want) if (got[c] && !quotes[c]) quotes[c] = got[c]; };
  const missing = () => want.filter((c) => !quotes[c]);
  // 1) 여러 종목을 한 번에
  for (let i = 0; i < want.length; i += 20) {
    try { take(await get(`/api/realtime/domestic/stock/${want.slice(i, i + 20).join(",")}`)); }
    catch (e) { error = (e as Error).message || String(e); }
  }
  // 2) 남은 종목은 하나씩 (동시 6개)
  const rest = missing();
  for (let i = 0; i < rest.length; i += 6) {
    await Promise.all(rest.slice(i, i + 6).map(async (c) => {
      try { take(await get(`/api/realtime/domestic/stock/${c}`)); }
      catch (e) { error = (e as Error).message || String(e); }
    }));
  }
  // 3) 그래도 남으면 예전 형식으로 한 번 더
  const left = missing();
  if (left.length) {
    try { take(await get(`/api/realtime?query=SERVICE_ITEM:${left.join(",")}`)); }
    catch (e) { error = (e as Error).message || String(e); }
  }
  if (!missing().length) error = null;
  else if (!error) error = `네이버에 없는 종목: ${missing().join(", ")}`;
  return { quotes, error };
}

/* ---------- 미국 종목 장 전·장 후 가격 (Yahoo) ---------- */
export function parseExt(data: any) {
  const r = data?.chart?.result?.[0];
  if (!r) return null;
  const meta = r.meta || {};
  const reg = meta.currentTradingPeriod?.regular || {};
  const rs = Number(reg.start), re = Number(reg.end);
  if (!Number.isFinite(rs) || !Number.isFinite(re)) return null;
  const ts: number[] = r.timestamp || [];
  const closes: (number | null)[] = r.indicators?.quote?.[0]?.close || [];
  for (let i = ts.length - 1; i >= 0; i--) {
    const c = Number(closes[i]);
    if (!Number.isFinite(c) || c <= 0) continue;
    const t = ts[i];
    const session = t < rs ? "pre" : t >= re ? "post" : null;
    if (!session) return null;                      // 마지막 거래가 정규장 안이면 장 전·장 후 가격 없음
    const regular = Number(meta.regularMarketPrice);
    if (regular > 0 && Math.abs(c / regular - 1) > 0.35) return null;
    return { price: Math.round(c * 10000) / 10000, time: new Date(t * 1000).toISOString(), session };
  }
  return null;
}

async function fetchExt(sym: string) {
  for (const host of HOSTS) {
    try {
      const res = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=1m&includePrePost=true`, {
        headers: { "User-Agent": UA, "Accept": "application/json" }, signal: timeoutSignal(YAHOO_TIMEOUT),
      });
      if (!res.ok) continue;
      return parseExt(await res.json());
    } catch (_e) { /* 다음 호스트 */ }
  }
  return null;
}

// 배당 이력: 네이버로 받은 한국 종목은 거래소 접미사(.KS/.KQ)를 모를 수 있어 후보를 차례로 시도합니다.
async function fetchDividendsFor(symbol: string, market: string, resolved: string) {
  const list = [...new Set([resolved, ...candidates(symbol, market)].filter((x) => x && (market !== "KR" || x.includes("."))))];
  let lastErr = "배당 조회 실패";
  for (const c of list) {
    try {
      const d = await fetchDividends(c);
      if (d.events.length || c === list[list.length - 1]) return d;
    } catch (e) { lastErr = (e as Error).message; }
  }
  throw new Error(lastErr);
}

export async function quoteOne(symbol: string, market: string) {
  let lastErr = "심볼을 찾을 수 없음";
  for (const c of candidates(symbol, market)) {
    try {
      const q: any = await fetchChart(c);
      if (q?.notFound) continue;
      return { ...q, resolved: c, source: "yahoo" };
    } catch (e) {
      lastErr = (e as Error).message;
    }
  }
  throw new Error(lastErr);
}

if (typeof Deno !== "undefined") Deno.serve(async (req: Request) => {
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
  const wantExt = body.ext === true;

  // 한국 종목은 네이버에서 먼저 한꺼번에 받습니다.
  const krList = list.filter((x) => x.market === "KR" && krCode(x.symbol));
  let naver: { quotes: Record<string, KrQuote>; error: string | null } = { quotes: {}, error: null };
  if (krList.length) {
    try { naver = await fetchNaver(krList.map((x) => x.symbol)); }
    catch (e) { naver = { quotes: {}, error: (e as Error).message || String(e) }; }
  }

  const jobs = list.map(async ({ symbol, market }) => {
    const key = symbol.toUpperCase();
    try {
      const code = market === "KR" ? krCode(symbol) : null;
      const nq = code ? naver.quotes[code] : undefined;
      const q: any = nq ? { ...nq } : await quoteOne(symbol, market);   // 네이버 실패 → Yahoo
      if (wantExt && body.extUS !== false && market === "US" && !q.ext) {
        try { const ext = await fetchExt(q.resolved); if (ext) q.ext = ext; } catch (_e) { /* 없으면 생략 */ }
      }
      if (!wantExt) delete q.ext;
      quotes[key] = q;
      if (wantDiv.has(key)) {
        try { dividends[key] = await fetchDividendsFor(symbol, market, q.resolved); }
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
  const monthly: Record<string, Record<string, number>> = {};
  const monthlyErrors: Record<string, string> = {};
  const mReq = body.monthly && typeof body.monthly === "object" ? body.monthly : null;
  if (mReq) {
    const from = /^\d{4}-\d{2}$/.test(String(mReq.from || "")) && String(mReq.from) >= "1990-01" ? String(mReq.from) : "2015-01";
    const syms = [...new Set((Array.isArray(mReq.symbols) ? mReq.symbols : []).map((x: unknown) => String(x).trim().toUpperCase()))]
      .filter((x) => /^[A-Z0-9.\-=^]{1,15}$/.test(x)).slice(0, 4);
    for (const sym of syms) jobs.push((async () => {
      try { monthly[sym] = await fetchMonthly(sym, from); } catch (e) { monthlyErrors[sym] = (e as Error).message; }
    })());
  }
  await Promise.all(jobs);
  const meta = { naver: krList.length ? (naver.error || "ok") : null };
  return json({ quotes, errors, fx, dividends, divErrors, fxHist, meta, ...(mReq ? { monthly, monthlyErrors } : {}) });
});
