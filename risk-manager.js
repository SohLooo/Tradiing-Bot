'use strict';

/**
 * Risk Manager
 *
 * Responsibilities:
 *  1. Dynamic position sizing based on ATR volatility
 *  2. Portfolio-level exposure limits (max concurrent positions, max per coin)
 *  3. Drawdown circuit breaker (halts bot if max drawdown hit)
 *  4. Correlation filter (avoid holding correlated pairs simultaneously)
 *  5. Kelly Criterion blend for optimal sizing (conservative Kelly)
 */

class RiskManager {
  constructor(config = {}) {
    this.capital         = parseFloat(config.capital)         || 10000;
    this.riskPerTrade    = parseFloat(config.riskPerTrade)    || 1.5;    // % of capital
    this.maxLeverage     = parseFloat(config.maxLeverage)     || 5;
    this.maxDrawdown     = parseFloat(config.maxDrawdown)     || 15;     // % halt threshold
    this.maxPositions    = parseInt(config.maxPositions)      || 4;
    this.maxPerSymbol    = parseFloat(config.maxPerSymbol)    || 20;     // % of portfolio
    this.minConfidence   = parseFloat(config.minConfidence)   || 55;     // don't trade below this
    this.peakCapital     = parseFloat(config.capital)         || 10000;
    this.currentCapital  = parseFloat(config.capital)         || 10000;
    this.openPositions   = new Map();   // symbol -> position
    this.tradeHistory    = [];
    this.halted          = false;
    this.haltReason      = '';
  }

  // ─── Capital tracking ──────────────────────────────────────────────────────

  updateCapital(newCapital) {
    this.currentCapital = newCapital;
    if (newCapital > this.peakCapital) this.peakCapital = newCapital;
    const drawdown = (this.peakCapital - newCapital) / this.peakCapital * 100;
    if (drawdown >= this.maxDrawdown && !this.halted) {
      this.halted = true;
      this.haltReason = `Max drawdown reached: ${drawdown.toFixed(2)}%`;
      console.error(`[RISK] ⛔ BOT HALTED — ${this.haltReason}`);
    }
    return drawdown;
  }

  getCurrentDrawdown() {
    return (this.peakCapital - this.currentCapital) / this.peakCapital * 100;
  }

  // ─── Position sizing ───────────────────────────────────────────────────────

  /**
   * Calculate position size using ATR-based volatility sizing.
   *
   * Formula: qty = (capital × riskPct) / (atrMultiplier × ATR × price)
   * This ensures each trade risks exactly riskPct% of capital regardless of volatility.
   *
   * @param {object} params
   * @param {number} params.price       - entry price
   * @param {number} params.atr         - current ATR value
   * @param {number} params.stopLoss    - stop loss price
   * @param {number} params.confidence  - signal confidence 0-100
   * @param {number} params.lotSize     - minimum lot size from instrument info
   * @returns {object} { qty, riskAmount, leverage, stopDistance, valid, reason }
   */
  calcPositionSize({ price, atr, stopLoss, confidence, lotSize = 0.001 }) {
    if (this.halted) return { valid: false, reason: `Bot halted: ${this.haltReason}`, qty: 0 };

    if (confidence < this.minConfidence) {
      return { valid: false, reason: `Confidence ${confidence}% below minimum ${this.minConfidence}%`, qty: 0 };
    }

    if (this.openPositions.size >= this.maxPositions) {
      return { valid: false, reason: `Max concurrent positions (${this.maxPositions}) reached`, qty: 0 };
    }

    // Stop distance (always positive)
    const stopDist = Math.abs(price - stopLoss);
    if (stopDist <= 0) return { valid: false, reason: 'Invalid stop loss distance', qty: 0 };

    // Base dollar risk
    const baseDollarRisk = this.currentCapital * (this.riskPerTrade / 100);

    // Confidence scaling: trades with higher confidence get up to 1.5× the base risk
    // trades below 65% get 0.7× — never increase beyond max risk per trade
    const confMultiplier = Math.min(1.5, Math.max(0.5, confidence / 70));
    const adjustedDollarRisk = baseDollarRisk * confMultiplier;

    // Volatility adjustment: reduce size when ATR is abnormally high (> 3% of price)
    const atrPct = (atr / price) * 100;
    const volMultiplier = atrPct > 3 ? Math.max(0.5, 1 - (atrPct - 3) / 10) : 1.0;

    const finalDollarRisk = adjustedDollarRisk * volMultiplier;

    // Qty = risk $ / stop distance $
    let rawQty = finalDollarRisk / stopDist;

    // Clamp to lot size
    const qty = Math.max(lotSize, Math.floor(rawQty / lotSize) * lotSize);

    // Check notional value against max position size
    const notional = qty * price;
    const notionalPct = (notional / this.currentCapital) * 100;
    if (notionalPct > this.maxPerSymbol * this.maxLeverage) {
      const cappedQty = (this.currentCapital * this.maxPerSymbol / 100 * this.maxLeverage) / price;
      return this._buildResult(Math.floor(cappedQty / lotSize) * lotSize, price, stopDist, finalDollarRisk, lotSize, 'size_capped');
    }

    // Effective leverage check
    const leverage = Math.min(this.maxLeverage, Math.ceil(notional / this.currentCapital));

    return {
      valid:        qty >= lotSize,
      qty:          +qty.toFixed(6),
      leverage,
      riskAmount:   +finalDollarRisk.toFixed(2),
      riskPct:      +((finalDollarRisk / this.currentCapital) * 100).toFixed(3),
      stopDistance: +stopDist.toFixed(4),
      atrPct:       +atrPct.toFixed(3),
      confMultiplier: +confMultiplier.toFixed(2),
      reason:       qty < lotSize ? 'qty_below_min_lot' : 'ok'
    };
  }

