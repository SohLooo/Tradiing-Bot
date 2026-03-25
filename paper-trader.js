'use strict';
require('dotenv').config();
const bybit = require('./bybit-client');
const trend = require('./trend');
const scalp = require('./scalp');
const aiPat = require('./ai-pattern');
const RiskManager = require('./risk-manager');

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

class PaperTrader extends EventEmitter {
  constructor(config = {}) {
    super();
    this.config = {
      symbols:      (process.env.SYMBOLS || 'BTCUSDT,ETHUSDT,SOLUSDT').split(','),
      timeframes:   (process.env.TIMEFRAMES || '15,60').split(','),
      capital:      parseFloat(process.env.INITIAL_CAPITAL) || 10000,
      riskPerTrade: parseFloat(process.env.RISK_PER_TRADE)  || 1.5,
      maxLeverage:  parseFloat(process.env.MAX_LEVERAGE)    || 5,
      maxDrawdown:  parseFloat(process.env.MAX_DRAWDOWN)    || 15,
      strategies:   (process.env.STRATEGIES || 'trend,scalp,ai').split(','),
      pollInterval: 60000, // 1 minute
      ...config
    };

    this.rm = new RiskManager({
      capital:      this.config.capital,
      riskPerTrade: this.config.riskPerTrade,
      maxLeverage:  this.config.maxLeverage,
      maxDrawdown:  this.config.maxDrawdown,
      maxPositions: 4
    });

    this.candles       = {};  // symbol:tf -> candle array
    this.positions     = {};  // symbol -> paper position
    this.trades        = [];
    this.signals       = [];  // recent signals log
    this.livePrices    = {};  // symbol -> last price
    this.running       = false;
    this.intervals     = [];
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
    this.running = true;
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

    // Polling loop — refresh candles and check signals
    const iv = setInterval(() => this._tick(), this.config.pollInterval);
    this.intervals.push(iv);

    this.addLog('info', 'Paper trader started. Monitoring signals...');
    this.emit('started');
  }

  stop() {
    this.running = false;
    this.intervals.forEach(iv => clearInterval(iv));
    this.addLog('info', 'Paper trader stopped.');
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

  _startTickerStream() {
    try {
      bybit.createTickerStream(this.config.symbols, (symbol, data) => {
        this.livePrices[symbol] = parseFloat(data.lastPrice);
        this.emit('price', { symbol, price: this.livePrices[symbol] });
        // Check SL/TP on open positions when new price arrives
        this._checkPositionExits(symbol, this.livePrices[symbol]);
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
      riskAmount: sizing.riskAmount
    };

    this.positions[symbol] = position;
    this.rm.openPosition(symbol, { ...position, entryTime: Date.now() });

    this.addLog('info',
      `📈 OPEN ${merged.signal} ${symbol} @ ${curPrice} | qty=${sizing.qty} | SL=${merged.stopLoss} | TP=${merged.takeProfit} | conf=${merged.confidence}%`
    );
    this.emit('trade_opened', position);
  }

  // ─── Check SL/TP ──────────────────────────────────────────────────────────

  _checkPositionExits(symbol, price) {
    const pos = this.positions[symbol];
    if (!pos) return;
    const isLong = pos.side === 'LONG';
    const hitSL  = isLong ? price <= pos.stopLoss   : price >= pos.stopLoss;
    const hitTP  = isLong ? price >= pos.takeProfit : price <= pos.takeProfit;
    if (hitSL || hitTP) {
      const exitPrice = hitTP ? pos.takeProfit : pos.stopLoss;
      const pnl = isLong
        ? (exitPrice - pos.entryPrice) * pos.qty
        : (pos.entryPrice - exitPrice) * pos.qty;

      const trade = {
        ...pos,
        exitPrice:  +exitPrice.toFixed(4),
        exitTime:   Date.now(),
        pnl:        +pnl.toFixed(4),
        exitReason: hitTP ? 'TP' : 'SL',
        duration:   Math.round((Date.now() - pos.openTime) / 60000)
      };

      this.trades.unshift(trade);
      if (this.trades.length > 1000) this.trades.pop();
      delete this.positions[symbol];
      this.rm.updateCapital(this.rm.currentCapital + pnl);

      this.addLog(pnl > 0 ? 'info' : 'warn',
        `${pnl > 0 ? '✅' : '❌'} CLOSE ${pos.side} ${symbol} @ ${exitPrice} | PnL=${pnl > 0 ? '+' : ''}${pnl.toFixed(2)} | ${trade.exitReason}`
      );
      this.emit('trade_closed', trade);
    }
  }

  _defaultLot(symbol) {
    const lots = { BTCUSDT: 0.001, ETHUSDT: 0.01, SOLUSDT: 0.1, XRPUSDT: 10, BNBUSDT: 0.01 };
    return lots[symbol] || 1;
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
