const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '8765', 10);
const DIR = __dirname;
const VIX_CACHE_FILE = path.join(DIR, 'vix_cache.json');
const CONS_CACHE_FILE = path.join(DIR, 'constituents_cache.json');
const BREAKOUT_HISTORY_FILE = path.join(DIR, 'breakout_history.json');
const TXF_DAY_CACHE_FILE = path.join(DIR, 'txf_day_cache.json');
const INST_CACHE_FILE = path.join(DIR, 'inst_cache.json');

const quoteCache = new Map();
let vixCache = loadJsonSafe(VIX_CACHE_FILE);
let vixCacheTime = 0;
let briefingCache = null;
let briefingCacheTime = 0;
let ctbcCache = null;
let ctbcCacheTime = 0;
let etf00406aCache = null;
let etf00406aCacheTime = 0;
let wgQuoteMap = null;
let wgQuoteTime = 0;
let twNameMap = null;

function loadJsonSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      return JSON.parse(raw);
    }
  } catch {}
  return null;
}

function saveJsonSafe(filePath, obj) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(obj), 'utf8');
  } catch {}
}

// Always compute Taiwan (Asia/Taipei, UTC+8) wall-clock time regardless of cloud server timezone
function getTwDateParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  const hour = parseInt(parts.hour === '24' ? '0' : parts.hour, 10);
  const minute = parseInt(parts.minute, 10);
  const second = parseInt(parts.second, 10);
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const yyyymmdd = `${parts.year}${parts.month}${parts.day}`;
  const hhmmss = `${String(hour).padStart(2, '0')}:${parts.minute}:${parts.second}`;
  const isWeekday = parts.weekday !== 'Sat' && parts.weekday !== 'Sun';
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour,
    minute,
    second,
    twNow: hour * 100 + minute,
    dateStr,
    yyyymmdd,
    fullStr: `${dateStr} ${hhmmss}`,
    isWeekday,
  };
}

function formatUnixToTw(unixSec) {
  return getTwDateParts(new Date(unixSec * 1000)).fullStr;
}

