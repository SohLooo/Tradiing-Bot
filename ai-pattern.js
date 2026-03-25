'use strict';
const { ema, rsi, macd, bollingerBands, atr, adx, stochastic, last, crossOver, crossUnder } = require('./indicators');

/**
 * AI / Pattern Recognition Strategy
 *
 * This strategy mimics what a trained ML model would score by combining:
 *   1. Candlestick pattern detection (engulfing, doji, hammer, shooting star)
 *   2. Multi-timeframe EMA alignment scoring
 *   3. Volume anomaly detection (volume spike = institutional interest)
 *   4. Regime detection (trending vs ranging) to switch sub-logic
 *   5. Support/resistance proximity via recent swing high/lows
 *
 * Produces a normalized confidence score 0-100.
 * Only signals when confluence score > threshold (default 65).
 */

const DEFAULTS = {
  confluenceThreshold: 62,
  atrPeriod:    14,
  atrMultSL:    1.2,
  atrMultTP:    2.5,
  lookbackSwing: 20,   // bars to look for swing highs/lows
  volumeSpikeMult: 1.5, // volume must be this × avg to confirm
  minBars: 50
};

// ─── Candlestick Patterns ─────────────────────────────────────────────────────

function detectPatterns(candles) {
  const patterns = [];
  const n = candles.length;
  if (n < 3) return patterns;

  const c0 = candles[n - 1]; // current
  const c1 = candles[n - 2]; // previous
  const c2 = candles[n - 3];

  const body0 = Math.abs(c0.close - c0.open);
  const body1 = Math.abs(c1.close - c1.open);
  const range0 = c0.high - c0.low;
  const range1 = c1.high - c1.low;
  const avgBody = (body0 + body1 + Math.abs(c2.close - c2.open)) / 3;

  // Bullish engulfing
  if (c1.close < c1.open && c0.close > c0.open &&
      c0.open  < c1.close && c0.close > c1.open &&
      body0 > body1 * 1.1) {
    patterns.push({ name: 'bullish_engulfing', direction: 'bull', strength: 3 });
  }

  // Bearish engulfing
  if (c1.close > c1.open && c0.close < c0.open &&
      c0.open  > c1.close && c0.close < c1.open &&
      body0 > body1 * 1.1) {
    patterns.push({ name: 'bearish_engulfing', direction: 'bear', strength: 3 });
  }

  // Hammer (bullish reversal at bottom)
  const lowerWick0 = Math.min(c0.open, c0.close) - c0.low;
  const upperWick0 = c0.high - Math.max(c0.open, c0.close);
  if (lowerWick0 > body0 * 2 && upperWick0 < body0 * 0.5 && range0 > 0) {
    patterns.push({ name: 'hammer', direction: 'bull', strength: 2 });
  }

  // Shooting star (bearish reversal at top)
  if (upperWick0 > body0 * 2 && lowerWick0 < body0 * 0.5 && range0 > 0) {
    patterns.push({ name: 'shooting_star', direction: 'bear', strength: 2 });
  }

  // Doji (indecision — weight depends on context)
  if (body0 < avgBody * 0.1 && range0 > 0) {
    patterns.push({ name: 'doji', direction: 'neutral', strength: 1 });
  }

  // Bullish piercing line
  if (c1.close < c1.open && c0.close > c0.open &&
      c0.open < c1.close && c0.close > (c1.open + c1.close) / 2) {
    patterns.push({ name: 'piercing_line', direction: 'bull', strength: 2 });
  }

  // Dark cloud cover
  if (c1.close > c1.open && c0.close < c0.open &&
      c0.open > c1.close && c0.close < (c1.open + c1.close) / 2) {
    patterns.push({ name: 'dark_cloud', direction: 'bear', strength: 2 });
  }

  // Three white soldiers
  if (n >= 4 &&
      c2.close > c2.open && c1.close > c1.open && c0.close > c0.open &&
      c1.open  > c2.open  && c1.open  < c2.close &&
      c0.open  > c1.open  && c0.open  < c1.close &&
      body0 > avgBody * 0.8 && body1 > avgBody * 0.8) {
    patterns.push({ name: 'three_white_soldiers', direction: 'bull', strength: 4 });
  }

  // Three black crows
  if (n >= 4 &&
      c2.close < c2.open && c1.close < c1.open && c0.close < c0.open &&
      c1.open  < c2.open  && c1.open  > c2.close &&
      c0.open  < c1.open  && c0.open  > c1.close &&
      body0 > avgBody * 0.8 && body1 > avgBody * 0.8) {
    patterns.push({ name: 'three_black_crows', direction: 'bear', strength: 4 });
  }

  return patterns;
}

// ─── Swing High/Low Support/Resistance ────────────────────────────────────────

function getSwingLevels(candles, lookback) {
  const slice = candles.slice(-lookback - 2, -1);
  let swingHigh = -Infinity, swingLow = Infinity;
  for (const c of slice) {
    swingHigh = Math.max(swingHigh, c.high);
    swingLow  = Math.min(swingLow,  c.low);
  }
  return { swingHigh, swingLow };
}

// ─── Volume spike ─────────────────────────────────────────────────────────────

function volumeSpike(candles, lookback = 20, mult = 1.5) {
  const vols = candles.slice(-lookback - 1, -1).map(c => c.volume);
  const avgVol = vols.reduce((a, b) => a + b, 0) / vols.length;
  const curVol = candles[candles.length - 1].volume;
  return { spike: curVol > avgVol * mult, ratio: +(curVol / avgVol).toFixed(2), avgVol };
}

// ─── Market regime ────────────────────────────────────────────────────────────

