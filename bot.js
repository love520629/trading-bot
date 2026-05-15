const axios = require("axios");
const crypto = require("crypto");

// ============================================================
// 設定區 - 填入你的 API Key
// ============================================================
const CONFIG = {
  bitopro: {
    apiKey: process.env.BITOPRO_API_KEY || "",
    secretKey: process.env.BITOPRO_SECRET_KEY || "",
    email: process.env.BITOPRO_EMAIL || "",
    baseUrl: "https://api.bitopro.com/v3",
    pair: "btc_twd",
    enabled: true,
  },
  bitget: {
    apiKey: process.env.BITGET_API_KEY || "",
    secretKey: process.env.BITGET_SECRET_KEY || "",
    passphrase: process.env.BITGET_PASSPHRASE || "",
    baseUrl: "https://api.bitget.com",
    symbol: "BTCUSDT",
    marginCoin: "USDT",
    enabled: true,
  },
  strategies: {
    grid: {
      enabled: true,
      upperPrice: 0,       // 自動計算 (當前價 +5%)
      lowerPrice: 0,       // 自動計算 (當前價 -5%)
      gridCount: 5,
      totalAmount: 1000,   // TWD/USDT 總資金
    },
    dca: {
      enabled: true,
      intervalMinutes: 60, // 每60分鐘定投
      amount: 100,         // 每次定投金額
      lastBuyTime: 0,
    },
    rsi: {
      enabled: true,
      period: 14,
      oversoldLevel: 30,   // RSI < 30 買入
      overboughtLevel: 70, // RSI > 70 賣出
      amount: 200,
    },
    trend: {
      enabled: true,
      fastMA: 7,
      slowMA: 25,
      amount: 200,
      lastSignal: null,
    },
  },
  risk: {
    maxDrawdown: 0.05,     // 最大虧損 5% 停止
    stopLoss: 0.03,        // 單筆止損 3%
    takeProfit: 0.06,      // 單筆止盈 6%
  },
};

