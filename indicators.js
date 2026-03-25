'use strict';

// ─── Moving Averages ──────────────────────────────────────────────────────────

function ema(values, period) {
  if (values.length < period) return [];
  const k = 2 / (period + 1);
  const result = [];
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  result.push(prev);
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    result.push(prev);
  }
  return result;
}

function sma(values, period) {
  const result = [];
  for (let i = period - 1; i < values.length; i++) {
    result.push(values.slice(i - period + 1, i + 1).reduce((a, b) => a + b, 0) / period);
  }
  return result;
}

function vwap(candles) {
  // Rolling VWAP from start of provided candles
  let cumTPV = 0, cumVol = 0;
  return candles.map(c => {
    const tp = (c.high + c.low + c.close) / 3;
    cumTPV += tp * c.volume;
    cumVol += c.volume;
    return cumVol > 0 ? cumTPV / cumVol : c.close;
  });
}

// ─── RSI ──────────────────────────────────────────────────────────────────────

function rsi(closes, period = 14) {
  if (closes.length < period + 1) return [];
  const gains = [], losses = [];
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    gains.push(diff > 0 ? diff : 0);
    losses.push(diff < 0 ? -diff : 0);
  }
  const result = [];
  let avgGain = gains.slice(0, period).reduce((a, b) => a + b) / period;
  let avgLoss = losses.slice(0, period).reduce((a, b) => a + b) / period;
  result.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
  for (let i = period; i < gains.length; i++) {
    avgGain = (avgGain * (period - 1) + gains[i]) / period;
    avgLoss = (avgLoss * (period - 1) + losses[i]) / period;
    result.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
  }
  return result;
}

// ─── MACD ─────────────────────────────────────────────────────────────────────

function macd(closes, fast = 12, slow = 26, signal = 9) {
  const emaFast = ema(closes, fast);
  const emaSlow = ema(closes, slow);
  const offset = slow - fast;
  const macdLine = emaFast.slice(offset).map((v, i) => v - emaSlow[i]);
  const signalLine = ema(macdLine, signal);
  const histogram = signalLine.map((v, i) => macdLine[i + (macdLine.length - signalLine.length)] - v);
  return { macdLine, signalLine, histogram };
}

// ─── Bollinger Bands ──────────────────────────────────────────────────────────

function bollingerBands(closes, period = 20, multiplier = 2) {
  const result = [];
  for (let i = period - 1; i < closes.length; i++) {
    const slice = closes.slice(i - period + 1, i + 1);
    const mean = slice.reduce((a, b) => a + b) / period;
    const std = Math.sqrt(slice.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / period);
    result.push({ upper: mean + multiplier * std, middle: mean, lower: mean - multiplier * std, std });
  }
  return result;
}

// ─── ATR (Average True Range) ─────────────────────────────────────────────────

function atr(candles, period = 14) {
  const trueRanges = [];
  for (let i = 1; i < candles.length; i++) {
    const hl = candles[i].high - candles[i].low;
    const hc = Math.abs(candles[i].high - candles[i - 1].close);
    const lc = Math.abs(candles[i].low  - candles[i - 1].close);
    trueRanges.push(Math.max(hl, hc, lc));
  }
  const result = [];
  let prev = trueRanges.slice(0, period).reduce((a, b) => a + b) / period;
  result.push(prev);
  for (let i = period; i < trueRanges.length; i++) {
    prev = (prev * (period - 1) + trueRanges[i]) / period;
    result.push(prev);
  }
  return result;
}

// ─── ADX ──────────────────────────────────────────────────────────────────────

function adx(candles, period = 14) {
  if (candles.length < period * 2) return [];
  const dmPlus = [], dmMinus = [], tr = [];
  for (let i = 1; i < candles.length; i++) {
    const upMove   = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    dmPlus.push(upMove   > downMove && upMove   > 0 ? upMove   : 0);
    dmMinus.push(downMove > upMove  && downMove > 0 ? downMove : 0);
    tr.push(Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low  - candles[i - 1].close)
    ));
  }
  // Wilder smoothing
  function wilderSmooth(arr, p) {
    const out = [arr.slice(0, p).reduce((a, b) => a + b)];
    for (let i = p; i < arr.length; i++) out.push(out[out.length - 1] - out[out.length - 1] / p + arr[i]);
    return out;
  }
  const sTR  = wilderSmooth(tr, period);
  const sDMP = wilderSmooth(dmPlus, period);
  const sDMN = wilderSmooth(dmMinus, period);
  const dx = sTR.map((v, i) => {
    const diP = 100 * sDMP[i] / v;
    const diN = 100 * sDMN[i] / v;
    const sum = diP + diN;
    return sum === 0 ? 0 : 100 * Math.abs(diP - diN) / sum;
  });
  const adxLine = ema(dx, period);
  const diPlus  = sTR.map((v, i) => 100 * sDMP[i] / v);
  const diMinus = sTR.map((v, i) => 100 * sDMN[i] / v);
  return { adx: adxLine, diPlus, diMinus };
}

// ─── Stochastic ───────────────────────────────────────────────────────────────

function stochastic(candles, period = 14, smoothK = 3, smoothD = 3) {
  const rawK = [];
  for (let i = period - 1; i < candles.length; i++) {
    const slice = candles.slice(i - period + 1, i + 1);
    const low  = Math.min(...slice.map(c => c.low));
    const high = Math.max(...slice.map(c => c.high));
    rawK.push(high === low ? 50 : 100 * (candles[i].close - low) / (high - low));
  }
  const k = sma(rawK, smoothK);
  const d = sma(k, smoothD);
  return { k, d };
}

// ─── Pivot Points ─────────────────────────────────────────────────────────────

function pivots(candle) {
  const pp = (candle.high + candle.low + candle.close) / 3;
  return {
    pp,
    r1: 2 * pp - candle.low,
    r2: pp + (candle.high - candle.low),
    r3: candle.high + 2 * (pp - candle.low),
    s1: 2 * pp - candle.high,
    s2: pp - (candle.high - candle.low),
    s3: candle.low  - 2 * (candle.high - pp)
  };
}

// ─── Utility ──────────────────────────────────────────────────────────────────

/** Get last N values of an array */
function last(arr, n = 1) {
  return n === 1 ? arr[arr.length - 1] : arr.slice(-n);
}

/** Detect crossover: prev[a] < prev[b], now[a] > now[b] */
function crossOver(seriesA, seriesB) {
  const len = Math.min(seriesA.length, seriesB.length);
  if (len < 2) return false;
  return seriesA[len - 2] < seriesB[len - 2] && seriesA[len - 1] > seriesB[len - 1];
}

function crossUnder(seriesA, seriesB) {
  const len = Math.min(seriesA.length, seriesB.length);
  if (len < 2) return false;
  return seriesA[len - 2] > seriesB[len - 2] && seriesA[len - 1] < seriesB[len - 1];
}

module.exports = { ema, sma, vwap, rsi, macd, bollingerBands, atr, adx, stochastic, pivots, last, crossOver, crossUnder };
