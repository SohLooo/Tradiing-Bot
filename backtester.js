'use strict';
require('dotenv').config();
const bybit = require('./bybit-client');
const trend = require('./trend');
const scalp = require('./scalp');
const aiPat = require('./ai-pattern');
const RiskManager = require('./risk-manager');

/**
 * Backtester
 *
 * Walk-forward backtesting engine:
 *  - Fetches real OHLCV data from ByBit (or uses provided candles)
 *  - Runs bar-by-bar simulation (no lookahead bias)
 *  - Applies all 3 strategies with signal merging
 *  - Tracks trades, P&L, drawdown accurately
 *  - Returns detailed stats + per-trade log
 */

class Backtester {
  constructor(config = {}) {
    this.config = {
      symbols:     config.symbols   || ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
      timeframe:   config.timeframe || '15',
      capital:     config.capital   || 10000,
      riskPerTrade:config.riskPerTrade || 1.5,
      maxLeverage: config.maxLeverage  || 5,
      maxDrawdown: config.maxDrawdown  || 15,
      strategies:  config.strategies  || ['trend', 'scalp', 'ai'],
      warmupBars:  210,   // bars needed before first signal
      slippage:    0.0005, // 0.05% slippage per side
      makerFee:    0.0002, // 0.02% maker fee
      takerFee:    0.00055 // 0.055% taker fee
    };
    this.results = {};
    this.emit = config.onProgress || null;
  }

  progress(msg, pct) {
    if (this.emit) this.emit({ msg, pct });
    else console.log(`[Backtest] ${pct}% — ${msg}`);
  }

  // ─── Fetch candles ─────────────────────────────────────────────────────────

  async fetchCandles(symbol) {
    this.progress(`Fetching 12 months of ${symbol} ${this.config.timeframe}m candles...`, 5);
    try {
      const candles = await bybit.getKlinesYear(symbol, this.config.timeframe);
      this.progress(`  ${symbol}: ${candles.length} candles loaded`, 10);
      return candles;
    } catch (err) {
      console.warn(`[Backtest] Could not fetch ${symbol} from ByBit: ${err.message}. Using synthetic data.`);
      return this._syntheticCandles(symbol);
    }
  }

  // Synthetic candles for offline testing / demo mode
  _syntheticCandles(symbol) {
    const BASE_PRICES = { BTCUSDT: 45000, ETHUSDT: 2400, SOLUSDT: 120, XRPUSDT: 0.65, BNBUSDT: 380 };
    const base  = BASE_PRICES[symbol] || 100;
    const count = 365 * 24 * 4; // 15m bars for 1 year
    const candles = [];
    let price = base;
    let seed  = symbol.charCodeAt(0) * 1337;
    const rng = () => { seed = (seed * 16807 + 0) % 2147483647; return (seed - 1) / 2147483646; };
    let ts = Date.now() - count * 15 * 60 * 1000;

    for (let i = 0; i < count; i++) {
      const volatility = 0.008 + rng() * 0.004;
      const drift      = (rng() - 0.49) * volatility;
      const open       = price;
      const close      = open * (1 + drift);
      const highDelta  = rng() * volatility * open;
      const lowDelta   = rng() * volatility * open;
      candles.push({
        time:   ts,
        open:   +open.toFixed(4),
        high:   +(Math.max(open, close) + highDelta).toFixed(4),
        low:    +(Math.min(open, close) - lowDelta).toFixed(4),
        close:  +close.toFixed(4),
        volume: +(base * (50 + rng() * 200)).toFixed(2)
      });
      price = close;
      ts   += 15 * 60 * 1000;
    }
    return candles;
  }

  // ─── Run one symbol ────────────────────────────────────────────────────────

