# ByBit AI Futures Trading Bot

Production-grade automated futures trading bot with:
- **3 strategies**: Trend Following (EMA+ADX), Scalping (RSI+VWAP), AI Pattern Recognition
- **Real ByBit API**: live OHLCV data, WebSocket price streams
- **ATR-based dynamic position sizing** — risk exactly X% per trade regardless of volatility
- **Paper trading engine** — real prices, simulated fills, zero risk
- **Full backtester** — 1 year of real historical data, no lookahead bias
- **Live dashboard** — equity curve, trades, signals, risk metrics

---

## Quick Start

### 1. Install
```bash
git clone <this-repo>
cd bybit-bot
npm install
```

### 2. Configure
```bash
cp .env.example .env
```
Edit `.env` — fill in your ByBit API keys.

### 3. Get testnet API keys
1. Go to https://testnet.bybit.com
2. Register / log in
3. Go to **API Management** → Create API key
4. Enable **Read** + **Trade** permissions for **Derivatives**
5. Add your IP to the whitelist (recommended)
6. Copy **API Key** and **Secret** to `.env`

### 4. Get testnet funds
On testnet.bybit.com → **Assets** → **Testnet Faucet** → Request USDT

### 5. Run
```bash
npm start
```
Open http://localhost:3000

---

## Architecture

```
bybit-bot/
├── src/
│   ├── server.js           # Express + WebSocket server
│   ├── backtester.js       # Walk-forward backtesting engine
│   ├── paper-trader.js     # Real-price paper trading engine
│   ├── data/
│   │   └── bybit-client.js # ByBit REST API + WebSocket client
│   ├── strategies/
│   │   ├── trend.js        # EMA crossover + ADX trend strategy
│   │   ├── scalp.js        # RSI + VWAP + Stochastic scalping
│   │   └── ai-pattern.js   # Candlestick pattern + confluence AI
│   ├── risk/
│   │   └── risk-manager.js # Position sizing + portfolio risk
│   └── utils/
│       └── indicators.js   # Pure JS technical indicators
└── public/
    └── index.html          # Trading dashboard UI
```

---

## Strategy Details

### Trend Following
- **Entry**: Fast EMA (9) crosses above/below Slow EMA (21)
- **Filter**: ADX > 25 (confirms strong trend), price above/below 200 EMA
- **Confirmation**: MACD histogram direction match
- **Exit**: ATR-based stop loss (1.5×), take profit (3×)

### Scalping
- **Entry**: RSI oversold (<35) or overbought (>65) + VWAP proximity
- **Confirmation**: Stochastic K/D crossover in same direction
- **Filter**: Bollinger Band position (near lower = long, near upper = short)
- **Exit**: Tight ATR stop (1×), TP at 1.8×

### AI Pattern Recognition
- **Candlestick patterns**: Engulfing, Hammer, Shooting Star, Three Soldiers/Crows, Piercing Line, Dark Cloud
- **Volume confirmation**: Spike detection (1.5× avg volume)
- **Regime detection**: Trend vs. ranging market classification
- **Support/Resistance**: Swing high/low proximity scoring
- **Signal merging**: All sub-signals scored and weighted; fires only when confluence > 62%

### Signal Merging
When multiple strategies agree on direction, confidence is boosted (+8% for multi-strategy agreement). Conflicting signals are resolved by confidence-weighted voting; if no clear winner, no trade is taken.

---

## Risk Management

### Position Sizing (ATR-based)
```
riskDollars = capital × riskPerTrade%
stopDistance = |entryPrice - stopLoss|
rawQty = riskDollars / stopDistance
```
- High confidence signals (>70%) get up to 1.5× base risk
- High volatility periods (ATR > 3% of price) reduce size automatically
- Position never exceeds `maxPerSymbol%` of portfolio

### Circuit Breakers
- **Max drawdown**: Bot halts trading if drawdown exceeds threshold
- **Max positions**: Never opens more than N concurrent positions
- **Min confidence**: Ignores signals below confidence threshold
- **Conflict resolution**: Doesn't trade when strategies disagree without clear winner

---

## Going Live (Do This Last)

> ⚠ Only do this after 2+ weeks of profitable paper trading

1. Change `BYBIT_ENV=mainnet` in `.env`
2. Change `TRADING_MODE=live` in `.env`
3. Create a **mainnet** API key with Trade permissions
4. Set `INITIAL_CAPITAL` to the actual USDT in your account
5. Start with `RISK_PER_TRADE=0.5` (half a percent) until comfortable
6. Set `MAX_LEVERAGE=3` initially

---

## Extending the Bot

### Add a new strategy
```js
// src/strategies/my-strategy.js
module.exports = {
  name: 'MyStrategy',
  analyze(candles, params = {}) {
    // ... your logic ...
    return {
      signal:     'LONG' | 'SHORT' | 'NONE',
      confidence: 0-100,
      reason:     'string',
      stopLoss:   price,
      takeProfit: price,
      atr:        value
    };
  }
};
```
Then register it in `paper-trader.js` and `backtester.js`.

---

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | /api/health | Health check |
| POST | /api/backtest | Run backtest with config body |
| POST | /api/trader/start | Start paper trader |
| POST | /api/trader/stop | Stop paper trader |
| GET | /api/trader/snapshot | Current state + trades |
| GET | /api/klines?symbol=&interval=&limit= | Live OHLCV candles |
| GET | /api/ticker/:symbol | Live ticker |

WebSocket: connect to `ws://localhost:3000` — receives real-time events:
`snapshot`, `tick`, `price`, `log`, `signal`, `trade_opened`, `trade_closed`, `backtest_result`

---

## Disclaimer

This software is for educational and research purposes. Cryptocurrency futures trading involves significant risk of loss. Never trade with money you cannot afford to lose. Past backtest performance does not guarantee future results. Always paper trade first.
