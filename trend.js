'use strict';
const { ema, adx, atr, macd, bollingerBands, last, crossOver, crossUnder } = require('./indicators');

/**
 * Trend Following Strategy
 *
 * Entry logic:
 *   LONG  when: fast EMA crosses above slow EMA + ADX > threshold + price > 200 EMA
 *   SHORT when: fast EMA crosses below slow EMA + ADX > threshold + price < 200 EMA
 *
 * Confirmation: MACD histogram direction matches signal
 *
 * Exit logic:
 *   Stop-loss: ATR-based (1.5× ATR below entry for long)
 *   Take-profit: 2× stop distance (1:2 risk/reward minimum)
 *   Trailing stop activates after 1× ATR profit
 */

const DEFAULTS = {
  fastEMA:      9,
  slowEMA:      21,
  trendEMA:     200,
  adxPeriod:    14,
  adxThreshold: 25,
  atrPeriod:    14,
  atrMultSL:    1.5,   // stop-loss distance in ATR units
  atrMultTP:    3.0,   // take-profit distance
  minBars:      210    // need at least this many candles
};

function analyze(candles, params = {}) {
  const cfg = { ...DEFAULTS, ...params };

  if (candles.length < cfg.minBars) {
    return { signal: 'NONE', reason: 'insufficient_data', confidence: 0 };
  }

  const closes = candles.map(c => c.close);
  const fastEmaVals  = ema(closes, cfg.fastEMA);
  const slowEmaVals  = ema(closes, cfg.slowEMA);
  const trendEmaVals = ema(closes, cfg.trendEMA);
  const adxResult    = adx(candles, cfg.adxPeriod);
  const atrVals      = atr(candles, cfg.atrPeriod);
  const macdResult   = macd(closes);
  const bbands       = bollingerBands(closes, 20, 2);

  const currentPrice  = last(closes);
  const currentATR    = last(atrVals);
  const currentADX    = last(adxResult.adx);
  const currentTrend  = last(trendEmaVals);
  const currentBB     = last(bbands);

  // Alignment score for confidence calculation
  let bullishPoints = 0, bearishPoints = 0;

  // 1. EMA crossover (primary signal)
  const bullCross = crossOver(fastEmaVals, slowEmaVals);
  const bearCross = crossUnder(fastEmaVals, slowEmaVals);

  // 2. Trend filter — price vs 200 EMA
  const aboveTrend = currentPrice > currentTrend;
  const belowTrend = currentPrice < currentTrend;
  if (aboveTrend) bullishPoints += 2;
  if (belowTrend) bearishPoints += 2;

  // 3. ADX momentum filter
  const strongTrend = currentADX > cfg.adxThreshold;
  const diPlus  = last(adxResult.diPlus);
  const diMinus = last(adxResult.diMinus);
  if (diPlus  > diMinus) bullishPoints += 1;
  if (diMinus > diPlus)  bearishPoints += 1;

  // 4. MACD histogram direction
  const hist    = last(macdResult.histogram);
  const prevHist = macdResult.histogram[macdResult.histogram.length - 2];
  if (hist > 0 && hist > prevHist) bullishPoints += 1;
  if (hist < 0 && hist < prevHist) bearishPoints += 1;

  // 5. Bollinger band position
  if (currentPrice > currentBB.middle) bullishPoints += 0.5;
  if (currentPrice < currentBB.middle) bearishPoints += 0.5;

  // 6. Fast EMA slope (not just cross)
  const fastSlope = fastEmaVals[fastEmaVals.length - 1] - fastEmaVals[fastEmaVals.length - 4];
  if (fastSlope > 0) bullishPoints += 0.5;
  if (fastSlope < 0) bearishPoints += 0.5;

  const totalPoints = bullishPoints + bearishPoints;

  // ── Signal decision ────────────────────────────────────────────────────────
  let signal = 'NONE';
  let reason = '';
  let confidence = 0;

  if (!strongTrend) {
    return { signal: 'NONE', reason: 'adx_too_low', adx: currentADX.toFixed(1), confidence: 0 };
  }

  if (bullCross && aboveTrend) {
    signal = 'LONG';
    confidence = Math.min(95, Math.round((bullishPoints / totalPoints) * 100));
    reason = `EMA${cfg.fastEMA}/${cfg.slowEMA} bullish cross | ADX=${currentADX.toFixed(1)} | above 200EMA`;
  } else if (bearCross && belowTrend) {
    signal = 'SHORT';
    confidence = Math.min(95, Math.round((bearishPoints / totalPoints) * 100));
    reason = `EMA${cfg.fastEMA}/${cfg.slowEMA} bearish cross | ADX=${currentADX.toFixed(1)} | below 200EMA`;
  } else if (bullishPoints > bearishPoints * 1.5 && aboveTrend && strongTrend) {
    // Strong alignment without fresh cross (continuation)
    signal = 'LONG_CONTINUATION';
    confidence = Math.min(75, Math.round((bullishPoints / totalPoints) * 90));
    reason = `Trend continuation bullish | ADX=${currentADX.toFixed(1)}`;
  } else if (bearishPoints > bullishPoints * 1.5 && belowTrend && strongTrend) {
    signal = 'SHORT_CONTINUATION';
    confidence = Math.min(75, Math.round((bearishPoints / totalPoints) * 90));
    reason = `Trend continuation bearish | ADX=${currentADX.toFixed(1)}`;
  }

  // ── Stop / TP levels ───────────────────────────────────────────────────────
  let stopLoss = null, takeProfit = null;
  if (signal.includes('LONG')) {
    stopLoss   = +(currentPrice - cfg.atrMultSL * currentATR).toFixed(4);
    takeProfit = +(currentPrice + cfg.atrMultTP * currentATR).toFixed(4);
  } else if (signal.includes('SHORT')) {
    stopLoss   = +(currentPrice + cfg.atrMultSL * currentATR).toFixed(4);
    takeProfit = +(currentPrice - cfg.atrMultTP * currentATR).toFixed(4);
  }

  return {
    signal,
    reason,
    confidence,
    price:      currentPrice,
    atr:        +currentATR.toFixed(4),
    adx:        +currentADX.toFixed(2),
    stopLoss,
    takeProfit,
    indicators: {
      fastEMA:   +last(fastEmaVals).toFixed(4),
      slowEMA:   +last(slowEmaVals).toFixed(4),
      trendEMA:  +currentTrend.toFixed(4),
      diPlus:    +diPlus.toFixed(2),
      diMinus:   +diMinus.toFixed(2),
      macdHist:  +hist.toFixed(4),
      bbUpper:   +currentBB.upper.toFixed(4),
      bbLower:   +currentBB.lower.toFixed(4)
    }
  };
}

module.exports = { analyze, DEFAULTS, name: 'TrendFollowing' };
