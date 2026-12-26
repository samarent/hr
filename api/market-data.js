const SYMBOLS = [
  { symbol: "NVDA", name: "NVIDIA", color: "#76a64a" },
  { symbol: "PLTR", name: "Palantir", color: "#282e38" },
  { symbol: "SMCI", name: "Super Micro", color: "#377bd5" },
  { symbol: "TSLA", name: "Tesla", color: "#dc4a4a" }
];
const INDICES = ["SPY", "QQQ", "DIA"];

let newsCache = { expires: 0, value: [] };

function json(res, status, body) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "s-maxage=20, stale-while-revalidate=10");
  res.status(status).send(JSON.stringify(body));
}

async function finnhub(path, token) {
  const response = await fetch(`https://finnhub.io/api/v1/${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`);
  if (!response.ok) {
    throw new Error(`Finnhub returned HTTP ${response.status}`);
  }
  return response.json();
}

async function loadNews(token) {
  if (Date.now() < newsCache.expires) return newsCache.value;
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const results = await Promise.all(SYMBOLS.map(async ({ symbol }) => {
    const items = await finnhub(`company-news?symbol=${symbol}&from=${from}&to=${to}`, token);
    return items.map(item => ({ ...item, symbol }));
  }));
  newsCache = {
    expires: Date.now() + 5 * 60 * 1000,
    value: results.flat()
      .sort((a, b) => b.datetime - a.datetime)
      .slice(0, 12)
      .map(item => ({
        symbol: item.symbol,
        title: item.headline,
        source: `${item.source} · ${new Date(item.datetime * 1000).toLocaleString("ar-SA")}`,
        impact: "خبر",
        negative: false,
        url: item.url
      }))
  };
  return newsCache.value;
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return json(res, 405, { error: "Method not allowed" });
  }

  const token = process.env.FINNHUB_API_KEY;
  if (!token) return json(res, 503, { error: "FINNHUB_API_KEY is not configured in Vercel." });

  try {
    const now = Math.floor(Date.now() / 1000);
    const from = now - 3600;
    const warnings = [];
    let news = [];
    try {
      news = await loadNews(token);
    } catch (error) {
      warnings.push("News unavailable");
      console.error("Finnhub news request failed:", error);
    }
    const recentNewsSymbols = new Set(news.map(item => item.symbol));
    const stocks = await Promise.all(SYMBOLS.map(async ({ symbol, name, color }) => {
      const quote = await finnhub(`quote?symbol=${symbol}`, token);
      let candles = null;
      try {
        candles = await finnhub(`stock/candle?symbol=${symbol}&resolution=1&from=${from}&to=${now}`, token);
      } catch (error) {
        warnings.push(`Intraday candles unavailable for ${symbol}`);
        console.error(`Finnhub candle request failed for ${symbol}:`, error);
      }
      const volumes = candles?.s === "ok" ? candles.v || [] : [];
      const recentVolume = volumes.length ? volumes[volumes.length - 1] : 0;
      const referenceVolumes = volumes.slice(-21, -1).filter(value => value > 0);
      const averageVolume = referenceVolumes.length
        ? referenceVolumes.reduce((sum, value) => sum + value, 0) / referenceVolumes.length
        : 0;
      const volumeRatio = averageVolume ? Number((recentVolume / averageVolume).toFixed(2)) : 0;
      const hasQuote = Number.isFinite(quote.c) && quote.c > 0;
      const signal = volumeRatio >= 2 ? "volume" : quote.h > 0 && quote.c >= quote.h * 0.998 ? "breakout" : recentNewsSymbols.has(symbol) ? "news" : "watch";
      return {
        symbol, name, color,
        price: hasQuote ? quote.c : null,
        changePercent: Number.isFinite(quote.dp) ? quote.dp : 0,
        volume: volumes.length ? `${(volumes.reduce((sum, value) => sum + value, 0) / 1e6).toFixed(1)}M` : "—",
        volumeRatio,
        signal,
        sparkline: candles?.s === "ok" ? (candles.c || []).slice(-20) : []
      };
    }));
    const indices = Object.fromEntries(await Promise.all(INDICES.map(async symbol => {
      const quote = await finnhub(`quote?symbol=${symbol}`, token);
      return [symbol, { price: quote.c, changePercent: quote.dp }];
    })));

    const validStocks = stocks.filter(stock => stock.price !== null);
    const flowScore = validStocks.length
      ? Math.min(99, Math.round(validStocks.reduce((sum, stock) => sum + Math.min(stock.volumeRatio, 3), 0) / validStocks.length / 3 * 100))
      : 0;
    const totalVolume = validStocks.reduce((sum, stock) => sum + (Number.parseFloat(stock.volume) || 0), 0);

    return json(res, 200, {
      updatedAt: new Date().toISOString(),
      stocks: validStocks,
      news,
      indices,
      flowScore,
      totalVolume: `${totalVolume.toFixed(1)}M`,
      unusualVolumePercent: validStocks.length ? Math.round(validStocks.filter(stock => stock.volumeRatio >= 2).length / validStocks.length * 100) : 0,
      positiveStocksPercent: validStocks.length ? Math.round(validStocks.filter(stock => stock.changePercent > 0).length / validStocks.length * 100) : 0,
      warnings: [...new Set(warnings)]
    });
  } catch (error) {
    console.error("Finnhub market data request failed:", error);
    return json(res, 502, { error: error.message });
  }
};