function detectRegime(candles, period = 30) {
  const closes = candles.slice(-period).map(c => c.close);
  const max = Math.max(...closes), min = Math.min(...closes);
  const range = (max - min) / min * 100;
  // Simple regime: if range > 8% = trending, else ranging
  return { regime: range > 8 ? 'trending' : 'ranging', range: +range.toFixed(2) };
}

// ─── Main analysis ────────────────────────────────────────────────────────────

function analyze(candles, params = {}) {
  const cfg = { ...DEFAULTS, ...params };
  if (candles.length < cfg.minBars) {
    return { signal: 'NONE', reason: 'insufficient_data', confidence: 0 };
  }

  const closes = candles.map(c => c.close);
  const atrVals  = atr(candles, cfg.atrPeriod);
  const rsiVals  = rsi(closes, 14);
  const macdRes  = macd(closes);
  const adxRes   = adx(candles, 14);
  const stoch    = stochastic(candles, 14, 3, 3);
  const bb       = bollingerBands(closes, 20, 2);
  const ema20    = ema(closes, 20);
  const ema50    = ema(closes, 50);

  const curPrice = last(closes);
  const curATR   = last(atrVals);
  const curRSI   = last(rsiVals);
  const curADX   = adxRes.adx.length ? last(adxRes.adx) : 20;
  const curBB    = last(bb);
  const curStochK= stoch.k.length ? last(stoch.k) : 50;
  const curMACD  = macdRes.histogram.length ? last(macdRes.histogram) : 0;

  const patterns    = detectPatterns(candles);
  const { swingHigh, swingLow } = getSwingLevels(candles, cfg.lookbackSwing);
  const volData     = volumeSpike(candles, 20, cfg.volumeSpikeMult);
  const { regime }  = detectRegime(candles);

  // ── Confluence scoring ─────────────────────────────────────────────────────
  let bullScore = 0, bearScore = 0;

  // Candlestick patterns
  for (const p of patterns) {
    if (p.direction === 'bull') bullScore += p.strength;
    if (p.direction === 'bear') bearScore += p.strength;
  }

  // Volume confirmation
  if (volData.spike) {
    bullScore += curPrice > ema20[ema20.length - 1] ? 2 : 0;
    bearScore += curPrice < ema20[ema20.length - 1] ? 2 : 0;
  }

  // EMA alignment
  if (ema20.length && ema50.length) {
    const e20 = last(ema20), e50 = last(ema50);
    if (curPrice > e20 && e20 > e50) bullScore += 2;
    if (curPrice < e20 && e20 < e50) bearScore += 2;
  }

  // RSI zone
  if (curRSI < 40) bullScore += 1;
  if (curRSI > 60) bearScore += 1;
  if (curRSI < 30) bullScore += 1;
  if (curRSI > 70) bearScore += 1;

  // MACD histogram
  if (curMACD > 0) bullScore += 1;
  if (curMACD < 0) bearScore += 1;

  // Proximity to swing S/R (within 0.5% ATR)
  const swingProx = curATR * 0.5;
  if (Math.abs(curPrice - swingLow)  < swingProx) bullScore += 2; // near support
  if (Math.abs(curPrice - swingHigh) < swingProx) bearScore += 2; // near resistance

  // Bollinger band position
  const bbRange = curBB.upper - curBB.lower;
  if (bbRange > 0) {
    const bbPos = (curPrice - curBB.lower) / bbRange;
    if (bbPos < 0.15) bullScore += 1.5;
    if (bbPos > 0.85) bearScore += 1.5;
  }

  // Stochastic
  if (curStochK < 25) bullScore += 1;
  if (curStochK > 75) bearScore += 1;

  // Regime bonus — trust signals more in trending markets
  const regimeBonus = regime === 'trending' ? 1.2 : 1.0;
  bullScore *= regimeBonus;
  bearScore *= regimeBonus;

  const maxScore = Math.max(bullScore, bearScore);
  const totalScore = bullScore + bearScore;
  const rawConf = totalScore > 0 ? (maxScore / totalScore) * 100 : 0;

  // ── Signal ─────────────────────────────────────────────────────────────────
  let signal = 'NONE', reason = '', confidence = 0;

  if (rawConf >= cfg.confluenceThreshold && bullScore > bearScore) {
    signal = 'LONG';
    confidence = Math.min(95, Math.round(rawConf));
    const topPatterns = patterns.filter(p => p.direction === 'bull').map(p => p.name).join(', ') || 'indicators';
    reason = `Confluence=${confidence}% | ${topPatterns} | vol×${volData.ratio} | ${regime}`;
  } else if (rawConf >= cfg.confluenceThreshold && bearScore > bullScore) {
    signal = 'SHORT';
    confidence = Math.min(95, Math.round(rawConf));
    const topPatterns = patterns.filter(p => p.direction === 'bear').map(p => p.name).join(', ') || 'indicators';
    reason = `Confluence=${confidence}% | ${topPatterns} | vol×${volData.ratio} | ${regime}`;
  }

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
    price: curPrice,
    atr:   +curATR.toFixed(4),
    stopLoss,
    takeProfit,
    patterns: patterns.map(p => p.name),
    indicators: {
      rsi:        +curRSI.toFixed(2),
      adx:        +curADX.toFixed(2),
      macdHist:   +curMACD.toFixed(4),
      stochK:     +curStochK.toFixed(2),
      volumeRatio:+volData.ratio,
      regime,
      swingHigh:  +swingHigh.toFixed(4),
      swingLow:   +swingLow.toFixed(4)
    }
  };
}

module.exports = { analyze, DEFAULTS, detectPatterns, name: 'AIPattern' };
