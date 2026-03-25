'use strict';
require('dotenv').config();
const axios = require('axios');
const crypto = require('crypto');
const WebSocket = require('ws');

const ENDPOINTS = {
  mainnet: { rest: 'https://api.bybit.com', ws: 'wss://stream.bybit.com/v5/public/linear' },
  testnet: { rest: 'https://api-testnet.bybit.com', ws: 'wss://stream-testnet.bybit.com/v5/public/linear' }
};

const ENV = process.env.BYBIT_ENV || 'testnet';
const BASE_URL = ENDPOINTS[ENV].rest;
const WS_URL   = ENDPOINTS[ENV].ws;
const API_KEY    = process.env.BYBIT_API_KEY || '';
const API_SECRET = process.env.BYBIT_API_SECRET || '';
const HAS_CREDENTIALS = Boolean(API_KEY && API_SECRET);

// ─── Signature ────────────────────────────────────────────────────────────────
function sign(params, timestamp, recvWindow = 5000) {
  const payload = timestamp + API_KEY + recvWindow + params;
  return crypto.createHmac('sha256', API_SECRET).update(payload).digest('hex');
}

function buildHeaders(queryString) {
  const ts = Date.now().toString();
  return {
    'X-BAPI-API-KEY':     API_KEY,
    'X-BAPI-TIMESTAMP':   ts,
    'X-BAPI-RECV-WINDOW': '5000',
    'X-BAPI-SIGN':        sign(queryString, ts),
    'Content-Type':       'application/json'
  };
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────
async function get(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const url = `${BASE_URL}${path}?${qs}`;
  const headers = API_KEY ? buildHeaders(qs) : {};
  const res = await axios.get(url, { headers, timeout: 10000 });
  if (res.data.retCode !== 0) throw new Error(`ByBit API error ${res.data.retCode}: ${res.data.retMsg}`);
  return res.data.result;
}

async function post(path, body = {}) {
  const bodyStr = JSON.stringify(body);
  const url = `${BASE_URL}${path}`;
  const ts = Date.now().toString();
  const sig = sign(bodyStr, ts);
  const headers = {
    'X-BAPI-API-KEY':     API_KEY,
    'X-BAPI-TIMESTAMP':   ts,
    'X-BAPI-RECV-WINDOW': '5000',
    'X-BAPI-SIGN':        sig,
    'Content-Type':       'application/json'
  };
  const res = await axios.post(url, body, { headers, timeout: 10000 });
  if (res.data.retCode !== 0) throw new Error(`ByBit API error ${res.data.retCode}: ${res.data.retMsg}`);
  return res.data.result;
}

// ─── Market Data ──────────────────────────────────────────────────────────────

/**
 * Fetch OHLCV klines from ByBit
 * @param {string} symbol  e.g. "BTCUSDT"
 * @param {string} interval  "15" | "60" | "240" | "D"
 * @param {number} limit  max 1000 per request
 * @param {number} [end]  end timestamp ms (optional, for pagination)
 * @returns {Array<{time,open,high,low,close,volume}>}
 */
async function getKlines(symbol, interval, limit = 200, end = null) {
  const params = { category: 'linear', symbol, interval, limit };
  if (end) params.end = end;
  const result = await get('/v5/market/kline', params);
  // ByBit returns newest first — reverse so oldest is index 0
  return result.list.reverse().map(c => ({
    time:   parseInt(c[0]),
    open:   parseFloat(c[1]),
    high:   parseFloat(c[2]),
    low:    parseFloat(c[3]),
    close:  parseFloat(c[4]),
    volume: parseFloat(c[5])
  }));
}

/**
 * Fetch 1 year of klines by paginating (ByBit max 1000 candles per call)
 */
async function getKlinesYear(symbol, interval) {
  const msPerCandle = intervalToMs(interval);
  const totalCandles = Math.ceil((365 * 24 * 60 * 60 * 1000) / msPerCandle);
  const pages = Math.ceil(totalCandles / 1000);
  let allCandles = [];
  let end = null;
  for (let i = 0; i < pages; i++) {
    const batch = await getKlines(symbol, interval, 1000, end);
    if (!batch.length) break;
    allCandles = [...batch, ...allCandles];
    end = batch[0].time - 1;
    await sleep(200); // rate limit respect
  }
  // Deduplicate and sort
  const seen = new Set();
  return allCandles.filter(c => {
    if (seen.has(c.time)) return false;
    seen.add(c.time);
    return true;
  }).sort((a, b) => a.time - b.time);
}

function intervalToMs(interval) {
  const map = { '1':60000,'3':180000,'5':300000,'15':900000,'30':1800000,
                '60':3600000,'120':7200000,'240':14400000,'D':86400000 };
  return map[interval] || 900000;
}

async function getTicker(symbol) {
  const result = await get('/v5/market/tickers', { category: 'linear', symbol });
  const t = result.list[0];
  return {
    symbol:        t.symbol,
    lastPrice:     parseFloat(t.lastPrice),
    bid1Price:     parseFloat(t.bid1Price),
    ask1Price:     parseFloat(t.ask1Price),
    volume24h:     parseFloat(t.volume24h),
    price24hPcnt:  parseFloat(t.price24hPcnt),
    openInterest:  parseFloat(t.openInterest || 0)
  };
}

async function getOrderbook(symbol, limit = 25) {
  return get('/v5/market/orderbook', { category: 'linear', symbol, limit });
}

async function getInstrumentInfo(symbol) {
  const result = await get('/v5/market/instruments-info', { category: 'linear', symbol });
  const info = result.list[0];
  return {
    symbol,
    tickSize:  parseFloat(info.priceFilter.tickSize),
    lotSize:   parseFloat(info.lotSizeFilter.qtyStep),
    minQty:    parseFloat(info.lotSizeFilter.minOrderQty),
    maxLeverage: parseFloat(info.leverageFilter.maxLeverage)
  };
}

// ─── Account / Orders (requires API key) ──────────────────────────────────────

async function getWalletBalance() {
  const result = await get('/v5/account/wallet-balance', { accountType: 'UNIFIED' });
  const acct = result.list[0];
  return {
    totalEquity:        parseFloat(acct.totalEquity),
    totalWalletBalance: parseFloat(acct.totalWalletBalance),
    totalUnrealisedPnl: parseFloat(acct.totalUnrealisedPnl),
    totalAvailableBalance: parseFloat(acct.totalAvailableBalance)
  };
}

async function getPositions(symbol = '') {
  const params = { category: 'linear', settleCoin: 'USDT' };
  if (symbol) params.symbol = symbol;
  const result = await get('/v5/position/list', params);
  return result.list.map(p => ({
    symbol:       p.symbol,
    side:         p.side,
    size:         parseFloat(p.size),
    entryPrice:   parseFloat(p.avgPrice),
    unrealisedPnl: parseFloat(p.unrealisedPnl),
    leverage:     parseFloat(p.leverage),
    liqPrice:     parseFloat(p.liqPrice || 0)
  })).filter(p => p.size > 0);
}

async function placeOrder({ symbol, side, qty, price = null, orderType = 'Market',
                             stopLoss = null, takeProfit = null, reduceOnly = false }) {
  const body = {
    category:    'linear',
    symbol,
    side,         // 'Buy' | 'Sell'
    orderType,    // 'Market' | 'Limit'
    qty:          qty.toString(),
    timeInForce:  orderType === 'Limit' ? 'GTC' : 'IOC',
    reduceOnly,
    positionIdx:  0  // one-way mode
  };
  if (price)      body.price      = price.toString();
  if (stopLoss)   body.stopLoss   = stopLoss.toString();
  if (takeProfit) body.takeProfit = takeProfit.toString();
  return post('/v5/order/create', body);
}

async function cancelOrder(symbol, orderId) {
  return post('/v5/order/cancel', { category: 'linear', symbol, orderId });
}

async function setLeverage(symbol, leverage) {
  return post('/v5/position/set-leverage', {
    category: 'linear', symbol,
    buyLeverage:  leverage.toString(),
    sellLeverage: leverage.toString()
  });
}

// ─── WebSocket ────────────────────────────────────────────────────────────────

function createTickerStream(symbols, onTick) {
  const ws = new WebSocket(WS_URL);
  const topics = symbols.map(s => `tickers.${s}`);
  ws.on('open', () => {
    ws.send(JSON.stringify({ op: 'subscribe', args: topics }));
  });
  ws.on('message', raw => {
    try {
      const msg = JSON.parse(raw);
      if (!msg.topic || !msg.data) return;
      const symbol = msg.topic.replace('tickers.', '');
      const data = Array.isArray(msg.data) ? msg.data[0] : msg.data;
      if (data && data.lastPrice != null) onTick(symbol, data);
    } catch (_) {}
  });
  ws.on('error', err => console.error('[WS] error', err.message));
  ws.on('close', () => {
    console.warn('[WS] disconnected, reconnecting in 3s...');
    setTimeout(() => createTickerStream(symbols, onTick), 3000);
  });
  // Heartbeat
  const hb = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('{"op":"ping"}'); }, 20000);
  ws.on('close', () => clearInterval(hb));
  return ws;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

module.exports = {
  getKlines, getKlinesYear, getTicker, getOrderbook,
  getInstrumentInfo, getWalletBalance, getPositions,
  placeOrder, cancelOrder, setLeverage, createTickerStream,
  intervalToMs, sleep, ENV, HAS_CREDENTIALS
};