  runSymbol(symbol, candles) {
    const rm = new RiskManager({
      capital:      this.config.capital,
      riskPerTrade: this.config.riskPerTrade,
      maxLeverage:  this.config.maxLeverage,
      maxDrawdown:  this.config.maxDrawdown,
      maxPositions: 1  // 1 position per symbol at a time
    });

    const trades    = [];
    const equity    = [this.config.capital];
    let   openTrade = null;

    const warmup = this.config.warmupBars;

    for (let i = warmup; i < candles.length; i++) {
      const window = candles.slice(0, i + 1); // no lookahead
      const curBar = candles[i];

      // ── Check exit conditions on open trade ────────────────────────────────
      if (openTrade) {
        const isLong  = openTrade.side === 'LONG';
        const hitSL   = isLong ? curBar.low  <= openTrade.stopLoss   : curBar.high >= openTrade.stopLoss;
        const hitTP   = isLong ? curBar.high >= openTrade.takeProfit : curBar.low  <= openTrade.takeProfit;

        if (hitSL || hitTP) {
          const exitPrice = hitTP ? openTrade.takeProfit : openTrade.stopLoss;
          const fee    = exitPrice * openTrade.qty * this.config.takerFee;
          const slipP  = exitPrice * openTrade.qty * this.config.slippage;
          const rawPnl = isLong
            ? (exitPrice - openTrade.entryPrice) * openTrade.qty
            : (openTrade.entryPrice - exitPrice) * openTrade.qty;
          const netPnl = rawPnl - fee - slipP;

          trades.push({
            symbol,
            side:        openTrade.side,
            strategy:    openTrade.strategy,
            entryTime:   openTrade.entryTime,
            exitTime:    curBar.time,
            entryPrice:  openTrade.entryPrice,
            exitPrice:   +exitPrice.toFixed(4),
            qty:         openTrade.qty,
            pnl:         +netPnl.toFixed(4),
            exitReason:  hitTP ? 'TP' : 'SL',
            confidence:  openTrade.confidence,
            duration:    Math.round((curBar.time - openTrade.entryTime) / 60000) // minutes
          });

          rm.updateCapital(rm.currentCapital + netPnl);
          equity.push(+rm.currentCapital.toFixed(2));
          openTrade = null;

          if (rm.halted) break;
        }
      }

      // ── Generate signals ───────────────────────────────────────────────────
      if (!openTrade && !rm.halted && i % 3 === 0) { // check every 3 bars for speed
        const signals = [];
        if (this.config.strategies.includes('trend')) {
          const s = trend.analyze(window);
          signals.push({ ...s, strategyName: 'Trend' });
        }
        if (this.config.strategies.includes('scalp')) {
          const s = scalp.analyze(window);
          signals.push({ ...s, strategyName: 'Scalp' });
        }
        if (this.config.strategies.includes('ai')) {
          const s = aiPat.analyze(window);
          signals.push({ ...s, strategyName: 'AI' });
        }

        const merged = rm.mergeSignals(signals);

        if (merged.signal !== 'NONE' && merged.stopLoss && merged.takeProfit) {
          // Instrument info — use a default lot size for backtesting
          const defaultLotSize = symbol === 'BTCUSDT' ? 0.001 : symbol === 'ETHUSDT' ? 0.01 : 1;
          const sizing = rm.calcPositionSize({
            price:      curBar.close,
            atr:        signals[0].atr || curBar.close * 0.01,
            stopLoss:   merged.stopLoss,
            confidence: merged.confidence,
            lotSize:    defaultLotSize
          });

          if (sizing.valid && sizing.qty > 0) {
            const entryFee  = curBar.close * sizing.qty * this.config.takerFee;
            const slipCost  = curBar.close * sizing.qty * this.config.slippage;
            rm.updateCapital(rm.currentCapital - entryFee - slipCost);
            openTrade = {
              side:       merged.signal,
              strategy:   merged.strategies ? merged.strategies.join('+') : merged.reason,
              entryTime:  curBar.time,
              entryPrice: +curBar.close.toFixed(4),
              stopLoss:   merged.stopLoss,
              takeProfit: merged.takeProfit,
              qty:        sizing.qty,
              confidence: merged.confidence
            };
          }
        }
      }

      // Update equity curve periodically
      if (i % 48 === 0) equity.push(+rm.currentCapital.toFixed(2));
    }

    // Force-close any open position at last price
    if (openTrade) {
      const last = candles[candles.length - 1];
      const isLong = openTrade.side === 'LONG';
      const pnl = isLong
        ? (last.close - openTrade.entryPrice) * openTrade.qty
        : (openTrade.entryPrice - last.close) * openTrade.qty;
      trades.push({ ...openTrade, exitPrice: last.close, pnl: +pnl.toFixed(4), exitReason: 'EOD', exitTime: last.time, duration: Math.round((last.time - openTrade.entryTime) / 60000) });
    }

    const stats = this._calcStats(trades, equity, this.config.capital);
    return { symbol, trades, equity, stats };
  }

