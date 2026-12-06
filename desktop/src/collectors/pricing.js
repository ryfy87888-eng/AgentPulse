'use strict';

/**
 * Unified official 2026 API pricing table ($ per 1,000,000 tokens)
 * + SemiAnalysis (2026.12) API Value / Plan Price reference benchmarks.
 */

function toLocalDateKey(input) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getRecentDateKeys(days, now = new Date()) {
  const keys = [];
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(base);
    d.setDate(base.getDate() - i);
    keys.push(toLocalDateKey(d));
  }
  return keys;
}

function normalizeModelPrice(modelName) {
  const m = String(modelName || '').toLowerCase();

  // Anthropic Claude official API rates
  if (m.includes('claude')) {
    if (m.includes('opus-5') || m.includes('opus 5')) {
      return { input: 4.0, cacheWrite5m: 5.0, cacheWrite1h: 8.0, cacheRead: 0.2, output: 20.0 };
    }
    if (m.includes('opus-4') || m.includes('opus 4') || m.includes('opus')) {
      return { input: 5.0, cacheWrite5m: 6.25, cacheWrite1h: 10.0, cacheRead: 0.5, output: 25.0 };
    }
    if (m.includes('sonnet-5') || m.includes('sonnet 5')) {
      return { input: 2.0, cacheWrite5m: 2.5, cacheWrite1h: 4.0, cacheRead: 0.1, output: 10.0 };
    }
    if (m.includes('haiku')) {
      return { input: 0.8, cacheWrite5m: 1.0, cacheWrite1h: 1.6, cacheRead: 0.08, output: 4.0 };
    }
    return { input: 3.0, cacheWrite5m: 3.75, cacheWrite1h: 6.0, cacheRead: 0.3, output: 15.0 };
  }

  // OpenAI / Codex official API rates (GPT-6.2 Sol: $2/$0.1/$10, GPT-6.2 Astra: $8/$0.4/$40)
  if (m.includes('gpt') || m.includes('codex') || m.includes('o1') || m.includes('o3') || m.includes('o4')) {
    if (m.includes('mini') || m.includes('nano') || m.includes('spark')) {
      return { input: 0.4, cacheWrite5m: 0.4, cacheWrite1h: 0.4, cacheRead: 0.1, output: 1.6 };
    }
    if (m.includes('astra') || m.includes('pro')) {
      return { input: 8.0, cacheWrite5m: 8.0, cacheWrite1h: 8.0, cacheRead: 0.4, output: 40.0 };
    }
    // GPT-6.2 Sol / 6.1 Sol / Terra efficient flagship tier
    return { input: 2.0, cacheWrite5m: 2.0, cacheWrite1h: 2.0, cacheRead: 0.1, output: 10.0 };
  }

  // Google Gemini official API rates (Gemini 4 Neon: $3/$0.15/$15, Hydrogen: $1.5/$0.075/$7.5)
  if (m.includes('gemini')) {
    if (m.includes('flash-lite') || m.includes('gluon')) {
      return { input: 0.1, cacheWrite5m: 0.1, cacheWrite1h: 0.1, cacheRead: 0.025, output: 0.4 };
    }
    if (m.includes('hydrogen')) {
      return { input: 1.5, cacheWrite5m: 1.5, cacheWrite1h: 1.5, cacheRead: 0.075, output: 7.5 };
    }
    if (m.includes('flash')) {
      return { input: 0.75, cacheWrite5m: 0.75, cacheWrite1h: 0.75, cacheRead: 0.075, output: 3.75 };
    }
    return { input: 3.0, cacheWrite5m: 3.0, cacheWrite1h: 3.0, cacheRead: 0.15, output: 15.0 };
  }

  return { input: 2.0, cacheWrite5m: 2.0, cacheWrite1h: 2.0, cacheRead: 0.1, output: 10.0 };
}

function estimateCostUSD(
  modelName,
  { input = 0, cacheWrite = 0, cacheWrite5m = 0, cacheWrite1h = 0, cacheRead = 0, output = 0 }
) {
  const p = normalizeModelPrice(modelName);
  let cwCost = 0;
  if (cacheWrite1h > 0 || cacheWrite5m > 0) {
    const rem = Math.max(0, cacheWrite - cacheWrite1h - cacheWrite5m);
    cwCost = cacheWrite1h * p.cacheWrite1h + (cacheWrite5m + rem) * p.cacheWrite5m;
  } else if (cacheWrite > 0) {
    cwCost = cacheWrite * p.cacheWrite5m;
  }
  return (
    (Math.max(0, input) * p.input +
      cwCost +
      Math.max(0, cacheRead) * p.cacheRead +
      Math.max(0, output) * p.output) /
    1_000_000
  );
}

function estimateCacheSavingsUSD(modelName, cacheRead = 0) {
  const p = normalizeModelPrice(modelName);
  const diff = Math.max(0, p.input - p.cacheRead);
  return (Math.max(0, cacheRead) * diff) / 1_000_000;
}

// SemiAnalysis (2026.12) benchmark: API Value / Plan Price ($20/mo tier)
const SEMIANALYSIS_BENCHMARK = {
  claude: { planPriceUSD: 20, maxRatio20: 58.9, maxRatio200: 58.6, model: 'Opus 5.5', monthlyApiCap20: 1178 },
  antigravity: { planPriceUSD: 20, maxRatio20: 26.1, maxRatio200: 52.2, model: 'Gemini 4 Neon', monthlyApiCap20: 522 },
  codex: { planPriceUSD: 20, maxRatio20: 9.3, maxRatio200: 22.4, model: 'GPT-6.2 Sol', monthlyApiCap20: 186 },
};

const PRICING_FOOTNOTE = {
  overview: '统一官方API单价($/1M): Opus5.5 入4/写5·8/读0.2/出20 · Neon 入3/读0.15/出15 · Sol 入2/读0.1/出10 · Astra 入8/读0.4/出40',
  antigravity: '官方API($/1M): Neon 入$3/读$0.15/出$15 · Hydrogen 入$1.5/读$0.075/出$7.5 · SemiAnalysis $20档基准 26.1x',
  codex: '官方API($/1M): GPT-6.2 Sol 入$2/读$0.1/出$10 · Astra 入$8/读$0.4/出$40 · SemiAnalysis $20档 9.3x / $200档 22.4x',
  claude: '官方API($/1M): Opus5.5 入$4/写5m$5·1h$8/读$0.2/出$20 (含Cowork并入) · SemiAnalysis $20档基准 58.9x',
};

function ensureDailyBucket(map, dateKey) {
  if (!map[dateKey]) {
    map[dateKey] = {
      date: dateKey,
      total: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      thinking: 0,
      costUSD: 0,
      calls: 0,
    };
  }
  return map[dateKey];
}

function ensureModelBucket(map, key, label) {
  if (!map[key]) {
    map[key] = {
      key,
      label: label || key,
      total: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      thinking: 0,
      costUSD: 0,
      calls: 0,
    };
  }
  return map[key];
}

module.exports = {
  toLocalDateKey,
  getRecentDateKeys,
  normalizeModelPrice,
  estimateCostUSD,
  estimateCacheSavingsUSD,
  SEMIANALYSIS_BENCHMARK,
  PRICING_FOOTNOTE,
  ensureDailyBucket,
  ensureModelBucket,
};
