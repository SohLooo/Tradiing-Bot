'use strict';
require('dotenv').config();
const bybit = require('./bybit-client');
const trend = require('./trend');
const scalp = require('./scalp');
const aiPat = require('./ai-pattern');
const RiskManager = require('./risk-manager');
const { DEFAULT_FUTURES, LOT_SIZES, parseSymbols } = require('./market-config');

/**
 * Paper Trading Engine
 *
 * Uses REAL ByBit market prices via REST polling + WebSocket tickers
 * but NEVER sends actual orders. Simulates fills at market price.
 *
 * Architecture:
 *  - Every N minutes: fetch latest candles per symbol, run strategies
 *  - On signal: simulate order fill at current price
 *  - Track positions, PnL, drawdown in memory
 *  - Emit events for real-time dashboard updates
 */

const EventEmitter = require('events');

function parseProfitLockLevels(raw) {
  if (Array.isArray(raw)) {
    return raw.map(Number).filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  }

  return String(raw || '10,20,60,100')
    .split(',')
    .map(v => Number(v.trim()))
    .filter(v => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
}

class PaperTrader extends EventEmitter {
  constructor(config = {}) {
    super();
    const symbols = parseSymbols(config.symbols || process.env.SYMBOLS);
    const timeframes = Array.isArray(config.timeframes)
      ? config.timeframes.map(String)
      : String(config.timeframes || process.env.TIMEFRAMES || '15,60')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
    const strategies = Array.isArray(config.strategies)
      ? config.strategies.map(String)
      : String(config.strategies || process.env.STRATEGIES || 'trend,scalp,ai')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);

    this.config = {
      symbols,
      defaultSymbols: [...DEFAULT_FUTURES],
      timeframes,
      capital:      parseFloat(process.env.INITIAL_CAPITAL) || 200,
      riskPerTrade: parseFloat(process.env.RISK_PER_TRADE)  || 1.0,
      maxLeverage:  parseFloat(process.env.MAX_LEVERAGE)    || 2,
      maxDrawdown:  parseFloat(process.env.MAX_DRAWDOWN)    || 10,
      maxPositions: parseInt(process.env.MAX_POSITIONS, 10) || 1,
      minConfidence: parseFloat(process.env.MIN_CONFIDENCE) || 72,
      mode: String(process.env.TRADING_MODE || 'paper').toLowerCase(),
      profitLockLevelsUsd: parseProfitLockLevels(process.env.PROFIT_LOCK_LEVELS_USD || '2,5,10,15'),
      trailingStopPct: parseFloat(process.env.TRAILING_STOP_PCT) || 0.15,
      strategies,
      pollInterval: 60000, // 1 minute
      ...config
    };

    this.config.symbols = parseSymbols(this.config.symbols);
    this.config.timeframes = this.config.timeframes.map(String);
    this.config.strategies = this.config.strategies.map(String);
    this.config.mode = String(this.config.mode || 'paper').toLowerCase();
    this.config.profitLockLevelsUsd = parseProfitLockLevels(this.config.profitLockLevelsUsd);
    if (this.config.capital <= 100) {
      this.config.maxLeverage = Math.min(this.config.maxLeverage, 2);
      this.config.maxPositions = Math.min(this.config.maxPositions, 1);
      this.config.riskPerTrade = Math.min(this.config.riskPerTrade, 1.0);
      this.config.minConfidence = Math.max(this.config.minConfidence, 72);
    }

    this.rm = new RiskManager({
      capital:      this.config.capital,
      riskPerTrade: this.config.riskPerTrade,
      maxLeverage:  this.config.maxLeverage,
      maxDrawdown:  this.config.maxDrawdown,
      maxPositions: this.config.maxPositions,
      minConfidence: this.config.minConfidence
    });

    this.candles       = {};  // symbol:tf -> candle array
    this.positions     = {};  // symbol -> paper position
    this.trades        = [];
    this.signals       = [];  // recent signals log
    this.livePrices    = {};  // symbol -> last price
    this.lastPriceAt   = {};  // symbol -> last update timestamp
    this.running       = false;
    this.intervals     = [];
    this.tickerStream  = null;
    this.log           = [];
  }

  addLog(level, msg) {
    const entry = { time: Date.now(), level, msg };
    this.log.unshift(entry);
    if (this.log.length > 500) this.log.pop();
    this.emit('log', entry);
    console[level === 'error' ? 'error' : 'log'](`[PaperTrader][${level.toUpperCase()}] ${msg}`);
  }

  // ─── Start / Stop ──────────────────────────────────────────────────────────

  async start() {
    if (this.running) return;
    if (this.config.mode === 'live' && bybit.ENV !== 'testnet') {
      throw new Error('Live execution is restricted to Bybit testnet in this build.');
    }
    if (this.config.mode === 'live' && !bybit.HAS_CREDENTIALS) {
      throw new Error('Missing Bybit testnet API credentials in .env');
    }
    this.running = true;
    if (this.config.mode === 'live') {
      const wallet = await bybit.getWalletBalance();
      const liveCapital = wallet.totalWalletBalance || wallet.totalEquity || this.config.capital;
      this.config.capital = liveCapital;
      this.rm.capital = liveCapital;
      this.rm.currentCapital = liveCapital;
      this.rm.peakCapital = liveCapital;
      this.addLog('info', `Live execution enabled on Bybit ${bybit.ENV} with ${liveCapital.toFixed(2)} USDT`);
    }
    await this._seedLivePrices();
    this.addLog('info', `Paper trader starting — ${this.config.symbols.join(', ')}`);

    // Initial candle load
    for (const sym of this.config.symbols) {
      for (const tf of this.config.timeframes) {
        await this._loadCandles(sym, tf);
        await bybit.sleep(200);
      }
    }

    // Start WebSocket ticker stream for live prices
    this._startTickerStream();
    const priceIv = setInterval(() => this._refreshStalePrices(), 15000);
    this.intervals.push(priceIv);

    // Polling loop — refresh candles and check signals
    const iv = setInterval(() => this._tick(), this.config.pollInterval);
    this.intervals.push(iv);

    this.addLog('info', 'Paper trader started. Monitoring signals...');
    this.emit('started');
  }

  stop() {
    this.running = false;
    this.intervals.forEach(iv => clearInterval(iv));
    this.intervals = [];
    if (this.tickerStream) {
      try { this.tickerStream.close(); } catch (_) {}
      this.tickerStream = null;
    }
    this.addLog('info', `${this.config.mode === 'live' ? 'Live' : 'Paper'} trader stopped.`);
    this.emit('stopped');
  }

  // ─── Candle management ─────────────────────────────────────────────────────

  async _loadCandles(symbol, tf) {
    try {
      const candles = await bybit.getKlines(symbol, tf, 300);
      this.candles[`${symbol}:${tf}`] = candles;
      this.addLog('info', `Loaded ${candles.length} ${tf}m candles for ${symbol}`);
    } catch (err) {
      this.addLog('warn', `Failed to load ${symbol} ${tf}m: ${err.message}`);
    }
  }

  // ─── Ticker stream ─────────────────────────────────────────────────────────

  async _seedLivePrices() {
    for (const symbol of this.config.symbols) {
      try {
        const ticker = await bybit.getTicker(symbol);
        this._setLivePrice(symbol, ticker.lastPrice, 'rest');
        await bybit.sleep(100);
      } catch (err) {
        this.addLog('warn', `Initial ticker load failed for ${symbol}: ${err.message}`);
      }
    }
  }

  async _refreshStalePrices() {
    if (!this.running) return;

    const staleBefore = Date.now() - 30000;
    for (const symbol of this.config.symbols) {
      if ((this.lastPriceAt[symbol] || 0) > staleBefore) continue;

      try {
        const ticker = await bybit.getTicker(symbol);
        this._setLivePrice(symbol, ticker.lastPrice, 'rest');
        await bybit.sleep(75);
      } catch (_) {}
    }
  }

  _setLivePrice(symbol, price, source = 'ws') {
    const parsed = parseFloat(price);
    if (!Number.isFinite(parsed) || parsed <= 0) return;

    this.livePrices[symbol] = parsed;
    this.lastPriceAt[symbol] = Date.now();
    this._manageOpenPosition(symbol, parsed);
    this.emit('price', { symbol, price: parsed, source, updatedAt: this.lastPriceAt[symbol] });
    void this._checkPositionExits(symbol, parsed);
  }

  async _placeLiveEntry(position, sizing) {
    const side = position.side === 'LONG' ? 'Buy' : 'Sell';
    const leverage = Math.max(1, Math.min(this.config.maxLeverage, sizing.leverage || 1));
    await bybit.setLeverage(position.symbol, leverage).catch(() => null);

    const order = await bybit.placeOrder({
      symbol: position.symbol,
      side,
      qty: position.qty,
      orderType: 'Market'
    });

    await bybit.sleep(500);
    const exchangePositions = await bybit.getPositions(position.symbol).catch(() => []);
    const exchangePos = exchangePositions.find(p => p.symbol === position.symbol);

    return {
      orderId: order.orderId || order.orderLinkId || null,
      entryPrice: exchangePos?.entryPrice || position.entryPrice,
      qty: exchangePos?.size || position.qty
    };
  }

  async _placeLiveExit(position) {
    const side = position.side === 'LONG' ? 'Sell' : 'Buy';
    return bybit.placeOrder({
      symbol: position.symbol,
      side,
      qty: position.qty,
      orderType: 'Market',
      reduceOnly: true
    });
  }

  _manageOpenPosition(symbol, price) {
    const pos = this.positions[symbol];
    if (!pos) return;

    const isLong = pos.side === 'LONG';
    pos.peakPrice = isLong ? Math.max(pos.peakPrice || pos.entryPrice, price) : pos.peakPrice || pos.entryPrice;
    pos.troughPrice = isLong ? (pos.troughPrice || pos.entryPrice) : Math.min(pos.troughPrice || pos.entryPrice, price);

    const pnlUsd = isLong
      ? (price - pos.entryPrice) * pos.qty
      : (pos.entryPrice - price) * pos.qty;

    const levels = this.config.profitLockLevelsUsd || [];
    const trailingPct = this.config.trailingStopPct;
    const reachedLevel = levels.reduce((best, level) => (pnlUsd >= level ? level : best), 0);

    let nextStop = pos.stopLoss;
    if (reachedLevel > 0) {
      pos.profitLockArmed = true;
      pos.profitLockLevelUsd = Math.max(pos.profitLockLevelUsd || 0, reachedLevel);
      const lockedStop = isLong
        ? pos.entryPrice + (pos.profitLockLevelUsd / pos.qty)
        : pos.entryPrice - (pos.profitLockLevelUsd / pos.qty);
      const trailingStop = isLong
        ? pos.peakPrice * (1 - trailingPct / 100)
        : pos.troughPrice * (1 + trailingPct / 100);

      nextStop = isLong
        ? Math.max(pos.stopLoss, lockedStop, trailingStop)
        : Math.min(pos.stopLoss, lockedStop, trailingStop);
    }

    const improved = isLong ? nextStop > pos.stopLoss : nextStop < pos.stopLoss;
    if (!improved) return;

    pos.stopLoss = +nextStop.toFixed(4);
    this.rm.updateOpenPosition(symbol, {
      stopLoss: pos.stopLoss,
      peakPrice: pos.peakPrice,
      troughPrice: pos.troughPrice,
      profitLockArmed: pos.profitLockArmed,
      profitLockLevelUsd: pos.profitLockLevelUsd || 0
    });
    this.addLog('info', `${symbol} profit lock moved SL to ${pos.stopLoss} | locked=${(pos.profitLockLevelUsd || 0).toFixed(2)} USDT`);
  }

  _startTickerStream() {
    try {
      this.tickerStream = bybit.createTickerStream(this.config.symbols, (symbol, data) => {
        this._setLivePrice(symbol, data.lastPrice, 'ws');
      });
    } catch (err) {
      this.addLog('warn', `WebSocket unavailable: ${err.message}. Using REST polling only.`);
    }
  }

  // ─── Main tick ─────────────────────────────────────────────────────────────

  async _tick() {
    if (!this.running || this.rm.halted) return;

    for (const sym of this.config.symbols) {
      for (const tf of this.config.timeframes) {
        try {
          // Append latest candle (incremental update)
          const latest = await bybit.getKlines(sym, tf, 5);
          if (latest.length) {
            const key = `${sym}:${tf}`;
            const existing = this.candles[key] || [];
            // Merge — replace last candle (it may be updated) + add new
            const merged = [...existing.slice(0, -1), ...latest];
            // Keep last 400 candles in memory
            this.candles[key] = merged.slice(-400);
          }
        } catch (_) {}
      }

      await this._analyzeSymbol(sym);
    }

    this.emit('tick', { time: Date.now(), stats: this.rm.getStats() });
  }

  // ─── Analyze symbol ────────────────────────────────────────────────────────

  async _analyzeSymbol(symbol) {
    const tf = this.config.timeframes[0]; // primary timeframe
    const candles = this.candles[`${symbol}:${tf}`];
    if (!candles || candles.length < 220) return;

    const signals = [];
    if (this.config.strategies.includes('trend')) {
      signals.push({ ...trend.analyze(candles), strategyName: 'Trend' });
    }
    if (this.config.strategies.includes('scalp')) {
      signals.push({ ...scalp.analyze(candles), strategyName: 'Scalp' });
    }
    if (this.config.strategies.includes('ai')) {
      signals.push({ ...aiPat.analyze(candles), strategyName: 'AI' });
    }

    const merged = this.rm.mergeSignals(signals);

    // Log signal
    const sigEntry = {
      time:   Date.now(),
      symbol,
      tf,
      signal: merged.signal,
      confidence: merged.confidence,
      reason: merged.reason,
      strategies: signals.filter(s => s.signal !== 'NONE').map(s => `${s.strategyName}:${s.signal}(${s.confidence}%)`)
    };
    this.signals.unshift(sigEntry);
    if (this.signals.length > 200) this.signals.pop();
    this.emit('signal', sigEntry);

    if (merged.signal === 'NONE') return;

    // Already in a position for this symbol?
    if (this.positions[symbol]) return;

    const curCandle = candles[candles.length - 1];
    const curPrice  = this.livePrices[symbol] || curCandle.close;

    const sizing = this.rm.calcPositionSize({
      price:      curPrice,
      atr:        signals[0].atr || curPrice * 0.01,
      stopLoss:   merged.stopLoss,
      confidence: merged.confidence,
      lotSize:    this._defaultLot(symbol)
    });

    if (!sizing.valid) {
      this.addLog('warn', `${symbol} — size rejected: ${sizing.reason}`);
      return;
    }

    // Paper fill
    const position = {
      symbol,
      side:       merged.signal,
      entryPrice: +curPrice.toFixed(4),
      qty:        sizing.qty,
      stopLoss:   merged.stopLoss,
      takeProfit: merged.takeProfit,
      confidence: merged.confidence,
      strategy:   (merged.strategies || ['mixed']).join('+'),
      openTime:   Date.now(),
      riskAmount: sizing.riskAmount,
      peakPrice:  +curPrice.toFixed(4),
      troughPrice:+curPrice.toFixed(4),
      profitLockArmed: false,
      profitLockLevelUsd: 0,
      executionMode: this.config.mode
    };

    if (this.config.mode === 'live') {
      try {
        const liveOrder = await this._placeLiveEntry(position, sizing);
        position.entryPrice = +Number(liveOrder.entryPrice || position.entryPrice).toFixed(4);
        position.qty = +Number(liveOrder.qty || position.qty).toFixed(6);
        position.exchangeOrderId = liveOrder.orderId;
      } catch (err) {
        this.addLog('error', `${symbol} live entry failed: ${err.message}`);
        return;
      }
    }

    this.positions[symbol] = position;
    this.rm.openPosition(symbol, { ...position, entryTime: Date.now() });

    this.addLog('info',
      `📈 OPEN ${merged.signal} ${symbol} @ ${curPrice} | qty=${sizing.qty} | SL=${merged.stopLoss} | TP=${merged.takeProfit} | conf=${merged.confidence}%`
    );
    this.emit('trade_opened', position);
  }

  // ─── Check SL/TP ──────────────────────────────────────────────────────────

  async _checkPositionExits(symbol, price) {
    const pos = this.positions[symbol];
    if (!pos) return;
    if (pos.closing) return;
    const isLong = pos.side === 'LONG';
    const hitSL  = isLong ? price <= pos.stopLoss   : price >= pos.stopLoss;
    const hitTP  = isLong ? price >= pos.takeProfit : price <= pos.takeProfit;
    if (hitSL || hitTP) {
      pos.closing = true;
      const exitPrice = hitTP ? pos.takeProfit : pos.stopLoss;
      const pnl = isLong
        ? (exitPrice - pos.entryPrice) * pos.qty
        : (pos.entryPrice - exitPrice) * pos.qty;

      if (this.config.mode === 'live') {
        try {
          await this._placeLiveExit(pos);
        } catch (err) {
          pos.closing = false;
          this.addLog('error', `${symbol} live exit failed: ${err.message}`);
          return;
        }
      }

      const trade = this.rm.closePosition(symbol, +exitPrice.toFixed(4), Date.now());
      if (!trade) {
        pos.closing = false;
        return;
      }

      trade.exitReason = hitTP ? 'TP' : 'SL';
      trade.duration = Math.round((trade.exitTime - pos.openTime) / 60000);

      this.trades.unshift(trade);
      if (this.trades.length > 1000) this.trades.pop();
      delete this.positions[symbol];

      this.addLog(pnl > 0 ? 'info' : 'warn',
        `${pnl > 0 ? '✅' : '❌'} CLOSE ${pos.side} ${symbol} @ ${exitPrice} | PnL=${pnl > 0 ? '+' : ''}${pnl.toFixed(2)} | ${trade.exitReason}`
      );
      this.emit('trade_closed', trade);
    }
  }

  _defaultLot(symbol) {
    return LOT_SIZES[symbol] || 1;
  }

  // ─── State snapshot for dashboard ─────────────────────────────────────────

  getSnapshot() {
    return {
      running:   this.running,
      halted:    this.rm.halted,
      haltReason:this.rm.haltReason,
      capital:   this.rm.currentCapital,
      drawdown:  +this.rm.getCurrentDrawdown().toFixed(2),
      positions: Object.values(this.positions),
      trades:    this.trades.slice(0, 100),
      signals:   this.signals.slice(0, 50),
      log:       this.log.slice(0, 100),
      stats:     this.rm.getStats(),
      livePrices:this.livePrices,
      config:    this.config
    };
  }
}

module.exports = PaperTrader;
