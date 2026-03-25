'use strict';
const { rsi, vwap, stochastic, bollingerBands, atr, ema, last, crossOver, crossUnder } = require('./indicators');

/**
 * Scalping Strategy
 *
 * Works best on 15m candles for quick entries/exits.
 *
 * Entry logic:
 *   LONG:  RSI < oversold AND price bounces off VWAP support
 *          + Stochastic K crosses above D from oversold zone (<20)
 *          + Price near lower Bollinger Band
 *
 *   SHORT: RSI > overbought AND price rejects at VWAP resistance
 *          + Stochastic K crosses below D from overbought zone (>80)
 *          + Price near upper Bollinger Band
 *
 * Risk: tight ATR-based SL (1× ATR), TP at 1.5× ATR
 * This strategy intentionally has lower R:R but higher win-rate
 */

const DEFAULTS = {
  rsiPeriod:    14,
  rsiOversold:  35,
  rsiOverbought:65,
  stochPeriod:  14,
  stochSmooth:  3,
  bbPeriod:     20,
  bbStdDev:     2,
  atrPeriod:    14,
  atrMultSL:    1.0,
  atrMultTP:    1.8,
  vwapLookback: 50,   // candles to compute rolling VWAP
  minBars:      60
};

function analyze(candles, params = {}) {
  const cfg = { ...DEFAULTS, ...params };

  if (candles.length < cfg.minBars) {
    return { signal: 'NONE', reason: 'insufficient_data', confidence: 0 };
  }

  const closes = candles.map(c => c.close);
  const rsiVals  = rsi(closes, cfg.rsiPeriod);
  const vwapVals = vwap(candles.slice(-cfg.vwapLookback));
  const stoch    = stochastic(candles, cfg.stochPeriod, cfg.stochSmooth, cfg.stochSmooth);
  const bb       = bollingerBands(closes, cfg.bbPeriod, cfg.bbStdDev);
  const atrVals  = atr(candles, cfg.atrPeriod);
  const ema9     = ema(closes, 9);

  const curRSI   = last(rsiVals);
  const curVWAP  = last(vwapVals);
  const curBB    = last(bb);
  const curATR   = last(atrVals);
  const curPrice = last(closes);
  const curK     = last(stoch.k);
  const curD     = last(stoch.d);
  const curEMA9  = last(ema9);

  // BB position ratio (0 = at lower band, 1 = at upper band)
  const bbRange = curBB.upper - curBB.lower;
  const bbPos   = bbRange > 0 ? (curPrice - curBB.lower) / bbRange : 0.5;

  // VWAP distance %
  const vwapDist = (curPrice - curVWAP) / curVWAP * 100;

  // Stochastic crossover
  const stochBullCross = crossOver(stoch.k, stoch.d);
  const stochBearCross = crossUnder(stoch.k, stoch.d);

  // ── Scoring ────────────────────────────────────────────────────────────────
  let bullScore = 0, bearScore = 0;

  // RSI oversold/overbought
  if (curRSI < cfg.rsiOversold)  { bullScore += 3; }
  if (curRSI > cfg.rsiOverbought){ bearScore += 3; }
  // Extra weight for extreme RSI
  if (curRSI < 25)  bullScore += 1;
  if (curRSI > 75)  bearScore += 1;

  // VWAP position
  if (vwapDist < -0.3 && vwapDist > -2) { bullScore += 2; } // slightly below VWAP = support
  if (vwapDist >  0.3 && vwapDist <  2) { bearScore += 2; } // slightly above VWAP = resistance

  // Bollinger band position
  if (bbPos < 0.15) { bullScore += 2; } // near lower band
  if (bbPos > 0.85) { bearScore += 2; } // near upper band

  // Stochastic
  if (stochBullCross && curK < 40) { bullScore += 2; }
  if (stochBearCross && curK > 60) { bearScore += 2; }
  if (curK < 20) bullScore += 1;
  if (curK > 80) bearScore += 1;

  // EMA9 slope for momentum confirmation
  const ema9Slope = ema9[ema9.length - 1] - ema9[ema9.length - 3];
  if (ema9Slope > 0) bullScore += 0.5;
  if (ema9Slope < 0) bearScore += 0.5;

  const totalScore = bullScore + bearScore;

  // ── Signal ─────────────────────────────────────────────────────────────────
  let signal = 'NONE', reason = '', confidence = 0;
  const MIN_SCORE = 5;

  if (bullScore >= MIN_SCORE && bullScore > bearScore * 1.3) {
    signal = 'LONG';
    confidence = Math.min(90, Math.round((bullScore / totalScore) * 100));
    reason = `RSI=${curRSI.toFixed(1)} oversold | VWAP dist=${vwapDist.toFixed(2)}% | BB pos=${(bbPos*100).toFixed(0)}%`;
  } else if (bearScore >= MIN_SCORE && bearScore > bullScore * 1.3) {
    signal = 'SHORT';
    confidence = Math.min(90, Math.round((bearScore / totalScore) * 100));
    reason = `RSI=${curRSI.toFixed(1)} overbought | VWAP dist=${vwapDist.toFixed(2)}% | BB pos=${(bbPos*100).toFixed(0)}%`;
  }

  // ── Levels ─────────────────────────────────────────────────────────────────
  let stopLoss = null, takeProfit = null;
  if (signal === 'LONG') {
    stopLoss   = +(curPrice - cfg.atrMultSL * curATR).toFixed(4);
    takeProfit = +(curPrice + cfg.atrMultTP * curATR).toFixed(4);
  } else if (signal === 'SHORT') {
    stopLoss   = +(curPrice + cfg.atrMultSL * curATR).toFixed(4);
    takeProfit = +(curPrice - cfg.atrMultTP * curATR).toFixed(4);
  }

  return {
    signal,
    reason,
    confidence,
    price:     curPrice,
    atr:       +curATR.toFixed(4),
    stopLoss,
    takeProfit,
    indicators: {
      rsi:       +curRSI.toFixed(2),
      vwap:      +curVWAP.toFixed(4),
      vwapDist:  +vwapDist.toFixed(3),
      stochK:    +curK.toFixed(2),
      stochD:    +curD.toFixed(2),
      bbUpper:   +curBB.upper.toFixed(4),
      bbLower:   +curBB.lower.toFixed(4),
      bbPos:     +bbPos.toFixed(3)
    }
  };
}

module.exports = { analyze, DEFAULTS, name: 'Scalping' };