  _calcStats(trades, equity, initialCapital) {
    if (!trades.length) return { trades: 0, totalReturn: 0, winRate: 0, sharpe: 0, maxDrawdown: 0 };
    const wins   = trades.filter(t => t.pnl > 0);
    const losses = trades.filter(t => t.pnl <= 0);
    const totalPnl    = trades.reduce((a, t) => a + t.pnl, 0);
    const grossWin    = wins.reduce((a, t) => a + t.pnl, 0);
    const grossLoss   = Math.abs(losses.reduce((a, t) => a + t.pnl, 0));
    const finalCap    = initialCapital + totalPnl;
    const totalReturn = (totalPnl / initialCapital) * 100;

    // Sharpe (annualised, using trade returns)
    const returns = trades.map(t => t.pnl / initialCapital);
    const avgRet  = returns.reduce((a, b) => a + b, 0) / returns.length;
    const stdRet  = Math.sqrt(returns.reduce((a, b) => a + Math.pow(b - avgRet, 2), 0) / returns.length);
    const sharpe  = stdRet > 0 ? (avgRet / stdRet) * Math.sqrt(252) : 0;

    // Max drawdown from equity curve
    let peak = equity[0], maxDD = 0;
    for (const v of equity) {
      if (v > peak) peak = v;
      const dd = (peak - v) / peak * 100;
      if (dd > maxDD) maxDD = dd;
    }

    // Sortino (downside deviation)
    const negRets = returns.filter(r => r < 0);
    const downDev = negRets.length ? Math.sqrt(negRets.reduce((a, b) => a + b * b, 0) / negRets.length) : 0.0001;
    const sortino = avgRet / downDev * Math.sqrt(252);

    // Avg trade duration
    const avgDuration = trades.reduce((a, t) => a + (t.duration || 0), 0) / trades.length;

    return {
      trades:       trades.length,
      winRate:      +(wins.length / trades.length * 100).toFixed(1),
      profitFactor: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : 9.99,
      totalPnl:     +totalPnl.toFixed(2),
      totalReturn:  +totalReturn.toFixed(2),
      finalCapital: +finalCap.toFixed(2),
      sharpe:       +sharpe.toFixed(2),
      sortino:      +sortino.toFixed(2),
      maxDrawdown:  +maxDD.toFixed(2),
      avgPnl:       +(totalPnl / trades.length).toFixed(2),
      avgDuration:  +avgDuration.toFixed(0),
      bestTrade:    +(Math.max(...trades.map(t => t.pnl))).toFixed(2),
      worstTrade:   +(Math.min(...trades.map(t => t.pnl))).toFixed(2),
      expectancy:   +((wins.length/trades.length)*(grossWin/Math.max(wins.length,1)) - (losses.length/trades.length)*(grossLoss/Math.max(losses.length,1))).toFixed(2)
    };
  }

  // ─── Run full backtest ─────────────────────────────────────────────────────

  async run() {
    const allResults = {};
    const symbols = this.config.symbols;

    for (let i = 0; i < symbols.length; i++) {
      const sym = symbols[i];
      this.progress(`Running ${sym}...`, Math.round(20 + (i / symbols.length) * 70));
      const candles = await this.fetchCandles(sym);
      allResults[sym] = this.runSymbol(sym, candles);
    }

    // Aggregate portfolio stats
    const allTrades = Object.values(allResults).flatMap(r => r.trades);
    const allEquity = [this.config.capital];
    let running = this.config.capital;
    for (const t of allTrades.sort((a, b) => a.exitTime - b.exitTime)) {
      running += t.pnl;
      allEquity.push(+running.toFixed(2));
    }

    const portfolioStats = this._calcStats(allTrades, allEquity, this.config.capital);
    this.progress('Done!', 100);

    return {
      symbols:        allResults,
      portfolio:      portfolioStats,
      portfolioEquity:allEquity,
      allTrades:      allTrades.sort((a, b) => a.entryTime - b.entryTime),
      config:         this.config
    };
  }
}

module.exports = Backtester;