// ============================================================
// 工具函數
// ============================================================
function log(msg, level = "INFO") {
  const time = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei" });
  console.log(`[${time}] [${level}] ${msg}`);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// 計算 RSI
function calcRSI(prices, period = 14) {
  if (prices.length < period + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = prices.length - period; i < prices.length; i++) {
    const diff = prices[i] - prices[i - 1];
    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

// 計算移動平均
function calcMA(prices, period) {
  if (prices.length < period) return prices[prices.length - 1];
  const slice = prices.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

// ============================================================
// BitoPro API
// ============================================================
class BitoPro {
  constructor(cfg) {
    this.cfg = cfg;
  }

  _sign(params) {
    const payload = Buffer.from(JSON.stringify(params)).toString("base64");
    const sig = crypto.createHmac("sha384", this.cfg.secretKey)
      .update(payload).digest("hex");
    return { payload, sig };
  }

  async getPrice() {
    try {
      const r = await axios.get(`${this.cfg.baseUrl}/tickers/${this.cfg.pair}`);
      return parseFloat(r.data.data.lastPrice);
    } catch (e) {
      log(`BitoPro getPrice error: ${e.message}`, "ERROR");
      return null;
    }
  }

  async getKlines(limit = 50) {
    try {
      const r = await axios.get(
        `${this.cfg.baseUrl}/trading-history/${this.cfg.pair}`,
        { params: { resolution: "1h", limit } }
      );
      return r.data.data.map(k => parseFloat(k.close));
    } catch (e) {
      log(`BitoPro getKlines error: ${e.message}`, "ERROR");
      return [];
    }
  }

  async getBalance() {
    try {
      const params = { identity: this.cfg.email, nonce: Date.now() };
      const { payload, sig } = this._sign(params);
      const r = await axios.get(`${this.cfg.baseUrl}/accounts/balance`, {
        headers: {
          "X-BITOPRO-APIKEY": this.cfg.apiKey,
          "X-BITOPRO-PAYLOAD": payload,
          "X-BITOPRO-SIGNATURE": sig,
        }
      });
      return r.data.data;
    } catch (e) {
      log(`BitoPro getBalance error: ${e.message}`, "ERROR");
      return null;
    }
  }

  async placeOrder(action, price, amount) {
    try {
      const params = {
        action: action.toUpperCase(), // BUY / SELL
        amount: amount.toString(),
        price: price.toString(),
        timestamp: Date.now(),
        type: "LIMIT",
      };
      const { payload, sig } = this._sign(params);
      const r = await axios.post(
        `${this.cfg.baseUrl}/orders/${this.cfg.pair}`,
        params,
        {
          headers: {
            "X-BITOPRO-APIKEY": this.cfg.apiKey,
            "X-BITOPRO-PAYLOAD": payload,
            "X-BITOPRO-SIGNATURE": sig,
          }
        }
      );
      log(`BitoPro ${action} 成功: price=${price} amount=${amount} orderId=${r.data.orderId}`);
      return r.data;
    } catch (e) {
      log(`BitoPro placeOrder error: ${e.message}`, "ERROR");
      return null;
    }
  }
}

// ============================================================
// Bitget API
// ============================================================
class Bitget {
  constructor(cfg) {
    this.cfg = cfg;
  }

  _sign(timestamp, method, path, body = "") {
    const msg = timestamp + method.toUpperCase() + path + body;
    return crypto.createHmac("sha256", this.cfg.secretKey)
      .update(msg).digest("base64");
  }

  _headers(method, path, body = "") {
    const ts = Date.now().toString();
    return {
      "ACCESS-KEY": this.cfg.apiKey,
      "ACCESS-SIGN": this._sign(ts, method, path, body),
      "ACCESS-TIMESTAMP": ts,
      "ACCESS-PASSPHRASE": this.cfg.passphrase,
      "Content-Type": "application/json",
      "locale": "zh-TW",
    };
  }

  async getPrice() {
    try {
      const path = `/api/mix/v1/market/ticker?symbol=${this.cfg.symbol}_UMCBL`;
      const r = await axios.get(`${this.cfg.baseUrl}${path}`);
      return parseFloat(r.data.data.last);
    } catch (e) {
      log(`Bitget getPrice error: ${e.message}`, "ERROR");
      return null;
    }
  }

  async getKlines(limit = 50) {
    try {
      const end = Date.now();
      const start = end - limit * 3600000;
      const path = `/api/mix/v1/market/candles?symbol=${this.cfg.symbol}_UMCBL&granularity=3600&startTime=${start}&endTime=${end}`;
      const r = await axios.get(`${this.cfg.baseUrl}${path}`);
      return r.data.data.map(k => parseFloat(k[4])); // close
    } catch (e) {
      log(`Bitget getKlines error: ${e.message}`, "ERROR");
      return [];
    }
  }

  async getBalance() {
    try {
      const path = `/api/mix/v1/account/accounts?productType=umcbl`;
      const r = await axios.get(`${this.cfg.baseUrl}${path}`, {
        headers: this._headers("GET", path),
      });
      return r.data.data;
    } catch (e) {
      log(`Bitget getBalance error: ${e.message}`, "ERROR");
      return null;
    }
  }

  async placeOrder(side, price, size) {
    try {
      const path = `/api/mix/v1/order/placeOrder`;
      const body = JSON.stringify({
        symbol: `${this.cfg.symbol}_UMCBL`,
        marginCoin: this.cfg.marginCoin,
        size: size.toString(),
        price: price.toString(),
        side, // open_long / open_short / close_long / close_short
        orderType: "limit",
        timeInForceValue: "normal",
      });
      const r = await axios.post(`${this.cfg.baseUrl}${path}`, body, {
        headers: this._headers("POST", path, body),
      });
      log(`Bitget ${side} 成功: price=${price} size=${size} orderId=${r.data.data.orderId}`);
      return r.data;
    } catch (e) {
      log(`Bitget placeOrder error: ${e.message}`, "ERROR");
      return null;
    }
  }
}

// ============================================================
// 策略引擎
// ============================================================
class StrategyEngine {
  constructor(exchange, exchangeName) {
    this.ex = exchange;
    this.name = exchangeName;
    this.priceHistory = [];
    this.gridOrders = [];
    this.cfg = CONFIG.strategies;
  }

  async fetchAndUpdatePrice() {
    const price = await this.ex.getPrice();
    if (price) {
      this.priceHistory.push(price);
      if (this.priceHistory.length > 100) this.priceHistory.shift();
    }
    return price;
  }

  // 策略1: 網格交易
  async runGrid(price) {
    if (!this.cfg.grid.enabled) return;
    const g = this.cfg.grid;

    // 初始化網格
    if (g.upperPrice === 0) {
      g.upperPrice = price * 1.05;
      g.lowerPrice = price * 0.95;
      const step = (g.upperPrice - g.lowerPrice) / g.gridCount;
      const amtPerGrid = g.totalAmount / g.gridCount;

      log(`[${this.name}] 網格初始化: ${g.lowerPrice.toFixed(0)} ~ ${g.upperPrice.toFixed(0)}, 共${g.gridCount}格`);

      for (let i = 1; i <= g.gridCount; i++) {
        const gridPrice = g.lowerPrice + step * i;
        const btcAmt = amtPerGrid / gridPrice;
        if (gridPrice < price) {
          // 低於現價 -> 掛買單
          await this.ex.placeOrder(
            this.name === "BitoPro" ? "BUY" : "open_long",
            gridPrice.toFixed(0), btcAmt.toFixed(6)
          );
        }
        this.gridOrders.push({ price: gridPrice, amount: btcAmt, filled: false });
        await sleep(300);
      }
    }
  }

  // 策略2: DCA 定投
  async runDCA(price) {
    if (!this.cfg.dca.enabled) return;
    const dca = this.cfg.dca;
    const now = Date.now();
    const elapsed = (now - dca.lastBuyTime) / 60000;

    if (elapsed >= dca.intervalMinutes) {
      const btcAmt = (dca.amount / price).toFixed(6);
      log(`[${this.name}] DCA 定投: ${dca.amount} @ ${price}`);
      await this.ex.placeOrder(
        this.name === "BitoPro" ? "BUY" : "open_long",
        price.toFixed(0), btcAmt
      );
      dca.lastBuyTime = now;
    }
  }

  // 策略3: RSI 超買超賣
  async runRSI(price) {
    if (!this.cfg.rsi.enabled) return;
    const rsiCfg = this.cfg.rsi;
    const klines = await this.ex.getKlines(rsiCfg.period + 5);
    if (klines.length < rsiCfg.period) return;

    const rsi = calcRSI(klines, rsiCfg.period);
    log(`[${this.name}] RSI(${rsiCfg.period}) = ${rsi.toFixed(2)}`);

    const btcAmt = (rsiCfg.amount / price).toFixed(6);

    if (rsi < rsiCfg.oversoldLevel) {
      log(`[${this.name}] RSI 超賣 (${rsi.toFixed(1)}) -> 買入`);
      await this.ex.placeOrder(
        this.name === "BitoPro" ? "BUY" : "open_long",
        price.toFixed(0), btcAmt
      );
    } else if (rsi > rsiCfg.overboughtLevel) {
      log(`[${this.name}] RSI 超買 (${rsi.toFixed(1)}) -> 賣出`);
      await this.ex.placeOrder(
        this.name === "BitoPro" ? "SELL" : "close_long",
        price.toFixed(0), btcAmt
      );
    }
  }

  // 策略4: 趨勢追蹤 (MA交叉)
  async runTrend(price) {
    if (!this.cfg.trend.enabled) return;
    const t = this.cfg.trend;
    const klines = await this.ex.getKlines(t.slowMA + 5);
    if (klines.length < t.slowMA) return;

    const fastMA = calcMA(klines, t.fastMA);
    const slowMA = calcMA(klines, t.slowMA);
    const signal = fastMA > slowMA ? "bull" : "bear";

    log(`[${this.name}] MA${t.fastMA}=${fastMA.toFixed(0)} MA${t.slowMA}=${slowMA.toFixed(0)} -> ${signal}`);

    const btcAmt = (t.amount / price).toFixed(6);

    if (signal === "bull" && t.lastSignal !== "bull") {
      log(`[${this.name}] 趨勢翻多 -> 買入`);
      await this.ex.placeOrder(
        this.name === "BitoPro" ? "BUY" : "open_long",
        price.toFixed(0), btcAmt
      );
    } else if (signal === "bear" && t.lastSignal !== "bear") {
      log(`[${this.name}] 趨勢翻空 -> 賣出`);
      await this.ex.placeOrder(
        this.name === "BitoPro" ? "SELL" : "close_long",
        price.toFixed(0), btcAmt
      );
    }
    t.lastSignal = signal;
  }

  async run() {
    const price = await this.fetchAndUpdatePrice();
    if (!price) return;
    log(`[${this.name}] 當前價格: ${price}`);

    await this.runGrid(price);
    await this.runDCA(price);
    await this.runRSI(price);
    await this.runTrend(price);
  }
}

// ============================================================
// 主程式
// ============================================================
async function main() {
  log("🚀 自動交易機器人啟動");
  log(`策略: 網格 + DCA + RSI + 趨勢追蹤`);
  log(`平台: BitoPro (TWD) + Bitget (USDT合約)`);

  const bitopro = new BitoPro(CONFIG.bitopro);
  const bitget = new Bitget(CONFIG.bitget);

  const bpEngine = new StrategyEngine(bitopro, "BitoPro");
  const bgEngine = new StrategyEngine(bitget, "Bitget");

  // 每5分鐘執行一次
  const INTERVAL = 5 * 60 * 1000;

  while (true) {
    try {
      log("========== 執行週期開始 ==========");
      if (CONFIG.bitopro.enabled && CONFIG.bitopro.apiKey) {
        await bpEngine.run();
      }
      if (CONFIG.bitget.enabled && CONFIG.bitget.apiKey) {
        await bgEngine.run();
      }
      log(`========== 等待 ${INTERVAL / 60000} 分鐘 ==========\n`);
    } catch (e) {
      log(`主迴圈錯誤: ${e.message}`, "ERROR");
    }
    await sleep(INTERVAL);
  }
}

main();
