'use strict';

const DEFAULT_FUTURES = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'BNBUSDT',
  'DOGEUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'ADAUSDT',
  'LTCUSDT',
  'MATICUSDT',
  'TONUSDT',
  'DOTUSDT',
  'TRXUSDT',
  'ATOMUSDT'
];

const LOT_SIZES = {
  BTCUSDT: 0.001,
  ETHUSDT: 0.01,
  SOLUSDT: 0.1,
  XRPUSDT: 1,
  BNBUSDT: 0.01,
  DOGEUSDT: 1,
  AVAXUSDT: 0.1,
  LINKUSDT: 0.1,
  ADAUSDT: 1,
  LTCUSDT: 0.01,
  MATICUSDT: 1,
  TONUSDT: 0.1,
  DOTUSDT: 0.1,
  TRXUSDT: 1,
  ATOMUSDT: 0.1
};

function parseSymbols(rawSymbols) {
  if (Array.isArray(rawSymbols)) {
    return rawSymbols.map(String).map(s => s.trim().toUpperCase()).filter(Boolean);
  }

  if (typeof rawSymbols === 'string' && rawSymbols.trim()) {
    return rawSymbols.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  }

  return [...DEFAULT_FUTURES];
}

module.exports = {
  DEFAULT_FUTURES,
  LOT_SIZES,
  parseSymbols
};