function formatMsToTw(ms) {
  return getTwDateParts(new Date(ms)).fullStr;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7',
        ...(options.headers || {}),
      },
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url, headers = {}, timeoutMs = 4500) {
  const res = await fetchWithTimeout(url, { headers }, timeoutMs);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

async function fetchJson(url, headers = {}, timeoutMs = 4500) {
  const txt = await fetchText(url, headers, timeoutMs);
  return JSON.parse(txt);
}

function getTwMarketState(isIndex = false, dateStr = '', hasPz = false, noMatchYet = false) {
  const tw = getTwDateParts();
  const isToday = !dateStr || dateStr === tw.dateStr;
  if (tw.isWeekday && isToday && tw.twNow >= 830 && tw.twNow < 900) {
    if (isIndex) return '未開盤';
    return hasPz ? '盤前試撮' : '未開盤';
  }
  if (tw.isWeekday && isToday && tw.twNow >= 900 && tw.twNow <= 1335) {
    if (!isIndex && noMatchYet && hasPz && tw.twNow >= 1325) return '收盤試撮';
    return '盤中';
  }
  return '已收盤';
}

function calcTwEstVolume(volume) {
  if (!volume || volume <= 0) return null;
  const tw = getTwDateParts();
  if (tw.isWeekday && tw.twNow >= 900 && tw.twNow < 1330) {
    let elapsed = (tw.hour - 9) * 60 + tw.minute + tw.second / 60.0;
    elapsed = Math.max(1.0, Math.min(270.0, elapsed));
    const curve = [
      [0, 0], [5, 0.09], [15, 0.165], [30, 0.245], [60, 0.385],
      [90, 0.495], [120, 0.58], [150, 0.655], [180, 0.725],
      [210, 0.8], [240, 0.885], [265, 0.96], [270, 1.0],
    ];
    let cumShare = 1.0;
    for (let i = 1; i < curve.length; i++) {
      const [m0, s0] = curve[i - 1];
      const [m1, s1] = curve[i];
      if (elapsed <= m1) {
        cumShare = s0 + ((elapsed - m0) / (m1 - m0)) * (s1 - s0);
        break;
      }
    }
    return Math.round(volume / Math.max(0.05, cumShare));
  }
  return Math.round(volume);
}

function resolveFreshQuote(cacheKey, candidate, refreshTwState = false, isIndex = false) {
  const cached = quoteCache.get(cacheKey);
  let chosen = null;
  if (candidate && candidate.ok) {
    if (cached && cached.ok && cached.marketTime && candidate.marketTime && candidate.marketTime < cached.marketTime) {
      chosen = cached;
    } else {
      quoteCache.set(cacheKey, candidate);
      chosen = candidate;
    }
  } else if (cached && cached.ok) {
    chosen = cached;
  } else {
    chosen = candidate;
  }

  if (refreshTwState && chosen && chosen.ok) {
    const dPart = chosen.marketTime && chosen.marketTime.length >= 10 ? chosen.marketTime.slice(0, 10) : '';
    chosen.state = getTwMarketState(isIndex, dPart);
  }
  return chosen;
}

let twSearchList = [];
async function getTwNameMap() {
  if (twNameMap && twNameMap.size > 100 && twSearchList.length > 100) return twNameMap;
  try {
    const arr = await fetchJson('https://www.wantgoo.com/investrue/all-alive', {
      Referer: 'https://www.wantgoo.com/stock/etf/00406A/constituent',
    }, 5000);
    const map = new Map();
    const list = [];
    for (const item of arr) {
      if (item.id && item.name) {
        const id = String(item.id);
        const name = String(item.name);
        map.set(id, name);
        if (/^\d{4,6}[A-Za-z]?$/.test(id) && (item.type === 'Stock' || item.type === 'ETF')) {
          const isOtc = item.market === 'OTC';
          const symbol = `${id}.${isOtc ? 'TWO' : 'TW'}`;
          const mkt = item.type === 'ETF' ? 'ETF' : (isOtc ? '上櫃' : '上市');
          list.push({ id, name, symbol, market: mkt });
        }
      }
    }
    if (map.size > 100) twNameMap = map;
    if (list.length > 100) twSearchList = list;
  } catch {}
  return twNameMap || new Map();
}

async function searchSymbols(query) {
  const q = String(query || '').trim();
  if (!q) return { ok: true, results: [] };
  const qUp = q.toUpperCase();
  const qLow = q.toLowerCase();
  await getTwNameMap();

  const twMatches = [];
  for (const item of twSearchList) {
    const idUp = item.id.toUpperCase();
    const nameLow = item.name.toLowerCase();
    let score = -1;
    if (idUp === qUp || item.symbol.toUpperCase() === qUp) score = 0;
    else if (idUp.startsWith(qUp)) score = 1;
    else if (nameLow === qLow) score = 2;
    else if (nameLow.startsWith(qLow)) score = 3;
    else if (idUp.includes(qUp)) score = 4;
    else if (nameLow.includes(qLow)) score = 5;
    if (score >= 0) twMatches.push({ ...item, score });
  }
  twMatches.sort((a, b) => a.score - b.score || a.id.localeCompare(b.id));
  const results = twMatches.slice(0, 15).map(({ id, symbol, name, market }) => ({ code: id, symbol, name, market }));

  if (/[a-zA-Z]/.test(q)) {
    try {
      const yj = await fetchJson(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0`, {}, 3500);
      const seen = new Set(results.map(r => r.symbol.toUpperCase()));
      for (const yq of (yj?.quotes || [])) {
        const sym = String(yq.symbol || '').toUpperCase();
        if (!sym || sym.endsWith('.TW') || sym.endsWith('.TWO') || seen.has(sym)) continue;
        if (!['EQUITY', 'ETF', 'INDEX'].includes(yq.quoteType)) continue;
        seen.add(sym);
        results.push({
          code: sym,
          symbol: sym,
          name: yq.shortname || yq.longname || sym,
          market: yq.quoteType === 'INDEX' ? '指數' : (yq.quoteType === 'ETF' ? '美股ETF' : '美股'),
        });
        if (results.length >= 25) break;
      }
    } catch {}
  }
  return { ok: true, results };
}

async function getWantGooQuoteMap() {
  const now = Date.now();
  if (wgQuoteMap && now - wgQuoteTime < 8000) return wgQuoteMap;
  try {
    const arr = await fetchJson('https://www.wantgoo.com/investrue/all-quote-info', {
      Referer: 'https://www.wantgoo.com/stock/etf/00406A/constituent',
    }, 5000);
    const map = new Map();
    for (const item of arr) {
      if (item.id) map.set(String(item.id), item);
    }
    if (map.size > 100) {
      wgQuoteMap = map;
      wgQuoteTime = now;
    }
  } catch {}
  return wgQuoteMap;
}

function parseWantGooItem(item, symbol, inputSymbol, name = '', isIndex = false) {
  if (!item || item.close == null || Number(item.close) <= 0) return null;
  const price = Number(item.close);
  const prev = item.previousClose && Number(item.previousClose) > 0 ? Number(item.previousClose) : price;
  const diff = price - prev;
  const pct = prev !== 0 ? (diff / prev) * 100 : 0;
  const high = item.high && Number(item.high) > 0 ? Number(item.high) : price;
  const low = item.low && Number(item.low) > 0 ? Number(item.low) : price;
  const vol = isIndex
    ? (item.millionAmount && Number(item.millionAmount) > 0 ? Math.round(Number(item.millionAmount) * 1e6) : null)
    : (item.volume != null ? Number(item.volume) : null);
  const ts = item.time ? formatMsToTw(Number(item.time)) : getTwDateParts().fullStr;
  const state = getTwMarketState(isIndex, ts.slice(0, 10));
  const ceil = item.ceil && Number(item.ceil) > 0 ? Number(item.ceil) : 0;
  const floor = item.floor && Number(item.floor) > 0 ? Number(item.floor) : 0;

  return {
    ok: true,
    symbol,
    input: inputSymbol,
    name: name || symbol,
    currency: isIndex ? 'PTS' : 'TWD',
    price: Number(price.toFixed(2)),
    prevClose: Number(prev.toFixed(2)),
    change: Number(diff.toFixed(2)),
    changePct: Number(pct.toFixed(2)),
    dayHigh: Number(high.toFixed(2)),
    dayLow: Number(low.toFixed(2)),
    volume: vol,
    volUnit: '張',
    marketTime: ts,
    state,
    isLimitUp: !isIndex && ceil > 0 && price >= ceil,
    isLimitDown: !isIndex && floor > 0 && price <= floor,
  };
}

function parseTwseItem(item, symbol, inputSymbol, isIndex = false) {
  if (!item) return null;
  const firstPos = str => {
    if (!str || str === '-') return null;
    for (const p of str.split('_')) {
      if (p && p !== '-' && Number(p) > 0) return p;
    }
    return null;
  };
  const bPrice = firstPos(item.b);
  const aPrice = firstPos(item.a);
  const hasMarketBuy = item.b && /^0+(\.0+)?_/.test(item.b) && (!item.a || item.a === '-');
  const hasMarketSell = item.a && /^0+(\.0+)?_/.test(item.a) && (!item.b || item.b === '-');

  let rawPrice = null;
  if (item.z && item.z !== '-') rawPrice = item.z;
  else if (item.pz && item.pz !== '-') rawPrice = item.pz;
  else if (hasMarketBuy && item.u && item.u !== '-') rawPrice = item.u;
  else if (hasMarketSell && item.w && item.w !== '-') rawPrice = item.w;
  else if (bPrice) rawPrice = bPrice;
  else if (aPrice) rawPrice = aPrice;
  else rawPrice = item.y;

  if (!rawPrice || rawPrice === '-' || Number(rawPrice) <= 0) return null;
  const price = Number(rawPrice);
  const prev = item.y && item.y !== '-' ? Number(item.y) : price;
  const diff = price - prev;
  const pct = prev !== 0 ? (diff / prev) * 100 : 0;
  const high = item.h && item.h !== '-' ? Number(item.h) : price;
  const low = item.l && item.l !== '-' ? Number(item.l) : price;
  const vol = item.v && item.v !== '-' ? Number(item.v) : null;
  const d = item.d && item.d.length === 8 ? `${item.d.slice(0, 4)}-${item.d.slice(4, 6)}-${item.d.slice(6, 8)}` : '';
  const hasPz = Boolean(item.pz && item.pz !== '-');
  const noMatchYet = !item.z || item.z === '-';
  const ceil = item.u && item.u !== '-' ? Number(item.u) : 0;
  const floor = item.w && item.w !== '-' ? Number(item.w) : 0;

  return {
    ok: true,
    symbol,
    input: inputSymbol,
    name: item.n || symbol,
    currency: isIndex ? 'PTS' : 'TWD',
    price: Number(price.toFixed(2)),
    prevClose: Number(prev.toFixed(2)),
    change: Number(diff.toFixed(2)),
    changePct: Number(pct.toFixed(2)),
    dayHigh: Number(high.toFixed(2)),
    dayLow: Number(low.toFixed(2)),
    volume: vol,
    volUnit: '張',
    marketTime: `${d} ${item.t || ''}`.trim(),
    state: getTwMarketState(isIndex, d, hasPz, noMatchYet),
    isLimitUp: !isIndex && ceil > 0 && price >= ceil,
    isLimitDown: !isIndex && floor > 0 && price <= floor,
  };
}

async function fetchTwBatchFallback(symbols, includeSectors = false) {
  const twseCh = [];
  const cnyesCh = [];
  for (const sym of symbols) {
    const m = sym.match(/^(\d{4,6}[A-Za-z]?)(\.(TW|TWO))?$/);
    if (!m) continue;
    const code = m[1];
    const sfx = m[3];
    cnyesCh.push(`TWS:${code}:STOCK`);
    if (sfx === 'TW') twseCh.push(`tse_${code}.tw`);
    else if (sfx === 'TWO') twseCh.push(`otc_${code}.tw`);
    else { twseCh.push(`tse_${code}.tw`); twseCh.push(`otc_${code}.tw`); }
  }
  if (includeSectors) {
    for (const sec of SECTOR_LIST) twseCh.push(`tse_${sec.code.toLowerCase()}.tw`);
  }

  const tsNonce = Date.now();
  const twseChunks = [];
  const uniqTwse = [...new Set(twseCh)];
  for (let i = 0; i < uniqTwse.length; i += 30) twseChunks.push(uniqTwse.slice(i, i + 30));
  const cnyesChunks = [];
  const uniqCnyes = [...new Set(cnyesCh)];
  for (let i = 0; i < uniqCnyes.length; i += 35) cnyesChunks.push(uniqCnyes.slice(i, i + 35));

  const [twsePages, cnyesPages] = await Promise.all([
    Promise.all(twseChunks.map(ch => fetchJsonRetry(`https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${ch.join('|')}&_=${tsNonce}`, { Referer: 'https://mis.twse.com.tw/stock/fibest.jsp' }, 10000))),
    Promise.all(cnyesChunks.map(ch => fetchJsonRetry(`https://ws.api.cnyes.com/ws/api/v1/quote/quotes/${ch.join(',')}?_=${tsNonce}`, {}, 6000))),
  ]);

  const twseMap = new Map();
  for (const page of twsePages) {
    for (const item of page?.msgArray || []) if (item.c) twseMap.set(String(item.c), item);
  }
  const cnyesMap = new Map();
  for (const page of cnyesPages) {
    for (const item of page?.data || []) if (item['0']) cnyesMap.set(String(item['0']), item);
  }
  return { twseMap, cnyesMap };
}

function parseCnyesItem(item, symbol, inputSymbol, isIndex = false) {
  if (!item || item['6'] == null) return null;
  const price = Number(item['6']);
  const prev = item['21'] != null ? Number(item['21']) : price;
  const diff = item['11'] != null ? Number(item['11']) : price - prev;
  const pct = item['56'] != null ? Number(item['56']) : (prev !== 0 ? (diff / prev) * 100 : 0);
  const high = item['12'] != null ? Number(item['12']) : price;
  const low = item['13'] != null ? Number(item['13']) : price;
  const vol = item['800001'] != null ? Number(item['800001']) : null;
  const ts = item['200007'] ? formatUnixToTw(Number(item['200007'])) : getTwDateParts().fullStr;
  return {
    ok: true,
    symbol,
    input: inputSymbol,
    name: item['200009'] || symbol,
    currency: isIndex ? 'PTS' : 'TWD',
    price: Number(price.toFixed(2)),
    prevClose: Number(prev.toFixed(2)),
    change: Number(diff.toFixed(2)),
    changePct: Number(pct.toFixed(2)),
    dayHigh: Number(high.toFixed(2)),
    dayLow: Number(low.toFixed(2)),
    volume: vol,
    volUnit: '張',
    marketTime: ts,
    state: getTwMarketState(isIndex, ts.slice(0, 10)),
  };
}

function extractYahooSeries(result, maxPoints = 50, includeTimeLabel = false) {
  const series = [];
  try {
    const tsList = result.timestamp || [];
    const closeList = result.indicators?.quote?.[0]?.close || [];
    const valid = [];
    for (let i = 0; i < tsList.length; i++) {
      if (closeList[i] != null) {
        const pt = { value: Number(Number(closeList[i]).toFixed(4)) };
        if (includeTimeLabel) pt.time = formatUnixToTw(tsList[i]).slice(5, 16);
        valid.push(pt);
      }
    }
    if (valid.length === 0) return series;
    const step = Math.max(1, Math.floor(valid.length / maxPoints));
    for (let i = 0; i < valid.length; i += step) series.push(valid[i]);
    if (series[series.length - 1].value !== valid[valid.length - 1].value) {
      series.push(valid[valid.length - 1]);
    }
  } catch {}
  return series;
}

function parseYahooJson(res, symbol, inputSymbol, maxSeries = 40) {
  try {
    const result = res?.chart?.result?.[0];
    if (!result || !result.meta) return null;
    const meta = result.meta;
    let price = Number(meta.regularMarketPrice);
    let prevClose = meta.chartPreviousClose != null ? Number(meta.chartPreviousClose) : (meta.previousClose != null ? Number(meta.previousClose) : price);
    let change = price - prevClose;
    let changePct = prevClose !== 0 ? (change / prevClose) * 100 : 0;
    const dayHigh = meta.regularMarketDayHigh != null ? Number(meta.regularMarketDayHigh) : price;
    const dayLow = meta.regularMarketDayLow != null ? Number(meta.regularMarketDayLow) : price;
    const vol = meta.regularMarketVolume != null ? Number(meta.regularMarketVolume) : null;
    let marketTime = meta.regularMarketTime ? formatUnixToTw(meta.regularMarketTime) : getTwDateParts().fullStr;

    let state = '盤中';
    if (symbol === 'BTC-USD') {
      state = '24H';
    } else if (meta.currentTradingPeriod) {
      const nowUnix = Math.floor(Date.now() / 1000);
      const { pre, regular: reg, post } = meta.currentTradingPeriod;
      if (reg && nowUnix >= reg.start && nowUnix <= reg.end) {
        state = '盤中';
      } else {
        const tsList = result.timestamp || [];
        const closeList = result.indicators?.quote?.[0]?.close || [];
        let extPrice = null;
        let extTs = 0;
        for (let i = tsList.length - 1; i >= 0; i--) {
          if (closeList[i] != null) {
            extPrice = Number(closeList[i]);
            extTs = Number(tsList[i]);
            break;
          }
        }
        const regTime = meta.regularMarketTime ? Number(meta.regularMarketTime) : 0;
        const applyExt = () => {
          if (extPrice != null && extTs > regTime) {
            prevClose = price;
            price = extPrice;
            change = price - prevClose;
            changePct = prevClose !== 0 ? (change / prevClose) * 100 : 0;
            marketTime = formatUnixToTw(extTs);
          }
        };
        if (pre && nowUnix >= pre.start && nowUnix < pre.end) {
          state = '盤前';
          applyExt();
        } else if (post && reg && nowUnix > reg.end && nowUnix <= post.end) {
          state = '盤後';
          applyExt();
        } else {
          state = '已收盤';
          if (extPrice != null && extTs > regTime) {
            state = '盤後收';
            applyExt();
          }
        }
      }
    }

    const series = maxSeries > 0 ? extractYahooSeries(result, maxSeries, false) : [];
    return {
      ok: true,
      symbol,
      input: inputSymbol,
      name: meta.shortName || meta.longName || symbol,
      currency: meta.currency,
      exchange: meta.exchangeName,
      price: Number(price.toFixed(4)),
      prevClose: Number(prevClose.toFixed(4)),
      change: Number(change.toFixed(4)),
      changePct: Number(changePct.toFixed(2)),
      dayHigh: Number(dayHigh.toFixed(4)),
      dayLow: Number(dayLow.toFixed(4)),
      volume: vol,
      volUnit: '股',
      marketTime,
      state,
      series,
    };
  } catch {
    return null;
  }
}

async function fetchTaifexDayReport() {
  try {
    const html = await fetchText('https://www.taifex.com.tw/cht/3/futDailyMarketReport', {}, 7000);
    const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(m => m[1]);
    for (const r of rows) {
      if (!/\bTX\b/.test(r)) continue;
      const cells = [...r.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
        .map(m => m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').replace(/\s+/g, ' ').trim());
      if (cells.length >= 8 && cells[0] === 'TX' && /^\d/.test(cells[5])) {
        const price = parseNumSafe(cells[5]);
        const chg = parseNumSafe(cells[6].replace(/▲/g, '').replace(/▼/g, '-'));
        const pct = parseNumSafe(cells[7].replace(/▲/g, '').replace(/▼/g, '-').replace(/%/g, ''));
        return {
          ok: true,
          symbol: 'TXF',
          price,
          prevClose: price > 0 ? price - chg : price,
          change: chg,
          changePct: pct,
          state: '已收盤',
        };
      }
    }
  } catch {}
  return { ok: false };
}

function parseTaifexTxf(resp1, resp0) {
  let best = null;
  let bestStamp = '';
  for (const entry of [{ mt: '1', data: resp1 }, { mt: '0', data: resp0 }]) {
    const list = entry.data?.RtData?.QuoteList;
    if (!Array.isArray(list)) continue;
    const item = list.find(q => /^TXF/.test(q.SymbolID) && !/-S$/.test(q.SymbolID) && q.CLastPrice);
    if (!item) continue;
    const stamp = `${item.CDate}${item.CTime}`;
    if (entry.mt === '1' && item.CTotalVolume === '0' && best) continue;
    if (!best || stamp > bestStamp) {
      best = { item, mt: entry.mt };
      bestStamp = stamp;
    }
  }
  if (!best) return { ok: false, error: '無法取得台指期資料' };
  const q = best.item;
  const price = Number(q.CLastPrice);
  const ref = q.CRefPrice ? Number(q.CRefPrice) : price;
  const diff = q.CDiff != null && q.CDiff !== '' ? Number(q.CDiff) : price - ref;
  const pct = q.CDiffRate != null && q.CDiffRate !== '' ? Number(q.CDiffRate) : (ref !== 0 ? (diff / ref) * 100 : 0);
  const high = q.CHighPrice ? Number(q.CHighPrice) : price;
  const low = q.CLowPrice ? Number(q.CLowPrice) : price;
  const t = q.CTime && q.CTime.length >= 6 ? `${q.CTime.slice(0, 2)}:${q.CTime.slice(2, 4)}:${q.CTime.slice(4, 6)}` : '';
  let d = '';
  if (q.CDate && q.CDate.length === 8) {
    const dt = new Date(Date.UTC(+q.CDate.slice(0, 4), +q.CDate.slice(4, 6) - 1, +q.CDate.slice(6, 8)));
    if (best.mt === '1' && q.CTime && q.CTime < '060000') dt.setUTCDate(dt.getUTCDate() + 1);
    d = dt.toISOString().slice(0, 10);
  }
  const tw = getTwDateParts();
  const sessionLabel = best.mt === '1'
    ? (tw.twNow >= 1500 || tw.twNow <= 500 ? '夜盤' : '夜盤收')
    : (tw.twNow >= 845 && tw.twNow <= 1345 ? '日盤' : '已收盤');
  return {
    ok: true,
    symbol: q.DispEName,
    session: sessionLabel,
    state: sessionLabel,
    price: Number(price.toFixed(2)),
    prevClose: Number(ref.toFixed(2)),
    change: Number(diff.toFixed(2)),
    changePct: Number(pct.toFixed(2)),
    dayHigh: Number(high.toFixed(2)),
    dayLow: Number(low.toFixed(2)),
    marketTime: `${d} ${t}`.trim(),
  };
}

async function fetchTaifexPost(mt) {
  const res = await fetchWithTimeout('https://mis.taifex.com.tw/futures/api/getQuoteList', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      Referer: 'https://mis.taifex.com.tw/futures/',
    },
    body: JSON.stringify({ MarketType: mt, SymbolType: 'F', KindID: '1', CID: 'TXF', ExpireMonth: '', RowSize: '全部', PageNo: '', SortColumn: '', AscDesc: 'A' }),
  }, 4000);
  if (!res.ok) return null;
  return await res.json();
}

async function fetchTaifexVix() {
  for (let offset = 0; offset <= 7; offset++) {
    const dt = new Date(Date.now() - offset * 86400000);
    const tw = getTwDateParts(dt);
    try {
      const txt = await fetchText(`https://www.taifex.com.tw/cht/7/getVixData?filesname=${tw.yyyymmdd}`, {}, 4000);
      const lines = txt.split(/\r?\n/).filter(l => /^\d{8}\s+\d+\s+[\d.]+/.test(l));
      if (lines.length === 0) continue;
      const points = [];
      for (const l of lines) {
        const parts = l.trim().split(/\s+/);
        if (parts.length >= 3) {
          const tRaw = parts[1].padStart(8, '0');
          points.push({ time: `${tRaw.slice(0, 2)}:${tRaw.slice(2, 4)}:${tRaw.slice(4, 6)}`, value: Number(parts[2]) });
        }
      }
      if (points.length > 0) {
        const first = points[0];
        const last = points[points.length - 1];
        const vals = points.map(p => p.value);
        const high = Math.max(...vals);
        const low = Math.min(...vals);
        const change = last.value - first.value;
        const changePct = first.value !== 0 ? (change / first.value) * 100 : 0;
        const step = Math.max(1, Math.floor(points.length / 60));
        const sampled = [];
        for (let i = 0; i < points.length; i += step) sampled.push(points[i]);
        if (sampled[sampled.length - 1].time !== last.time) sampled.push(last);
        const nowTw = getTwDateParts();
        const vixState = offset === 0 && nowTw.twNow >= 845 && nowTw.twNow <= 1345 ? '盤中' : '已收盤';
        const vixObj = {
          ok: true,
          date: tw.dateStr,
          time: last.time,
          value: Number(last.value.toFixed(2)),
          open: Number(first.value.toFixed(2)),
          high: Number(high.toFixed(2)),
          low: Number(low.toFixed(2)),
          change: Number(change.toFixed(2)),
          changePct: Number(changePct.toFixed(2)),
          isToday: offset === 0,
          state: vixState,
          series: sampled,
        };
        vixCache = vixObj;
        vixCacheTime = Date.now();
        saveJsonSafe(VIX_CACHE_FILE, vixObj);
        return vixObj;
      }
    } catch {}
  }
  return null;
}

const SECTOR_LIST = [
  { wg: 'IX0028', code: 'T24', name: '半導體' }, { wg: 'IX0027', code: 'T13', name: '電子工業' },
  { wg: 'IX0029', code: 'T25', name: '電腦週邊' }, { wg: 'IX0032', code: 'T28', name: '電子零組件' },
  { wg: 'IX0030', code: 'T26', name: '光電' }, { wg: 'IX0031', code: 'T27', name: '通信網路' },
  { wg: 'IX0033', code: 'T29', name: '電子通路' }, { wg: 'IX0034', code: 'T30', name: '資訊服務' },
  { wg: 'IX0035', code: 'T31', name: '其他電子' }, { wg: 'IX0039', code: 'T17', name: '金融保險' },
  { wg: 'IX0037', code: 'T15', name: '航運' }, { wg: 'IX0017', code: 'T05', name: '電機機械' },
  { wg: 'IX0018', code: 'T06', name: '電器電纜' }, { wg: 'IX0022', code: 'T08', name: '玻璃陶瓷' },
  { wg: 'IX0012', code: 'T03', name: '塑膠' }, { wg: 'IX0024', code: 'T10', name: '鋼鐵' },
  { wg: 'IX0036', code: 'T14', name: '建材營造' }, { wg: 'IX0021', code: 'T22', name: '生技醫療' },
  { wg: 'IX0010', code: 'T01', name: '水泥' }, { wg: 'IX0011', code: 'T02', name: '食品' },
  { wg: 'IX0016', code: 'T04', name: '紡織纖維' }, { wg: 'IX0026', code: 'T12', name: '汽車' },
  { wg: 'IX0038', code: 'T16', name: '觀光餐旅' }, { wg: 'IX0020', code: 'T21', name: '化學' },
];

async function getMarketParallel(stockSymbols) {
  const macroSpecs = {
    usdtwd: 'TWD=X', nikkei: '^N225', kospi: '^KS11', nq: 'NQ=F',
    sox: '^SOX', brent: 'BZ=F', btc: 'BTC-USD', tnx: '^TNX', dxy: 'DX-Y.NYB', usvix: '^VIX',
  };

  const [wgMap, twNames] = await Promise.all([getWantGooQuoteMap(), getTwNameMap()]);
  const twNowCheck = getTwDateParts();
  const isPreOpen = twNowCheck.isWeekday && twNowCheck.twNow >= 830 && twNowCheck.twNow < 900;
  const twSymbols = stockSymbols.filter(s => /^(\d{4,6}[A-Za-z]?)(\.(TW|TWO))?$/.test(s));
  const usStocks = stockSymbols.filter(s => !/^(\d{4,6}[A-Za-z]?)(\.(TW|TWO))?$/.test(s));
  const fbPromise = (wgMap && !isPreOpen) ? Promise.resolve({ twseMap: new Map(), cnyesMap: new Map() }) : fetchTwBatchFallback(twSymbols, !wgMap);

  const yahooMacroEntries = await Promise.all(
    Object.entries(macroSpecs).map(async ([k, sym]) => {
      try {
        const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=5m&range=1d`, {}, 4000);
        return [k, parseYahooJson(j, sym, sym, 40) || { ok: false }];
      } catch {
        return [k, { ok: false }];
      }
    })
  );
  const macroResults = Object.fromEntries(yahooMacroEntries);

  const usStockEntries = await Promise.all(
    usStocks.map(async sym => {
      try {
        const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=5m&range=1d&includePrePost=true`, {}, 4000);
        return [sym, parseYahooJson(j, sym, sym, 0) || { ok: false, symbol: sym, input: sym }];
      } catch {
        return [sym, { ok: false, symbol: sym, input: sym }];
      }
    })
  );
  const usMap = Object.fromEntries(usStockEntries);

  const tsNonce = Date.now();
  const [cnyesRes, txf1, txf0, fbMaps] = await Promise.all([
    fetchJson(`https://ws.api.cnyes.com/ws/api/v1/quote/quotes/TWS:TSE01:INDEX,TWS:OTC01:INDEX,TWF:TXF:FUTURES?_=${tsNonce}`, {}, 4000).catch(() => null),
    fetchTaifexPost('1').catch(() => null),
    fetchTaifexPost('0').catch(() => null),
    fbPromise,
  ]);

  const cnyesMap = {};
  if (cnyesRes?.data) {
    for (const item of cnyesRes.data) if (item['0']) cnyesMap[item['0']] = item;
  }

  let taiex = wgMap ? parseWantGooItem(wgMap.get('0000'), 'TAIEX', 'TAIEX', '集中市場加權指數', true) : null;
  if (!taiex) taiex = parseCnyesItem(cnyesMap['TWS:TSE01:INDEX'], 'TAIEX', 'TAIEX', true);
  taiex = resolveFreshQuote('TAIEX', taiex, true, true) || { ok: false };
  if (taiex.ok) taiex.estVolume = calcTwEstVolume(taiex.volume);

  let otc = wgMap ? parseWantGooItem(wgMap.get('TWO'), 'OTC', 'OTC', '櫃買市場加權指數', true) : null;
  if (!otc) otc = parseCnyesItem(cnyesMap['TWS:OTC01:INDEX'], 'OTC', 'OTC', true);
  otc = resolveFreshQuote('OTC', otc, true, true) || { ok: false };
  if (otc.ok) otc.estVolume = calcTwEstVolume(otc.volume);

  const heatmap = [];
  for (const sec of SECTOR_LIST) {
    let parsed = wgMap ? parseWantGooItem(wgMap.get(sec.wg), sec.code, sec.code, sec.name, true) : null;
    if (!parsed) parsed = parseTwseItem(fbMaps.twseMap.get(sec.code.toLowerCase()), sec.code, sec.code, true);
    parsed = resolveFreshQuote(`SEC:${sec.code}`, parsed, true, true);
    if (parsed && parsed.ok) {
      heatmap.push({ code: sec.code, name: sec.name, price: parsed.price, changePct: parsed.changePct });
    }
  }

  let txf = parseTaifexTxf(txf1, txf0);
  if (cnyesMap['TWF:TXF:FUTURES']) {
    const cTxf = parseCnyesItem(cnyesMap['TWF:TXF:FUTURES'], 'TXF', 'TXF', true);
    if (cTxf && cTxf.ok) {
      const tw = getTwDateParts();
      const sess = tw.twNow >= 845 && tw.twNow <= 1345 ? '日盤' : (tw.twNow >= 1500 || tw.twNow <= 500 ? '夜盤' : '夜盤收');
      cTxf.session = sess;
      cTxf.state = sess;
      if (!txf.ok || cTxf.marketTime > txf.marketTime) txf = cTxf;
    }
  }
  txf = resolveFreshQuote('TXF', txf) || { ok: false, error: '無法取得台指期資料' };

  const tw = getTwDateParts();
  const isVixLive = tw.isWeekday && tw.twNow >= 845 && tw.twNow <= 1345;
  const vixTtl = isVixLive ? 60000 : 900000;
  let vix = vixCache;
  if (!vixCache || Date.now() - vixCacheTime >= vixTtl) {
    const freshVix = await fetchTaifexVix();
    if (freshVix) vix = freshVix;
    else if (vixCache) vixCacheTime = Date.now();
  }
  if (vix && vix.ok) vix.state = isVixLive ? '盤中' : '已收盤';

  const hasEtf = stockSymbols.some(s => /^00\d{2,4}[A-Za-z]?/.test(s));
  const etfNavMap = hasEtf ? await getAllEtfNavMap() : null;

  const stocks = stockSymbols.map(sym => {
    const m = sym.match(/^(\d{4,6}[A-Za-z]?)(\.(TW|TWO))?$/);
    if (m) {
      const code = m[1];
      const sfx = m[3] || 'TW';
      const nm = twNames.get(code) || code;
      let parsed = (isPreOpen && fbMaps.twseMap.get(code)) ? parseTwseItem(fbMaps.twseMap.get(code), `${code}.${sfx}`, sym) : null;
      if (!parsed && wgMap) parsed = parseWantGooItem(wgMap.get(code), `${code}.${sfx}`, sym, nm);
      if (!parsed) parsed = parseTwseItem(fbMaps.twseMap.get(code), `${code}.${sfx}`, sym);
      if (!parsed) parsed = parseCnyesItem(fbMaps.cnyesMap.get(`TWS:${code}:STOCK`), `${code}.${sfx}`, sym);
      const out = resolveFreshQuote(`STK:${sym}`, parsed, !isPreOpen, false) || { ok: false, symbol: sym, input: sym };
      if (out.ok && etfNavMap && etfNavMap.has(code)) {
        const info = etfNavMap.get(code);
        out.nav = info.nav;
        out.premDiscPct = info.premDiscPct;
      }
      return out;
    }
    return resolveFreshQuote(`STK:${sym}`, usMap[sym], false, false) || { ok: false, symbol: sym, input: sym };
  });

  return {
    updatedAt: getTwDateParts().fullStr,
    taiex, otc, txf,
    vix: vix || { ok: false, error: '無法取得 TAIFEX 波動率指數資料' },
    ...macroResults,
    heatmap,
    stocks,
  };
}

let allEtfNavMap = null;
let allEtfNavMapTime = 0;

async function getAllEtfNavMap() {
  if (allEtfNavMap && Date.now() - allEtfNavMapTime < 25000) return allEtfNavMap;
  try {
    const j = await fetchJson(`https://mis.twse.com.tw/stock/data/all_etf.txt?_=${Date.now()}`, {
      Referer: 'https://mis.twse.com.tw/stock/etf_nav.jsp?ex=tse',
    }, 6000);
    if (j?.a1) {
      const map = new Map();
      for (const grp of j.a1) {
        for (const m of grp.msgArray || []) {
          if (m.a && m.f) {
            map.set(String(m.a), {
              nav: Number(m.f),
              premDiscPct: m.g != null && m.g !== '' ? Number(m.g) : 0,
            });
          }
        }
      }
      if (map.size > 10) {
        allEtfNavMap = map;
        allEtfNavMapTime = Date.now();
        return map;
      }
    }
  } catch {}
  return allEtfNavMap;
}

async function getWatchlistOnly(stockSymbols) {
  if (!stockSymbols.length) return [];
  const [wgMap, twNames] = await Promise.all([getWantGooQuoteMap(), getTwNameMap()]);
  const twNowCheck = getTwDateParts();
  const isPreOpen = twNowCheck.isWeekday && twNowCheck.twNow >= 830 && twNowCheck.twNow < 900;
  const twSymbols = stockSymbols.filter(s => /^(\d{4,6}[A-Za-z]?)(\.(TW|TWO))?$/.test(s));
  const usStocks = stockSymbols.filter(s => !/^(\d{4,6}[A-Za-z]?)(\.(TW|TWO))?$/.test(s));
  const hasEtf = stockSymbols.some(s => /^00\d{2,4}[A-Za-z]?/.test(s));
  const [fbMaps, usEntries, etfNavMap] = await Promise.all([
    (wgMap && !isPreOpen) ? Promise.resolve({ twseMap: new Map(), cnyesMap: new Map() }) : fetchTwBatchFallback(twSymbols, false),
    Promise.all(
      usStocks.map(async sym => {
        try {
          const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=5m&range=1d&includePrePost=true`, {}, 4000);
          return [sym, parseYahooJson(j, sym, sym, 0) || { ok: false, symbol: sym, input: sym }];
        } catch {
          return [sym, { ok: false, symbol: sym, input: sym }];
        }
      })
    ),
    hasEtf ? getAllEtfNavMap() : Promise.resolve(null),
  ]);
  const usMap = Object.fromEntries(usEntries);

  return stockSymbols.map(sym => {
    const m = sym.match(/^(\d{4,6}[A-Za-z]?)(\.(TW|TWO))?$/);
    if (m) {
      const code = m[1];
      const sfx = m[3] || 'TW';
      const nm = twNames.get(code) || code;
      let parsed = (isPreOpen && fbMaps.twseMap.get(code)) ? parseTwseItem(fbMaps.twseMap.get(code), `${code}.${sfx}`, sym) : null;
      if (!parsed && wgMap) parsed = parseWantGooItem(wgMap.get(code), `${code}.${sfx}`, sym, nm);
      if (!parsed) parsed = parseTwseItem(fbMaps.twseMap.get(code), `${code}.${sfx}`, sym);
      if (!parsed) parsed = parseCnyesItem(fbMaps.cnyesMap.get(`TWS:${code}:STOCK`), `${code}.${sfx}`, sym);
      const out = resolveFreshQuote(`STK:${sym}`, parsed, !isPreOpen, false) || { ok: false, symbol: sym, input: sym };
      if (out.ok && etfNavMap && etfNavMap.has(code)) {
        const info = etfNavMap.get(code);
        out.nav = info.nav;
        out.premDiscPct = info.premDiscPct;
      }
      return out;
    }
    return resolveFreshQuote(`STK:${sym}`, usMap[sym], false, false) || { ok: false, symbol: sym, input: sym };
  });
}

async function fetchSingleQuote(symbol) {
  const m = symbol.match(/^(\d{4,6}[A-Za-z]?)(\.(TW|TWO))?$/);
  if (m) {
    const code = m[1];
    const [wgMap, twNames] = await Promise.all([getWantGooQuoteMap(), getTwNameMap()]);
    let sfx = m[3];
    if (!sfx) {
      try {
        const otcList = await fetchJson('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O', {}, 4000);
        sfx = otcList.some(r => r.SecuritiesCompanyCode === code) ? 'TWO' : 'TW';
      } catch { sfx = 'TW'; }
    }
    const nm = twNames.get(code) || code;
    let parsed = wgMap ? parseWantGooItem(wgMap.get(code), `${code}.${sfx}`, symbol, nm) : null;
    if (!parsed) {
      const fb = await fetchTwBatchFallback([`${code}.${sfx}`], false);
      parsed = parseTwseItem(fb.twseMap.get(code), `${code}.${sfx}`, symbol) || parseCnyesItem(fb.cnyesMap.get(`TWS:${code}:STOCK`), `${code}.${sfx}`, symbol);
    }
    if (parsed) return parsed;
  }
  const candidates = /^\d{4,6}[A-Za-z]?$/.test(symbol) ? [`${symbol}.TW`, `${symbol}.TWO`] : [symbol];
  for (const sym of candidates) {
    try {
      const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1m&range=1d&includePrePost=true`, {}, 4000);
      const res = parseYahooJson(j, sym, symbol, 0);
      if (res) return res;
    } catch {}
  }
  return { ok: false, symbol, input: symbol, error: `無法取得 ${symbol} 報價` };
}

async function fetchChartHistory(symbol, range = '1d', tf = '') {
  if (symbol === 'VIX') {
    const v = vixCache || await fetchTaifexVix();
    if (v && v.ok) return { ok: true, symbol: 'TAIWAN VIX', range: '1d', series: v.series, candles: [] };
    return { ok: false, error: '無法取得 VIX 走勢' };
  }
  const yahooSym = symbol === 'TAIEX' || symbol === 'TXF' ? '^TWII' : (symbol === 'OTC' ? '^TWOII' : symbol);
  const tfMap = {
    '1m':  ['1m',  '5d'],
    '5m':  ['5m',  '5d'],
    '15m': ['15m', '1mo'],
    '30m': ['30m', '1mo'],
    '60m': ['60m', '3mo'],
    '1d':  ['1d',  '5y'],
    '1wk': ['1wk', 'max'],
    '1mo': ['1mo', 'max'],
  };
  let interval, reqRange;
  if (tf && tfMap[tf]) {
    [interval, reqRange] = tfMap[tf];
  } else {
    reqRange = range;
    interval = range === '1d' ? '2m' : (range === '5d' ? '15m' : (range === '1mo' ? '1h' : '1d'));
  }
  try {
    const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=${interval}&range=${reqRange}`, {}, 6500);
    const result = j.chart.result[0];
    const tsList = result.timestamp || [];
    const q = result.indicators?.quote?.[0] || {};
    const isIntraday = /[mh]$/.test(interval);
    const candles = [];
    const series = [];
    for (let i = 0; i < tsList.length; i++) {
      const c = q.close?.[i];
      if (c == null) continue;
      const cVal = Number(c);
      const oVal = q.open?.[i] != null ? Number(q.open[i]) : cVal;
      const hVal = q.high?.[i] != null ? Number(q.high[i]) : Math.max(oVal, cVal);
      const lVal = q.low?.[i] != null ? Number(q.low[i]) : Math.min(oVal, cVal);
      const vVal = q.volume?.[i] != null ? Number(q.volume[i]) : 0;
      const fullStr = formatUnixToTw(tsList[i]);
      const tLabel = isIntraday ? fullStr.slice(5, 16).replace('-', '/') : fullStr.slice(0, 10);
      candles.push({
        time: tLabel,
        open: Number(oVal.toFixed(4)),
        high: Number(hVal.toFixed(4)),
        low: Number(lVal.toFixed(4)),
        close: Number(cVal.toFixed(4)),
        volume: vVal,
      });
      series.push({ time: tLabel, value: Number(cVal.toFixed(4)) });
    }
    if (interval === '1d' && candles.length > 0) {
      const twNow = getTwDateParts();
      if (twNow.isWeekday && twNow.twNow >= 900 && candles[candles.length - 1].time !== twNow.dateStr) {
        let wgKey = null;
        let isIdx = false;
        if (symbol === 'TAIEX') { wgKey = '0000'; isIdx = true; }
        else if (symbol === 'OTC') { wgKey = 'TWO'; isIdx = true; }
        else {
          const mSym = symbol.match(/^(\d{4,6}[A-Za-z]?)\.(TW|TWO)$/i);
          if (mSym) wgKey = mSym[1];
        }
        if (wgKey) {
          const wgMap = await getWantGooQuoteMap();
          const wg = wgMap ? wgMap.get(wgKey) : null;
          if (wg && wg.open > 0 && wg.close > 0 && wg.time && formatMsToTw(Number(wg.time)).startsWith(twNow.dateStr)) {
            const cVal = Number(wg.close);
            const oVal = Number(wg.open);
            const hVal = wg.high > 0 ? Number(wg.high) : Math.max(oVal, cVal);
            const lVal = wg.low > 0 ? Number(wg.low) : Math.min(oVal, cVal);
            const vVal = isIdx
              ? (wg.millionAmount > 0 ? Math.round(Number(wg.millionAmount) * 1e6) : 0)
              : (wg.volume != null ? Math.round(Number(wg.volume) * 1000) : 0);
            candles.push({
              time: twNow.dateStr,
              open: Number(oVal.toFixed(4)),
              high: Number(hVal.toFixed(4)),
              low: Number(lVal.toFixed(4)),
              close: Number(cVal.toFixed(4)),
              volume: vVal,
            });
            series.push({ time: twNow.dateStr, value: Number(cVal.toFixed(4)) });
          }
        }
      }
    }
    const sliced = candles.length > 2000 ? candles.slice(-2000) : candles;
    return { ok: sliced.length > 0, symbol, range: reqRange, tf, series, candles: sliced };
  } catch {
    return { ok: false, error: `無法取得 ${symbol} 圖表資料` };
  }
}

async function getMarketBriefing() {
  if (briefingCache && Date.now() - briefingCacheTime < 120000) return briefingCache;
  const usSpecs = { dji: '^DJI', gspc: '^GSPC', ixic: '^IXIC', sox: '^SOX', tsm: 'TSM', vix: '^VIX', tnx: '^TNX' };
  const cats = ['us_stock', 'wd_macro', 'tw_stock'];

  const [usEntries, newsEntries] = await Promise.all([
    Promise.all(Object.entries(usSpecs).map(async ([k, sym]) => {
      try {
        const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=5m&range=1d`, {}, 4500);
        return [k, parseYahooJson(j, sym, sym, 0) || { ok: false }];
      } catch { return [k, { ok: false }]; }
    })),
    Promise.all(cats.map(async cat => {
      try {
        const j = await fetchJson(`https://api.cnyes.com/media/api/v1/newslist/category/${cat}?limit=8`, {}, 4500);
        const items = (j.items?.data || []).map(n => ({
          id: n.newsId,
          title: n.title,
          time: n.publishAt ? formatUnixToTw(n.publishAt).slice(5, 16) : '',
          category: cat,
          url: `https://news.cnyes.com/news/id/${n.newsId}`,
        }));
        return [cat, items];
      } catch { return [cat, []]; }
    })),
  ]);

  const us = Object.fromEntries(usEntries);
  const news = Object.fromEntries(newsEntries);

  let score = 0;
  const reasons = [];
  const txf = quoteCache.get('TXF');
  if (txf && txf.ok) {
    if (txf.changePct >= 0.4) { score += 2; reasons.push(`台指期 (${txf.session}) 上漲 ${txf.changePct}%，具開高支撐`); }
    else if (txf.changePct <= -0.4) { score -= 2; reasons.push(`台指期 (${txf.session}) 下跌 ${txf.changePct}%，開盤恐承壓`); }
    else reasons.push(`台指期 (${txf.session}) 變動 ${txf.changePct}%，波動溫和`);
  }
  if (us.sox.ok) {
    const p = us.sox.changePct;
    if (p >= 0.8) { score += 2; reasons.push(`費半指數走強 (+${p}%)，有利電子與半導體權值股`); }
    else if (p <= -0.8) { score -= 2; reasons.push(`費半指數走弱 (${p}%)，留意半導體族群拉回壓力`); }
    else reasons.push(`費半指數小幅波動 (${p}%)`);
  }
  if (us.tsm.ok) {
    const p = us.tsm.changePct;
    if (p >= 0.8) { score += 2; reasons.push(`台積電 ADR 上漲 (+${p}%)，助益台股權值表現`); }
    else if (p <= -0.8) { score -= 2; reasons.push(`台積電 ADR 下跌 (${p}%)，壓抑大盤指數空間`); }
    else reasons.push(`台積電 ADR 變動 (${p}%)`);
  }
  if (us.ixic.ok) {
    if (us.ixic.changePct >= 0.5) score += 1;
    else if (us.ixic.changePct <= -0.5) score -= 1;
  }
  if (us.vix.ok) {
    const vp = us.vix.price;
    const vc = us.vix.changePct;
    const vSign = vc > 0 ? '+' : '';
    if (vp >= 25) {
      score -= 1;
      reasons.push(`CBOE VIX 為 ${vp} (${vSign}${vc}%)，處於偏高警戒水位，市場避險情緒較濃`);
    } else if (vc <= -5) {
      score += 1;
      reasons.push(`CBOE VIX 大幅回落至 ${vp} (${vc}%)，市場恐慌情緒明顯降溫`);
    } else {
      reasons.push(`CBOE VIX 為 ${vp} (${vSign}${vc}%)，波動情緒穩定`);
    }
  }
  if (vixCache && vixCache.ok) {
    reasons.push(`台指 VIX 參考值 ${vixCache.value} (${vixCache.date})`);
  }
  if (us.tnx.ok && us.tnx.changePct >= 1.5) {
    score -= 1;
    reasons.push(`美債 10 年期殖利率攀升至 ${us.tnx.price}%，留意科技股估值壓力`);
  }

  const stance = score >= 2 ? '偏多看待' : (score <= -2 ? '偏空承壓' : '區間震盪');
  const tone = score >= 2 ? 'up' : (score <= -2 ? 'down' : 'flat');
  briefingCache = { updatedAt: getTwDateParts().fullStr, us, news, outlook: { stance, tone, score, reasons } };
  briefingCacheTime = Date.now();
  return briefingCache;
}