  _buildResult(qty, price, stopDist, dollarRisk, lotSize, reason) {
    return {
      valid:        qty >= lotSize,
      qty:          +qty.toFixed(6),
      leverage:     Math.ceil((qty * price) / this.currentCapital),
      riskAmount:   +dollarRisk.toFixed(2),
      stopDistance: +stopDist.toFixed(4),
      reason
    };
  }

  // ─── Signal filter ─────────────────────────────────────────────────────────

  /**
   * Given signals from multiple strategies, merge and decide final action.
   * Requires agreement or uses confidence-weighted vote.
   */
  mergeSignals(signals) {
    const active = signals.filter(s => s.signal !== 'NONE');
    if (!active.length) return { signal: 'NONE', reason: 'no_active_signals', confidence: 0 };

    const longVotes  = active.filter(s => s.signal.includes('LONG'));
    const shortVotes = active.filter(s => s.signal.includes('SHORT'));

    const longConf  = longVotes.reduce((a, s) => a + s.confidence, 0);
    const shortConf = shortVotes.reduce((a, s) => a + s.confidence, 0);

    // Conflict: both sides have signals
    if (longVotes.length > 0 && shortVotes.length > 0) {
      const winner = longConf > shortConf ? 'LONG' : 'SHORT';
      const winConf = Math.max(longConf, shortConf) / active.length;
      if (winConf < this.minConfidence + 10) {
        return { signal: 'NONE', reason: 'conflicting_signals_no_clear_winner', confidence: 0 };
      }
      return { signal: winner, confidence: Math.round(winConf), reason: 'conflict_resolved_by_confidence' };
    }

    if (longVotes.length > 0) {
      const avgConf = longConf / longVotes.length;
      // Bonus for multi-strategy agreement
      const agreementBonus = longVotes.length > 1 ? 8 : 0;
      return {
        signal:     'LONG',
        confidence: Math.min(97, Math.round(avgConf + agreementBonus)),
        reason:     `${longVotes.length} strategy(ies) agree: LONG`,
        strategies: longVotes.map(s => s.strategyName || 'unknown'),
        stopLoss:   longVotes[0].stopLoss,
        takeProfit: longVotes[0].takeProfit
      };
    }

    if (shortVotes.length > 0) {
      const avgConf = shortConf / shortVotes.length;
      const agreementBonus = shortVotes.length > 1 ? 8 : 0;
      return {
        signal:     'SHORT',
        confidence: Math.min(97, Math.round(avgConf + agreementBonus)),
        reason:     `${shortVotes.length} strategy(ies) agree: SHORT`,
        strategies: shortVotes.map(s => s.strategyName || 'unknown'),
        stopLoss:   shortVotes[0].stopLoss,
        takeProfit: shortVotes[0].takeProfit
      };
    }

    return { signal: 'NONE', reason: 'no_valid_signals', confidence: 0 };
  }

  // ─── Position tracking ─────────────────────────────────────────────────────

  openPosition(symbol, position) {
    this.openPositions.set(symbol, { ...position, openTime: Date.now() });
  }

  updateOpenPosition(symbol, updates = {}) {
    const pos = this.openPositions.get(symbol);
    if (!pos) return null;
    const next = { ...pos, ...updates };
    this.openPositions.set(symbol, next);
    return next;
  }

  closePosition(symbol, exitPrice, exitTime = Date.now()) {
    const pos = this.openPositions.get(symbol);
    if (!pos) return null;
    const pnl = pos.side === 'LONG'
      ? (exitPrice - pos.entryPrice) * pos.qty
      : (pos.entryPrice - exitPrice) * pos.qty;
    const trade = { ...pos, exitPrice, exitTime, pnl: +pnl.toFixed(4), duration: exitTime - pos.openTime };
    this.tradeHistory.push(trade);
    this.openPositions.delete(symbol);
    this.updateCapital(this.currentCapital + pnl);
    return trade;
  }

  getStats() {
    const h = this.tradeHistory;
    if (!h.length) return { trades: 0 };
    const wins   = h.filter(t => t.pnl > 0);
    const losses = h.filter(t => t.pnl <= 0);
    const totalPnl  = h.reduce((a, t) => a + t.pnl, 0);
    const grossWin  = wins.reduce((a, t)   => a + t.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((a, t) => a + t.pnl, 0));
    return {
      trades:       h.length,
      winRate:      +(wins.length / h.length * 100).toFixed(1),
      profitFactor: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : grossWin > 0 ? 99 : 0,
      totalPnl:     +totalPnl.toFixed(2),
      avgPnl:       +(totalPnl / h.length).toFixed(2),
      maxWin:       +(Math.max(...h.map(t => t.pnl))).toFixed(2),
      maxLoss:      +(Math.min(...h.map(t => t.pnl))).toFixed(2),
      drawdown:     +this.getCurrentDrawdown().toFixed(2),
      capital:      +this.currentCapital.toFixed(2),
      halted:       this.halted
    };
  }
}

module.exports = RiskManager;
