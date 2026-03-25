'use strict';
require('dotenv').config();
const express   = require('express');
const path      = require('path');
const http      = require('http');
const WebSocket = require('ws');
const Backtester  = require('./backtester');
const PaperTrader = require('./paper-trader');
const { DEFAULT_FUTURES } = require('./market-config');

const app    = express();
const server = http.createServer(app);
const wss    = new WebSocket.Server({ server });
const PORT   = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(__dirname));

// ─── Global state ──────────────────────────────────────────────────────────

let trader    = null;
let lastBacktest = null;

// ─── WebSocket broadcast ───────────────────────────────────────────────────

function broadcast(type, data) {
  const msg = JSON.stringify({ type, data, ts: Date.now() });
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) client.send(msg);
  });
}

function broadcastTraderSnapshot() {
  if (!trader) return;
  broadcast('snapshot', trader.getSnapshot());
}

function attachTraderEvents(instance) {
  instance.on('log', d => broadcast('log', d));
  instance.on('signal', d => broadcast('signal', d));
  instance.on('price', d => broadcast('price', d));
  instance.on('tick', d => {
    broadcast('tick', d);
    broadcastTraderSnapshot();
  });
  instance.on('trade_opened', d => {
    broadcast('trade_opened', d);
    broadcastTraderSnapshot();
  });
  instance.on('trade_closed', d => {
    broadcast('trade_closed', d);
    broadcastTraderSnapshot();
  });
  instance.on('started', () => broadcastTraderSnapshot());
  instance.on('stopped', () => broadcastTraderSnapshot());
}

wss.on('connection', ws => {
  // Send current state on connect
  ws.send(JSON.stringify({ type: 'connected', data: { version: '1.0.0' } }));
  if (trader) ws.send(JSON.stringify({ type: 'snapshot', data: trader.getSnapshot() }));
  if (lastBacktest) ws.send(JSON.stringify({ type: 'backtest_result', data: lastBacktest }));
});

// ─── REST API ───────────────────────────────────────────────────────────────

// Health check
app.get('/api/health', (_, res) => res.json({ ok: true, time: new Date().toISOString() }));

// Run backtest
app.post('/api/backtest', async (req, res) => {
  const cfg = req.body || {};
  broadcast('backtest_started', { symbols: cfg.symbols });

  try {
    const bt = new Backtester({
      ...cfg,
      onProgress: (progress) => broadcast('backtest_progress', progress)
    });
    const result = await bt.run();
    lastBacktest  = result;
    broadcast('backtest_result', result);
    res.json({ ok: true, result });
  } catch (err) {
    console.error('[Backtest] error:', err);
    broadcast('backtest_error', { message: err.message });
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Paper trader control
app.post('/api/trader/start', async (req, res) => {
  if (trader && trader.running) return res.json({ ok: false, error: 'Already running' });

  trader = new PaperTrader(req.body || {});
  attachTraderEvents(trader);

  await trader.start();
  res.json({ ok: true, snapshot: trader.getSnapshot() });
});

app.post('/api/trader/stop', (_, res) => {
  if (!trader) return res.json({ ok: false, error: 'Not running' });
  trader.stop();
  res.json({ ok: true });
});

app.get('/api/trader/snapshot', (_, res) => {
  if (!trader) return res.json({ ok: false, error: 'Trader not initialized' });
  res.json({ ok: true, data: trader.getSnapshot() });
});

app.get('/api/markets', (_, res) => {
  res.json({ ok: true, data: { symbols: DEFAULT_FUTURES } });
});

// Live klines for charts
app.get('/api/klines', async (req, res) => {
  const { symbol = 'BTCUSDT', interval = '15', limit = 200 } = req.query;
  try {
    const bybit = require('./bybit-client');
    const candles = await bybit.getKlines(symbol, interval, parseInt(limit));
    res.json({ ok: true, candles });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Live ticker
app.get('/api/ticker/:symbol', async (req, res) => {
  try {
    const bybit = require('./bybit-client');
    const ticker = await bybit.getTicker(req.params.symbol);
    res.json({ ok: true, ticker });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Serve dashboard for all non-API routes
app.get('*', (_, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ─── Start server ───────────────────────────────────────────────────────────

server.listen(PORT, () => {
  console.log(`
╔════════════════════════════════════════════╗
║   ByBit Futures AI Trading Bot — v1.0     ║
║   Dashboard: http://localhost:${PORT}         ║
║   Mode: ${(process.env.TRADING_MODE || 'paper').toUpperCase().padEnd(34)}║
║   Env:  ${(process.env.BYBIT_ENV || 'testnet').padEnd(35)}║
╚════════════════════════════════════════════╝
  `);
});

module.exports = { app, server };