const consCacheMap = new Map();
async function getDailyConstituents(etfCode = '00406A') {
  const code = /^00\d{2,4}[A-Za-z]?$/i.test(etfCode) ? etfCode.toUpperCase() : '00406A';
  const todayStr = getTwDateParts().dateStr;
  const memCached = consCacheMap.get(code);
  if (memCached && memCached.ok && memCached.date === todayStr && memCached.etf00406a?.length > 0 && memCached.nav) {
    return memCached;
  }
  const cached = code === '00406A' ? loadJsonSafe(CONS_CACHE_FILE) : null;
  if (cached && cached.ok && cached.date === todayStr && cached.etf00406a?.length > 0 && cached.nav) {
    consCacheMap.set(code, cached);
    return cached;
  }
  try {
    const [hJson, otcList] = await Promise.all([
      fetchJson(`https://www.wantgoo.com/stock/etf/${code}/all-constituent-combine-data`, { Referer: `https://www.wantgoo.com/stock/etf/${code}/constituent` }, 10000),
      fetchJson('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O', {}, 6000).catch(() => []),
    ]);
    const otcSet = new Set(otcList.map(r => String(r.SecuritiesCompanyCode || '')));
    const items = (hJson.stockHoldings || [])
      .slice()
      .sort((a, b) => Number(b.weight) - Number(a.weight))
      .map(s => {
        const sc = String(s.stockCode || '');
        return {
          symbol: `${sc}${otcSet.has(sc) ? '.TWO' : '.TW'}`,
          name: String(s.stockName || ''),
          shares: Number(s.shares || 0),
          weight: Number(Number(s.weight).toFixed(2)),
        };
      });
    const out = {
      ok: true,
      code,
      date: todayStr,
      nav: hJson.nav,
      futures: (hJson.futuresPositions || []).map(f => ({
        code: String(f.contractCode), name: String(f.targetName), contracts: Number(f.contracts), weight: Number(Number(f.weight).toFixed(2)),
      })),
      options: (hJson.optionsPositions || []).map(o => ({
        code: String(o.contractCode), name: String(o.contractName), month: String(o.contractMonth),
        contracts: Number(o.contracts), type: String(o.optionType), weight: Number(Number(o.weight).toFixed(2)),
      })),
      etf00406a: items,
    };
    consCacheMap.set(code, out);
    if (code === '00406A') saveJsonSafe(CONS_CACHE_FILE, out);
    return out;
  } catch {
    if (memCached && memCached.ok) return memCached;
    if (cached && cached.ok) return cached;
    return { ok: false, error: `無法更新 ${code} 每日成分股資料` };
  }
}

const etfNavCacheMap = new Map();
const etfOfficialMap = new Map();
const moneyDjNavCache = new Map();

async function fetchMoneyDjLatestNav(code) {
  const cached = moneyDjNavCache.get(code);
  if (cached && Date.now() - cached.time < 600000) return cached.data;
  try {
    const html = await fetchText(`https://www.moneydj.com/ETF/X/Basic/Basic0003.xdjhtm?etfid=${encodeURIComponent(code)}.TW`, {}, 6000);
    const m = html.match(/淨值\((\d{4}\/\d{2}\/\d{2})\)[\s\S]{0,160}?(\d+\.\d{2,4})\(/);
    if (m) {
      const data = { ok: true, navDate: m[1].replace(/\//g, '-'), nav: Number(m[2]) };
      moneyDjNavCache.set(code, { data, time: Date.now() });
      return data;
    }
  } catch {}
  return { ok: false };
}

async function getEtf00406aNav(etfCode = '00406A') {
  const code = /^00\d{2,4}[A-Za-z]?$/i.test(etfCode) ? etfCode.toUpperCase() : '00406A';
  const cachedNav = etfNavCacheMap.get(code);
  if (cachedNav && Date.now() - cachedNav.time < 10000) return cachedNav.data;
  const cons = await getDailyConstituents(code);
  if (!cons.ok) return { ok: false, error: `無法取得 ${code} 持股資料` };

  const twNowPre = getTwDateParts();
  const isPreOpenEtf = twNowPre.isWeekday && twNowPre.twNow >= 830 && twNowPre.twNow < 900;
  const [wgMap, twNames] = await Promise.all([getWantGooQuoteMap(), getTwNameMap()]);
  const fbMaps = (wgMap && !isPreOpenEtf)
    ? { twseMap: new Map(), cnyesMap: new Map() }
    : await fetchTwBatchFallback([...cons.etf00406a.map(e => e.symbol), `${code}.TW`], false);
  const tsNonce = Date.now();
  const needCtbc = !ctbcCache || Date.now() - ctbcCacheTime >= 45000;

  const [cnyesRes, txf1, txf0, ctbcRes] = await Promise.all([
    fetchJson(`https://ws.api.cnyes.com/ws/api/v1/quote/quotes/TWF:TXF:FUTURES,TWS:${code}:STOCK?_=${tsNonce}`, {}, 4000).catch(() => null),
    fetchTaifexPost('1').catch(() => null),
    fetchTaifexPost('0').catch(() => null),
    needCtbc
      ? fetchJson(`https://mis.twse.com.tw/stock/data/all_etf.txt?_=${tsNonce}`, { Referer: 'https://mis.twse.com.tw/stock/etf_nav.jsp?ex=tse' }, 8000).catch(() => null)
      : Promise.resolve(null),
  ]);

  const cnyesMap = {};
  if (cnyesRes?.data) for (const item of cnyesRes.data) if (item['0']) cnyesMap[item['0']] = item;

  if (ctbcRes?.a1) {
    for (const m of ctbcRes.a1.flatMap(g => g.msgArray || [])) {
      if (m.a) {
        etfOfficialMap.set(String(m.a).toUpperCase(), {
          ok: true,
          marketPrice: Number(m.e),
          officialNav: Number(m.f),
          premDiscPct: Number(m.g),
          prevNav: Number(m.h),
          units: Number(m.c || 0),
          date: m.i,
          time: m.j,
        });
      }
    }
    ctbcCacheTime = Date.now();
    if (etfOfficialMap.has('00406A')) ctbcCache = etfOfficialMap.get('00406A');
  }

  let ctbc = etfOfficialMap.get(code) ? { ...etfOfficialMap.get(code) } : { ok: false };
  const c00406 = cnyesMap[`TWS:${code}:STOCK`]
    ? parseCnyesItem(cnyesMap[`TWS:${code}:STOCK`], `${code}.TW`, `${code}.TW`)
    : null;
  if (!ctbc.ok && c00406?.ok) {
    ctbc.marketPrice = c00406.price;
  }

  const twPartsToday = getTwDateParts();
  const todayStr = twPartsToday.dateStr;
  const todayYyyymmdd = twPartsToday.yyyymmdd;
  const useCtbcFallbackBase = (cons.date !== todayStr && ctbc.ok && ctbc.date === todayYyyymmdd && ctbc.prevNav > 0);
  let mdjNav = null;
  if (cons.date !== todayStr && !useCtbcFallbackBase) {
    mdjNav = await fetchMoneyDjLatestNav(code);
  }
  const useMdjFallbackBase = !!(mdjNav && mdjNav.ok && mdjNav.nav > 0);
  const units = (useCtbcFallbackBase && ctbc.units > 0) ? ctbc.units : Number(cons.nav?.outstandingUnits || 1);
  const baseNav = useCtbcFallbackBase
    ? Number(ctbc.prevNav)
    : (useMdjFallbackBase ? Number(mdjNav.nav) : Number(cons.nav?.navPerUnit || 0));
  const baseNavDate = useMdjFallbackBase ? mdjNav.navDate : '';
  const baseNavStale = (cons.date !== todayStr && !useCtbcFallbackBase && !useMdjFallbackBase);
  const totalAum = (useCtbcFallbackBase || useMdjFallbackBase) ? (units * baseNav) : Number(cons.nav?.totalNetAssets || units * baseNav);

  const twNowParts = getTwDateParts();
  const isTwTradingDay = twNowParts.isWeekday && twNowParts.twNow >= 830;

  let totalStockPnl = 0;
  let totalStockCurVal = 0;
  let totalStockPrevVal = 0;
  const stockRows = cons.etf00406a.map(entry => {
    const sc = entry.symbol.split('.')[0];
    const nm = twNames.get(sc) || entry.name;
    let q = (isPreOpenEtf && fbMaps.twseMap.get(sc)) ? parseTwseItem(fbMaps.twseMap.get(sc), entry.symbol, entry.symbol) : null;
    if (!q && wgMap) q = parseWantGooItem(wgMap.get(sc), entry.symbol, entry.symbol, nm);
    if (!q) q = parseTwseItem(fbMaps.twseMap.get(sc), entry.symbol, entry.symbol);
    if (!q) q = parseCnyesItem(fbMaps.cnyesMap.get(`TWS:${sc}:STOCK`), entry.symbol, entry.symbol);
    q = resolveFreshQuote(`STK:${entry.symbol}`, q, true, false);
    const shares = Number(entry.shares || 0);
    const isTodayStock = isTwTradingDay && q?.ok && String(q.marketTime || '').startsWith(todayStr);
    const curP = q?.ok ? Number(q.price) : 0;
    const chg = isTodayStock ? Number(q.change) : 0;
    const chgPct = isTodayStock ? q.changePct : 0;
    const prvP = isTodayStock && q.prevClose ? Number(q.prevClose) : curP;
    const pnl = shares * chg;
    totalStockPnl += pnl;
    totalStockCurVal += shares * curP;
    totalStockPrevVal += shares * prvP;
    return {
      symbol: entry.symbol,
      name: q?.name || nm,
      weight: entry.weight,
      shares,
      price: q?.ok ? q.price : null,
      change: chg,
      changePct: chgPct,
      pnl: Math.round(pnl),
      navImpact: Number((pnl / units).toFixed(5)),
    };
  });

  const twParts = getTwDateParts();
  const isWeekday = twParts.isWeekday;
  const isPreOpenSim = (isWeekday && twParts.twNow >= 830 && twParts.twNow < 845);
  const isBeforePreOpen = (isWeekday && twParts.twNow < 830);
  let txf;
  if (isPreOpenSim) {
    txf = parseTaifexTxf(txf1, null);
    if (!txf.ok && cnyesMap['TWF:TXF:FUTURES']) {
      const cTxf = parseCnyesItem(cnyesMap['TWF:TXF:FUTURES'], 'TXF', 'TXF', true);
      if (cTxf?.ok) txf = cTxf;
    }
  } else if (isBeforePreOpen) {
    txf = { ok: false };
  } else {
    txf = parseTaifexTxf(null, txf0);
    if (!txf.ok && twParts.twNow >= 845 && twParts.twNow < 1500 && cnyesMap['TWF:TXF:FUTURES']) {
      const cTxf = parseCnyesItem(cnyesMap['TWF:TXF:FUTURES'], 'TXF', 'TXF', true);
      if (cTxf?.ok) txf = cTxf;
    }
    if (!txf.ok && twParts.twNow >= 1345) {
      const cachedTxf = loadJsonSafe(TXF_DAY_CACHE_FILE);
      if (cachedTxf && cachedTxf.ok && cachedTxf.date === twParts.dateStr) {
        txf = { ok: true, price: Number(cachedTxf.price), prevClose: Number(cachedTxf.prevClose), change: Number(cachedTxf.change), changePct: Number(cachedTxf.changePct), state: '已收盤' };
      } else {
        const rep = await fetchTaifexDayReport();
        if (rep.ok) txf = rep;
      }
    }
    txf = resolveFreshQuote('TXF_DAY', txf);
    if (txf && txf.ok) {
      saveJsonSafe(TXF_DAY_CACHE_FILE, { ok: true, date: twParts.dateStr, price: txf.price, prevClose: txf.prevClose, change: txf.change, changePct: txf.changePct });
    }
  }

  const futContracts = cons.futures?.[0]?.contracts || 0;
  const futWeight = cons.futures?.[0]?.weight || 0;
  const txfChg = txf?.ok ? Number(txf.change) : 0;
  const futPnl = futContracts * 200 * txfChg;
  const futNavImpact = futPnl / units;
  const stockNavImpact = totalStockPnl / units;

  const txfRefPrice = txf?.ok && txf.prevClose > 0 ? Number(txf.prevClose) : 37000;
  const txfPctMove = txf?.ok && txf.changePct ? Number(txf.changePct) : 0;
  let optEstPnl = 0;
  let optWeightedDeltaSum = 0;
  let optAbsContracts = 0;
  const optDetails = [];

  for (const o of cons.options || []) {
    const cNum = Number(o.contracts);
    const absC = Math.abs(cNum);
    const notional = cNum * 50 * txfRefPrice;
    const baseDelta = notional !== 0 && totalAum > 0
      ? Math.min(0.95, Math.max(0.1, Math.abs(((Number(o.weight) / 100) * totalAum) / notional)))
      : 0.55;
    const effDelta = /賣權|Put/.test(o.type)
      ? -1 * Math.min(0.95, Math.max(0.1, baseDelta - txfPctMove * 0.045))
      : Math.min(0.95, Math.max(0.1, baseDelta + txfPctMove * 0.045));
    const onePnl = cNum * 50 * effDelta * txfChg;
    const oneNavImp = units > 0 ? (onePnl / units) : 0;
    optEstPnl += onePnl;
    optWeightedDeltaSum += absC * Math.abs(effDelta);
    optAbsContracts += absC;
    optDetails.push({
      code: o.code,
      name: o.name,
      month: o.month,
      contracts: o.contracts,
      type: o.type,
      weight: o.weight,
      effDelta: Number(Math.abs(effDelta).toFixed(2)),
      estPnl: Math.round(onePnl),
      estNavImpact: Number(oneNavImp.toFixed(4)),
    });
  }
  const callEffDelta = optAbsContracts > 0 ? optWeightedDeltaSum / optAbsContracts : 0.55;
  const optEstNavImpact = optEstPnl / units;
  const estNav = baseNav + stockNavImpact + futNavImpact + optEstNavImpact;

  const preEtfQ = (isPreOpenEtf && fbMaps.twseMap.get(code))
    ? resolveFreshQuote(`STK:${code}.TW`, parseTwseItem(fbMaps.twseMap.get(code), `${code}.TW`, `${code}.TW`), true, false)
    : null;
  const usePreEtf = !!(isPreOpenEtf && preEtfQ?.ok && preEtfQ.price > 0);
  const mktPrice = usePreEtf ? Number(preEtfQ.price) : ((ctbc.ok && ctbc.marketPrice) ? Number(ctbc.marketPrice) : (c00406?.ok ? Number(c00406.price) : null));
  const mktPrevClose = usePreEtf && preEtfQ.prevClose != null ? Number(preEtfQ.prevClose) : ((c00406?.ok && c00406.prevClose != null) ? Number(c00406.prevClose) : null);
  const mktHigh = usePreEtf && preEtfQ.dayHigh != null ? Number(preEtfQ.dayHigh) : ((c00406?.ok && c00406.dayHigh != null) ? Number(c00406.dayHigh) : null);
  const mktLow = usePreEtf && preEtfQ.dayLow != null ? Number(preEtfQ.dayLow) : ((c00406?.ok && c00406.dayLow != null) ? Number(c00406.dayLow) : null);
  const mktChange = usePreEtf ? preEtfQ.change : ((mktPrice != null && mktPrevClose != null) ? Number((mktPrice - mktPrevClose).toFixed(2)) : (c00406?.ok ? c00406.change : null));
  const mktChangePct = usePreEtf ? preEtfQ.changePct : ((mktPrice != null && mktPrevClose > 0) ? Number((((mktPrice - mktPrevClose) / mktPrevClose) * 100).toFixed(2)) : (c00406?.ok ? c00406.changePct : null));
  const mktState = usePreEtf ? preEtfQ.state : (c00406?.ok ? c00406.state : '');

  const estNavRounded = Number(estNav.toFixed(4));
  const estNavChange = Number((estNavRounded - baseNav).toFixed(4));
  const estNavChangePct = baseNav > 0 ? Number((((estNavRounded - baseNav) / baseNav) * 100).toFixed(2)) : 0;
  if (!global.etfNavStatsMap) global.etfNavStatsMap = {};
  const navStats = global.etfNavStatsMap[code];
  if (!navStats || navStats.date !== todayStr) {
    global.etfNavStatsMap[code] = { date: todayStr, estHigh: estNavRounded, estLow: estNavRounded };
  } else {
    if (estNavRounded > navStats.estHigh) navStats.estHigh = estNavRounded;
    if (estNavRounded < navStats.estLow) navStats.estLow = estNavRounded;
  }

  const resObj = {
    ok: true,
    code,
    updatedAt: getTwDateParts().fullStr,
    holdingsDate: cons.date,
    baseNav: Number(baseNav.toFixed(4)),
    baseNavDate,
    baseNavStale,
    units,
    marketPrice: mktPrice,
    marketState: mktState,
    prevMarketPrice: mktPrevClose,
    marketHigh: mktHigh,
    marketLow: mktLow,
    marketChange: mktChange,
    marketChangePct: mktChangePct,
    stockTotalValue: Math.round(totalStockCurVal),
    stockTotalPct: totalStockPrevVal > 0 ? Number(((totalStockPnl / totalStockPrevVal) * 100).toFixed(2)) : 0,
    stockPnl: Math.round(totalStockPnl),
    stockNavImpact: Number(stockNavImpact.toFixed(4)),
    futContracts,
    futWeight,
    txfPrice: txf?.ok ? txf.price : null,
    txfChange: txfChg,
    futPnl: Math.round(futPnl),
    futNavImpact: Number(futNavImpact.toFixed(4)),
    optEstPnl: Math.round(optEstPnl),
    optEstNavImpact: Number(optEstNavImpact.toFixed(4)),
    optEffDelta: Number(callEffDelta.toFixed(2)),
    optImpliedByCtbc: ctbc.ok ? Number((ctbc.officialNav - (baseNav + stockNavImpact + futNavImpact)).toFixed(4)) : null,
    estNav: estNavRounded,
    estNavChange,
    estNavChangePct,
    estNavHigh: global.etfNavStatsMap[code].estHigh,
    estNavLow: global.etfNavStatsMap[code].estLow,
    options: optDetails,
    ctbc,
    diffVsCtbc: ctbc.ok ? Number((ctbc.officialNav - estNav).toFixed(4)) : null,
    stocks: stockRows,
  };
  etfNavCacheMap.set(code, { data: resObj, time: Date.now() });
  return resObj;
}

let twListedCompanies = null;
let twListedCompaniesTime = 0;

async function getSectorStocks(code, name = '') {
  if (!twListedCompanies || Date.now() - twListedCompaniesTime >= 6 * 3600 * 1000) {
    try {
      const arr = await fetchJson('https://openapi.twse.com.tw/v1/opendata/t187ap03_L', {}, 8000);
      if (Array.isArray(arr) && arr.length > 100) {
        twListedCompanies = arr;
        twListedCompaniesTime = Date.now();
      }
    } catch {}
  }
  if (!twListedCompanies) return { ok: false, error: '無法取得證交所產業分類清單' };

  const indCode = code.replace(/^T/, '');
  const targetCodes = indCode === '13' ? new Set(['13','24','25','26','27','28','29','30','31']) : new Set([indCode]);
  const matched = twListedCompanies.filter(r => targetCodes.has(String(r['產業別'] || '').trim()));
  const totalInSector = matched.length;
  if (totalInSector === 0) return { ok: true, code, name, totalInSector: 0, stocks: [] };

  const topSyms = matched
    .slice()
    .sort((a, b) => (Number(b['實收資本額'] || 0) - Number(a['實收資本額'] || 0)))
    .slice(0, 45)
    .map(r => `${String(r['公司代號']).trim()}.TW`);

  const stocks = await getWatchlistOnly(topSyms);
  const sortedStocks = stocks.filter(s => s && s.ok).sort((a, b) => (b.changePct ?? -999) - (a.changePct ?? -999));
  return { ok: true, code, name, totalInSector, stocks: sortedStocks };
}

let breakoutCache = null;
let breakoutCacheTime = 0;

async function getBreakoutScan() {
  const tw = getTwDateParts();
  const isWeekend = tw.dow === 0 || tw.dow === 6;
  const isAfterClose = isWeekend || tw.hhmm >= 1330;

  let histList = loadJsonSafe(BREAKOUT_HISTORY_FILE);
  if (!Array.isArray(histList)) histList = [];

  if (!isAfterClose && histList.length > 0) {
    if (breakoutCache && breakoutCache.isTrackingPrev && Date.now() - breakoutCacheTime < 12000) {
      return breakoutCache;
    }
    const prevRec = histList[0];
    const prevSyms = (prevRec.picks || []).map(p => p.symbol);
    const liveQuotes = await getWatchlistOnly(prevSyms);
    const lqMap = new Map();
    for (const lq of liveQuotes) if (lq && lq.ok) lqMap.set(lq.symbol, lq);

    const livePicks = (prevRec.picks || []).map(pk => {
      const lq = lqMap.get(pk.symbol);
      const curP = lq ? Number(lq.price) : Number(pk.pickPrice);
      const chg = lq ? Number(lq.change) : 0;
      const chgPct = lq ? Number(lq.changePct) : 0;
      const maV = Number(pk.maVal || 0);
      const dPct = maV > 0 ? Number((((curP - maV) / maV) * 100).toFixed(2)) : 0;
      return {
        symbol: pk.symbol,
        name: pk.name,
        sectorName: pk.sectorName,
        price: curP,
        change: chg,
        changePct: chgPct,
        volume: lq ? lq.volume : null,
        volUnit: lq ? lq.volUnit : '張',
        jhnShortN: pk.jhnShortN,
        maVal: maV,
        distPct: dPct,
        volRatio: 1.0,
        buyTriggerLow: Number((maV * 1.01).toFixed(2)),
        buyTriggerHigh: Number((maV * 1.015).toFixed(2)),
      };
    });

    const settledDays = histList.filter(r => r.settled);
    const totWins = settledDays.reduce((s, r) => s + Number(r.wins || 0), 0);
    const totPicks = settledDays.reduce((s, r) => s + Number(r.total || 0), 0);
    const overallWinRate = totPicks > 0 ? Number(((totWins / totPicks) * 100).toFixed(1)) : null;

    breakoutCache = {
      ok: true,
      isTrackingPrev: true,
      trackingDate: prevRec.date,
      updatedAt: tw.fullStr,
      picks: livePicks,
      stats: { totalDays: histList.length, settledDays: settledDays.length, totalPicks: totPicks, totalWins: totWins, overallWinRate },
      history: histList.slice(0, 15),
    };
    breakoutCacheTime = Date.now();
    return breakoutCache;
  }

  if (breakoutCache && !breakoutCache.isTrackingPrev && Date.now() - breakoutCacheTime < 10 * 60 * 1000) return breakoutCache;
  const wgSecMap = await getWantGooQuoteMap();
  const heatmap = [];
  for (const sec of SECTOR_LIST) {
    let parsed = wgSecMap ? parseWantGooItem(wgSecMap.get(sec.wg), sec.code, sec.code, sec.name, true) : null;
    parsed = resolveFreshQuote(`SEC:${sec.code}`, parsed, true, true);
    if (parsed && parsed.ok) heatmap.push({ code: sec.code, name: sec.name, price: parsed.price, changePct: parsed.changePct });
  }
  if (heatmap.length === 0) return { ok: false, error: '無法取得類股熱力圖資料' };
  const topSectors = heatmap.slice().sort((a, b) => (b.changePct || 0) - (a.changePct || 0)).slice(0, 10);

  if (!twListedCompanies || Date.now() - twListedCompaniesTime >= 6 * 3600 * 1000) {
    try {
      const arr = await fetchJson('https://openapi.twse.com.tw/v1/opendata/t187ap03_L', {}, 8000);
      if (Array.isArray(arr) && arr.length > 100) {
        twListedCompanies = arr;
        twListedCompaniesTime = Date.now();
      }
    } catch {}
  }
  if (!twListedCompanies) return { ok: false, error: '無法取得證交所產業分類清單' };

  const seen = new Set();
  const candList = [];
  for (const sec of topSectors) {
    const indCode = sec.code.replace(/^T/, '');
    const targetCodes = indCode === '13' ? new Set(['13','24','25','26','27','28','29','30','31']) : new Set([indCode]);
    const matched = twListedCompanies
      .filter(r => targetCodes.has(String(r['產業別'] || '').trim()))
      .sort((a, b) => (Number(b['實收資本額'] || 0) - Number(a['實收資本額'] || 0)))
      .slice(0, 6);
    for (const m of matched) {
      const sym = `${String(m['公司代號']).trim()}.TW`;
      if (!seen.has(sym)) {
        seen.add(sym);
        candList.push({ symbol: sym, name: String(m['公司簡稱'] || ''), sectorCode: sec.code, sectorName: sec.name, sectorPct: Number(sec.changePct || 0) });
      }
    }
  }

  const quotes = await getWatchlistOnly(candList.map(c => c.symbol));
  const qMap = new Map();
  for (const q of quotes) if (q && q.ok) qMap.set(q.symbol, q);

  const filteredCands = candList
    .filter(c => {
      const q = qMap.get(c.symbol);
      return q && q.changePct >= -0.5 && q.price > 5;
    })
    .sort((a, b) => (qMap.get(b.symbol).changePct - qMap.get(a.symbol).changePct))
    .slice(0, 35);

  const chartResults = await Promise.all(filteredCands.map(async c => {
    try {
      const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(c.symbol)}?interval=1d&range=6mo`, {}, 5500);
      const r = j.chart.result[0];
      const ts = r.timestamp || [];
      const q = r.indicators?.quote?.[0] || {};
      const closes = [], opens = [], lows = [], vols = [];
      for (let i = 0; i < ts.length; i++) {
        if (q.close?.[i] == null) continue;
        const cv = Number(q.close[i]);
        closes.push(cv);
        opens.push(q.open?.[i] != null ? Number(q.open[i]) : cv);
        lows.push(q.low?.[i] != null ? Number(q.low[i]) : cv);
        vols.push(q.volume?.[i] != null ? Number(q.volume[i]) : 0);
      }
      const len = closes.length;
      if (len < 35) return null;

      let bestN = 20, bestScore = -Infinity;
      for (let n = 12; n <= Math.min(30, len - 6); n++) {
        const sma = new Array(len).fill(0);
        let sum = 0;
        for (let i = 0; i < len; i++) {
          sum += closes[i];
          if (i >= n) sum -= closes[i - n];
          if (i >= n - 1) sma[i] = sum / n;
        }
        let score = (n >= 16 && n <= 25) ? 2.0 : 0;
        let inPos = false, entry = 0;
        for (let i = n + 1; i < len; i++) {
          const m = sma[i], pm = sma[i - 1];
          if (!m || !pm) continue;
          const pctA = ((closes[i] - m) / m) * 100;
          if (!inPos && pctA >= 1.0 && closes[i - 1] <= pm * 1.01) {
            inPos = true; entry = closes[i];
          } else if (!inPos && closes[i - 1] < pm && lows[i] >= lows[i - 1] && closes[i] >= opens[i]) {
            inPos = true; entry = closes[i]; score += 0.5;
          } else if (inPos && (pctA <= -1.0 || (closes[i - 1] < pm && lows[i] < lows[i - 1] && closes[i] < m))) {
            score += ((closes[i] - entry) / entry) * 100 * 0.2;
            inPos = false;
          }
        }
        if (inPos && entry > 0) score += ((closes[len - 1] - entry) / entry) * 100 * 0.2;
        if (score > bestScore) { bestScore = score; bestN = n; }
      }

      const lastIdx = len - 1;
      let maSum = 0, prevMaSum = 0;
      for (let k = lastIdx - bestN + 1; k <= lastIdx; k++) maSum += closes[k];
      for (let k = lastIdx - bestN; k <= lastIdx - 1; k++) prevMaSum += closes[k];
      const maVal = maSum / bestN;
      const prevMaVal = prevMaSum / bestN;
      const curClose = closes[lastIdx], prevClose = closes[lastIdx - 1], curOpen = opens[lastIdx];
      const distPct = ((curClose - maVal) / maVal) * 100;
      const prevDistPct = ((prevClose - prevMaVal) / prevMaVal) * 100;

      let vSum = 0;
      for (let k = Math.max(0, lastIdx - 19); k <= lastIdx; k++) vSum += vols[k];
      const avgVol20 = vSum / Math.min(20, len);
      const volRatio = avgVol20 > 0 ? vols[lastIdx] / avgVol20 : 1;

      const isRisingFromBelow = curClose > prevClose && curClose >= curOpen * 0.995 && prevDistPct <= 0.5 && distPct >= -4.5 && distPct <= 1.2;
      const qt = qMap.get(c.symbol);
      let fitScore = 100 - Math.abs(distPct - 0.2) * 12 + Math.min(2.5, volRatio) * 8 + qt.changePct * 2 + c.sectorPct * 1.5;
      if (!isRisingFromBelow) {
        if (curClose > prevClose && distPct >= -6.0 && distPct <= 1.8) fitScore -= 30;
        else return null;
      }

      return {
        symbol: c.symbol, name: c.name, sectorCode: c.code || c.sectorCode, sectorName: c.sectorName,
        price: qt.price, change: qt.change, changePct: qt.changePct, volume: qt.volume, volUnit: qt.volUnit,
        jhnShortN: bestN, maVal: Number(maVal.toFixed(2)), distPct: Number(distPct.toFixed(2)),
        volRatio: Number(volRatio.toFixed(2)),
        buyTriggerLow: Number((maVal * 1.01).toFixed(2)), buyTriggerHigh: Number((maVal * 1.015).toFixed(2)),
        statusTag: distPct >= 0 ? '剛站上均線 (待+1%確認)' : '由下往上蓄勢突破',
        score: Number(fitScore.toFixed(2)),
      };
    } catch { return null; }
  }));

  const picks = chartResults.filter(Boolean).sort((a, b) => b.score - a.score).slice(0, 10);

  // 讀取與結算每日 10 檔勝率紀錄
  const twNow = tw.hhmm;
  const todayStr = tw.dateStr;
  let tradeDate = todayStr;
  if (tw.dow === 6 || tw.dow === 0) {
    const d = new Date(Date.now() + 8 * 3600 * 1000);
    d.setUTCDate(d.getUTCDate() - (tw.dow === 6 ? 1 : 2));
    tradeDate = d.toISOString().slice(0, 10);
  }

  const unsettled = histList.filter(r => r && !r.settled && r.date < tradeDate);
  if (unsettled.length > 0) {
    const settleSyms = [...new Set(unsettled.flatMap(r => (r.picks || []).map(p => p.symbol)))];
    const symBars = new Map();
    await Promise.all(settleSyms.map(async sym => {
      try {
        const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=1mo`, {}, 5000);
        const r0 = j.chart.result[0];
        const ts0 = r0.timestamp || [], cl0 = r0.indicators?.quote?.[0]?.close || [];
        const bars = [];
        for (let k = 0; k < ts0.length; k++) {
          if (cl0[k] == null) continue;
          bars.push({ date: formatUnixToTw(ts0[k]).slice(0, 10), close: Number(cl0[k]) });
        }
        symBars.set(sym, bars);
      } catch {}
    }));

    for (const rec of unsettled) {
      let wins = 0, settledCount = 0;
      for (const pk of rec.picks || []) {
        const bars = symBars.get(pk.symbol);
        if (!bars) continue;
        const nextBar = bars.find(b => b.date > rec.date);
        if (nextBar) {
          if (nextBar.date === todayStr && !isAfterClose) continue;
          const nc = Number(nextBar.close.toFixed(2));
          const pp = Number(pk.pickPrice);
          const isWin = nc > pp;
          pk.nextDate = nextBar.date;
          pk.nextClose = nc;
          pk.nextPct = pp > 0 ? Number((((nc - pp) / pp) * 100).toFixed(2)) : 0;
          pk.win = isWin;
          settledCount++;
          if (isWin) wins++;
        }
      }
      if (settledCount > 0) {
        rec.settled = true;
        rec.wins = wins;
        rec.total = settledCount;
        rec.winRate = Number(((wins / settledCount) * 100).toFixed(1));
      }
    }
  }

  const hasToday = histList.some(r => r && r.date === tradeDate);
  if (isAfterClose && !hasToday && picks.length > 0) {
    histList.unshift({
      date: tradeDate,
      settled: false,
      wins: 0,
      total: picks.length,
      winRate: null,
      picks: picks.map(p => ({
        symbol: p.symbol, name: p.name, sectorName: p.sectorName,
        pickPrice: p.price, jhnShortN: p.jhnShortN, maVal: p.maVal,
        nextDate: null, nextClose: null, nextPct: null, win: null,
      })),
    });
  }

  const sortedHist = histList.slice().sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 30);
  saveJsonSafe(BREAKOUT_HISTORY_FILE, sortedHist);

  const settledDays = sortedHist.filter(r => r.settled);
  const totWins = settledDays.reduce((s, r) => s + Number(r.wins || 0), 0);
  const totPicks = settledDays.reduce((s, r) => s + Number(r.total || 0), 0);
  const overallWinRate = totPicks > 0 ? Number(((totWins / totPicks) * 100).toFixed(1)) : null;

  breakoutCache = {
    ok: true,
    updatedAt: tw.fullStr,
    topSectors: topSectors.map(s => ({ code: s.code, name: s.name, changePct: s.changePct })),
    picks,
    stats: { totalDays: sortedHist.length, settledDays: settledDays.length, totalPicks: totPicks, totalWins: totWins, overallWinRate },
    history: sortedHist.slice(0, 15),
  };
  breakoutCacheTime = Date.now();
  return breakoutCache;
}

function parseNumSafe(s) {
  if (s == null) return 0;
  const n = Number(String(s).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
}

function parseTaifexThreeInst(html, targetName) {
  const res = {};
  if (!html) return res;
  const dm = html.match(/(\d{4}\/\d{2}\/\d{2})/);
  if (dm) res.date = dm[1];
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(m => m[1]);
  const startIdx = rows.findIndex(r => r.includes(targetName));
  if (startIdx < 0) return res;
  for (let j = startIdx; j < Math.min(rows.length, startIdx + 3); j++) {
    const cells = [...rows[j].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
      .map(m => m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').replace(/\s+/g, ' ').trim());
    if (cells.length < 13) continue;
    const who = cells.length >= 15 ? cells[2] : cells[0];
    const key = who.includes('外資') ? 'foreign' : (who.includes('投信') ? 'trust' : (who.includes('自營') ? 'dealer' : ''));
    if (key) {
      const n = cells.length;
      res[key] = {
        dayNet: Math.round(parseNumSafe(cells[n - 8])),
        oiLong: Math.round(parseNumSafe(cells[n - 6])),
        oiShort: Math.round(parseNumSafe(cells[n - 4])),
        oiNet: Math.round(parseNumSafe(cells[n - 2])),
        oiNetAmt: parseNumSafe(cells[n - 1]),
      };
    }
  }
  return res;
}

let instCache = loadJsonSafe(INST_CACHE_FILE);
let instCacheTime = 0;

async function fetchTextRetry(url, headers = {}, timeoutMs = 12000) {
  try { return await fetchText(url, headers, timeoutMs); }
  catch { return await fetchText(url, headers, timeoutMs).catch(() => ''); }
}

async function fetchJsonRetry(url, headers = {}, timeoutMs = 12000) {
  try { return await fetchJson(url, headers, timeoutMs); }
  catch { return await fetchJson(url, headers, timeoutMs).catch(() => null); }
}

async function getInstitutionalData(force = false) {
  if (!force && instCache && Date.now() - instCacheTime < 10 * 60 * 1000) return instCache;

  const taifexHdr = { Referer: 'https://www.taifex.com.tw/cht/3/futContractsDate' };
  const [twse3Res, twseMRes, tpex3Res, tpexMRes, futHtml, optHtml, mtxOiHtml, pcHtml] = await Promise.all([
    fetchJsonRetry('https://www.twse.com.tw/rwd/zh/fund/BFI82U?response=json', {}, 12000),
    fetchJsonRetry('https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?selectType=MS&response=json', {}, 12000),
    fetchJsonRetry('https://www.tpex.org.tw/www/zh-tw/insti/summary?type=Daily&response=json', {}, 12000),
    fetchJsonRetry('https://www.tpex.org.tw/www/zh-tw/margin/balance?response=json', {}, 15000),
    fetchTextRetry('https://www.taifex.com.tw/cht/3/futContractsDate', taifexHdr, 15000),
    fetchTextRetry('https://www.taifex.com.tw/cht/3/optContractsDate', taifexHdr, 15000),
    fetchTextRetry('https://www.taifex.com.tw/cht/3/futDailyMarketReport?commodity_id=MTX', taifexHdr, 15000),
    fetchTextRetry('https://www.taifex.com.tw/cht/3/pcRatio', taifexHdr, 12000),
  ]);

  let twse3 = { ok: false };
  if (twse3Res?.stat === 'OK' && Array.isArray(twse3Res.data)) {
    let f = 0, it = 0, d = 0, tot = 0;
    for (const row of twse3Res.data) {
      const nm = String(row[0] || ''), diff = parseNumSafe(row[3]) / 1e8;
      if (nm.includes('外資')) f += diff;
      else if (nm.includes('投信')) it += diff;
      else if (nm.includes('自營商')) d += diff;
      else if (nm.includes('合計')) tot = diff;
    }
    twse3 = { ok: true, date: twse3Res.date, foreign: Number(f.toFixed(2)), trust: Number(it.toFixed(2)), dealer: Number(d.toFixed(2)), total: Number(tot.toFixed(2)) };
  }

  let tpex3 = { ok: false };
  if (Array.isArray(tpex3Res?.tables?.[0]?.data)) {
    let f = 0, it = 0, d = 0, tot = 0;
    for (const row of tpex3Res.tables[0].data) {
      const nm = String(row[0] || '').trim(), diff = parseNumSafe(row[3]) / 1e8;
      if (nm.startsWith('外資及陸資合計')) f = diff;
      else if (nm.startsWith('投信')) it = diff;
      else if (nm.startsWith('自營商合計')) d = diff;
      else if (nm.startsWith('三大法人合計')) tot = diff;
    }
    tpex3 = { ok: true, date: tpex3Res.date, foreign: Number(f.toFixed(2)), trust: Number(it.toFixed(2)), dealer: Number(d.toFixed(2)), total: Number(tot.toFixed(2)) };
  }

  let twseMargin = { ok: false };
  if (Array.isArray(twseMRes?.tables?.[0]?.data)) {
    let mBal = 0, mChg = 0, sBal = 0, sChg = 0;
    for (const row of twseMRes.tables[0].data) {
      const nm = String(row[0] || '');
      if (nm.includes('融資金額')) {
        const prev = parseNumSafe(row[4]), cur = parseNumSafe(row[5]);
        mBal = Number((cur / 1e5).toFixed(2));
        mChg = Number(((cur - prev) / 1e5).toFixed(2));
      } else if (nm.includes('融券')) {
        const prevS = Math.round(parseNumSafe(row[4])), curS = Math.round(parseNumSafe(row[5]));
        sBal = curS; sChg = curS - prevS;
      }
    }
    twseMargin = { ok: true, date: twseMRes.date, marginBal: mBal, marginChg: mChg, shortBal: sBal, shortChg: sChg };
  }

  let tpexMargin = { ok: false };
  if (Array.isArray(tpexMRes?.tables?.[0]?.summary)) {
    let mBal = 0, mChg = 0, sBal = 0, sChg = 0;
    for (const row of tpexMRes.tables[0].summary) {
      const nm = String(row[1] || '');
      if (nm.includes('融資金')) {
        const prev = parseNumSafe(row[2]), cur = parseNumSafe(row[6]);
        mBal = Number((cur / 1e5).toFixed(2));
        mChg = Number(((cur - prev) / 1e5).toFixed(2));
      } else if (nm.includes('合計')) {
        const prevS = Math.round(parseNumSafe(row[10])), curS = Math.round(parseNumSafe(row[14]));
        sBal = curS; sChg = curS - prevS;
      }
    }
    tpexMargin = { ok: true, date: tpexMRes.date, marginBal: mBal, marginChg: mChg, shortBal: sBal, shortChg: sChg };
  }

  const txfInst = parseTaifexThreeInst(futHtml, '臺股期貨');
  const mtxInst = parseTaifexThreeInst(futHtml, '小型臺指期貨');
  let mtxTotalOi = 0;
  if (mtxOiHtml) {
    const rowsM = [...mtxOiHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(m => m[1]);
    const sub = rowsM.find(r => r.includes('小計'));
    if (sub) {
      const cells = [...sub.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
        .map(m => m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').replace(/\s+/g, ' ').trim());
      if (cells.length >= 13) mtxTotalOi = Math.round(parseNumSafe(cells[12]));
    }
  }
  const mtxInstNet = (mtxInst.foreign?.oiNet || 0) + (mtxInst.trust?.oiNet || 0) + (mtxInst.dealer?.oiNet || 0);
  const retailMtxNet = -1 * mtxInstNet;
  const retailMtxRatio = mtxTotalOi > 0 ? Number(((retailMtxNet / mtxTotalOi) * 100).toFixed(2)) : null;

  const txoInst = parseTaifexThreeInst(optHtml, '臺指選擇權');
  let pcRatio = { ok: false };
  if (pcHtml) {
    const rowsP = [...pcHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(m => m[1]);
    if (rowsP.length >= 2) {
      const cellsP = [...rowsP[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
        .map(m => m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').replace(/\s+/g, ' ').trim());
      if (cellsP.length >= 7) {
        pcRatio = {
          ok: true,
          date: cellsP[0],
          putOi: Math.round(parseNumSafe(cellsP[4])),
          callOi: Math.round(parseNumSafe(cellsP[5])),
          oiRatio: parseNumSafe(cellsP[6]),
          volRatio: parseNumSafe(cellsP[3]),
        };
      }
    }
  }

  const prev = instCache || {};
  const finalTxf = Object.keys(txfInst).length > 0 ? txfInst : (prev.txfInst || {});
  const finalTxo = Object.keys(txoInst).length > 0 ? txoInst : (prev.txoInst || {});
  const finalRetail = mtxTotalOi > 0
    ? { instNet: mtxInstNet, retailNet: retailMtxNet, totalOi: mtxTotalOi, ratioPct: retailMtxRatio }
    : (prev.retailMtx || { instNet: mtxInstNet, retailNet: retailMtxNet, totalOi: mtxTotalOi, ratioPct: retailMtxRatio });

  instCache = {
    ok: true,
    updatedAt: getTwDateParts().fullStr,
    twse3: twse3.ok ? twse3 : (prev.twse3 || twse3),
    tpex3: tpex3.ok ? tpex3 : (prev.tpex3 || tpex3),
    twseMargin: twseMargin.ok ? twseMargin : (prev.twseMargin || twseMargin),
    tpexMargin: tpexMargin.ok ? tpexMargin : (prev.tpexMargin || tpexMargin),
    txfInst: finalTxf,
    retailMtx: finalRetail,
    txoInst: finalTxo,
    pcRatio: pcRatio.ok ? pcRatio : (prev.pcRatio || pcRatio),
  };
  instCacheTime = Date.now();
  saveJsonSafe(INST_CACHE_FILE, instCache);
  return instCache;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = urlObj.pathname;

  try {
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(path.join(DIR, 'index.html')));
    } else if (pathname === '/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
      res.end(fs.readFileSync(path.join(DIR, 'manifest.json')));
    } else if (pathname === '/icon.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(fs.readFileSync(path.join(DIR, 'icon.svg')));
    } else if (pathname === '/api/market') {
      const syms = [...new Set((urlObj.searchParams.get('symbols') || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean))];
      sendJson(res, 200, await getMarketParallel(syms));
    } else if (pathname === '/api/quotes') {
      const syms = [...new Set((urlObj.searchParams.get('symbols') || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean))];
      sendJson(res, 200, { updatedAt: getTwDateParts().fullStr, stocks: await getWatchlistOnly(syms) });
    } else if (pathname === '/api/quote') {
      const sym = (urlObj.searchParams.get('symbol') || '').trim().toUpperCase();
      if (!sym) return sendJson(res, 400, { ok: false, error: 'Missing symbol' });
      sendJson(res, 200, await fetchSingleQuote(sym));
    } else if (pathname === '/api/search') {
      const q = (urlObj.searchParams.get('q') || '').trim();
      sendJson(res, 200, await searchSymbols(q));
    } else if (pathname === '/api/institutional') {
      const force = urlObj.searchParams.get('force') === '1';
      sendJson(res, 200, await getInstitutionalData(force));
    } else if (pathname === '/api/breakout-scan') {
      sendJson(res, 200, await getBreakoutScan());
    } else if (pathname === '/api/sector') {
      const code = (urlObj.searchParams.get('code') || '').trim().toUpperCase();
      const sname = urlObj.searchParams.get('name') || '';
      if (!code) return sendJson(res, 400, { ok: false, error: 'Missing code' });
      sendJson(res, 200, await getSectorStocks(code, sname));
    } else if (pathname === '/api/chart') {
      const sym = (urlObj.searchParams.get('symbol') || '').trim().toUpperCase();
      const range = urlObj.searchParams.get('range') || '1d';
      const tf = urlObj.searchParams.get('tf') || '';
      if (!sym) return sendJson(res, 400, { ok: false, error: 'Missing symbol' });
      sendJson(res, 200, await fetchChartHistory(sym, range, tf));
    } else if (pathname === '/api/briefing') {
      sendJson(res, 200, await getMarketBriefing());
    } else if (pathname === '/api/constituents') {
      const code = (urlObj.searchParams.get('code') || '00406A').trim().toUpperCase();
      sendJson(res, 200, await getDailyConstituents(code));
    } else if (pathname === '/api/etf00406a' || pathname === '/api/etf-nav') {
      const code = (urlObj.searchParams.get('code') || '00406A').trim().toUpperCase();
      sendJson(res, 200, await getEtf00406aNav(code));
    } else {
      res.writeHead(404);
      res.end('Not Found');
    }
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`PRO MARKET TERMINAL Cloud Server running on port ${PORT}`);
});
