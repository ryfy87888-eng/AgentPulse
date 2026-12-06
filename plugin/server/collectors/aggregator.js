'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { collectAntigravity } = require('./antigravity');
const { collectCodex } = require('./codex');
const { collectClaude } = require('./claude');
const {
  getRecentDateKeys,
  ensureDailyBucket,
  ensureModelBucket,
  SEMIANALYSIS_BENCHMARK,
  PRICING_FOOTNOTE,
} = require('./pricing');

const DEFAULT_REMINDERS = [];

function loadReminders(now) {
  let items = DEFAULT_REMINDERS;
  try {
    const customPath = path.join(os.homedir(), '.agentpulse-reminders.json');
    if (fs.existsSync(customPath)) {
      const parsed = JSON.parse(fs.readFileSync(customPath, 'utf8'));
      if (Array.isArray(parsed)) items = parsed;
    }
  } catch {}

  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return items
    .map((r) => {
      if (!r || !r.date) return null;
      const parts = String(r.date).split('-').map(Number);
      if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
      const targetMidnight = new Date(parts[0], parts[1] - 1, parts[2]).getTime();
      const daysLeft = Math.round((targetMidnight - todayMidnight) / 86400000);
      const shortDate = r.date.slice(5).replace('-', '/');
      let countdownText = '';
      let severity = 'normal';
      if (daysLeft < 0) {
        countdownText = `已过期 ${Math.abs(daysLeft)} 天`;
        severity = 'expired';
      } else if (daysLeft === 0) {
        countdownText = '今天到期';
        severity = 'danger';
      } else if (daysLeft <= 2) {
        countdownText = `剩 ${daysLeft} 天`;
        severity = 'danger';
      } else if (daysLeft <= 4) {
        countdownText = `剩 ${daysLeft} 天`;
        severity = 'warn';
      } else {
        countdownText = `剩 ${daysLeft} 天`;
        severity = 'normal';
      }
      return {
        id: r.id || r.label,
        agentId: r.agentId || 'overview',
        label: r.label,
        date: r.date,
        shortDate,
        accent: r.accent || '#818CF8',
        daysLeft,
        countdownText,
        severity,
      };
    })
    .filter(Boolean);
}

function buildSeries(dailyMap, days, now) {
  const keys = getRecentDateKeys(days, now);
  return keys.map((date) => {
    const b = dailyMap[date];
    return {
      date,
      total: b ? b.total : 0,
      costUSD: b ? b.costUSD : 0,
      calls: b ? b.calls : 0,
      input: b ? b.input : 0,
      output: b ? b.output : 0,
      cacheRead: b ? b.cacheRead : 0,
      quotaDeltaPct: b ? (b.quotaDeltaPct || 0) : 0,
      coworkEstTokens: b ? (b.coworkEstTokens || 0) : 0,
    };
  });
}

async function collectAll(now = new Date()) {
  const [antigravity, codex, claude] = await Promise.all([
    collectAntigravity(now),
    Promise.resolve(collectCodex(now)),
    collectClaude(now),
  ]);
  const list = [antigravity, codex, claude];

  const combinedDaily = {};
  const combinedModels = {};

  const overviewSummary = {
    day1Tokens: 0,
    day7Tokens: 0,
    day30Tokens: 0,
    totalTokens: 0,
    day1CostUSD: 0,
    day7CostUSD: 0,
    day30CostUSD: 0,
    totalCostUSD: 0,
    totalCalls: 0,
    todayTokens: 0,
    todayCostUSD: 0,
  };

  for (const ag of list) {
    for (const k of Object.keys(overviewSummary)) {
      overviewSummary[k] += Number(ag.summary[k] || 0);
    }
    for (const [dateKey, rec] of Object.entries(ag.dailyMap)) {
      const b = ensureDailyBucket(combinedDaily, dateKey);
      b.total += rec.total;
      b.input += rec.input;
      b.output += rec.output;
      b.cacheRead += rec.cacheRead;
      b.cacheWrite += rec.cacheWrite;
      b.thinking += rec.thinking;
      b.costUSD += rec.costUSD;
      b.calls += rec.calls;
      if (rec.quotaDeltaPct) b.quotaDeltaPct = (b.quotaDeltaPct || 0) + rec.quotaDeltaPct;
      if (rec.coworkEstTokens) b.coworkEstTokens = (b.coworkEstTokens || 0) + rec.coworkEstTokens;
    }
    for (const m of ag.models) {
      const key = `${ag.id}:${m.key}`;
      const mb = ensureModelBucket(combinedModels, key, m.label);
      mb.agentId = ag.id;
      mb.agentName = ag.name;
      mb.accent = ag.accent;
      mb.total += m.total;
      mb.costUSD += m.costUSD;
      mb.calls += m.calls;
    }
  }

  const attachSeries = (entity, dailyMap) => {
    const bm = SEMIANALYSIS_BENCHMARK[entity.id];
    const roi20x = bm ? Number((entity.summary.day30CostUSD / bm.planPriceUSD).toFixed(1)) : null;
    return {
      ...entity,
      valueBenchmark: bm
        ? {
            planPriceUSD: bm.planPriceUSD,
            roi20x,
            semiAnalysis20x: bm.maxRatio20,
            semiAnalysis200x: bm.maxRatio200,
            monthlyCap20USD: bm.monthlyApiCap20,
          }
        : null,
      bars21: buildSeries(dailyMap, 21, now),
      heatmap140: buildSeries(dailyMap, 140, now),
    };
  };

  const agents = {
    antigravity: attachSeries(antigravity, antigravity.dailyMap),
    codex: attachSeries(codex, codex.dailyMap),
    claude: attachSeries(claude, claude.dailyMap),
  };

  const totalHitIn = list.reduce((s, a) => s + Number(a.metrics?.totalInputForHit || 0), 0);
  const totalHitCache = list.reduce((s, a) => s + Number(a.metrics?.totalCacheReadForHit || 0), 0);
  const totalCacheSavingsUSD = list.reduce((s, a) => s + Number(a.metrics?.cacheSavingsUSD || 0), 0);

  const combinedTopSessions = [
    ...(antigravity.topSessions || []),
    ...(codex.topSessions || []),
    ...(claude.topSessions || []),
  ]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 10);

  const overview = {
    id: 'overview',
    name: '全部 Agent',
    subtitle: 'Antigravity · Codex · Claude',
    isActive: list.some((a) => a.isActive),
    summary: overviewSummary,
    valueBenchmark: {
      planPriceUSD: 60,
      roi20x: Number((overviewSummary.day30CostUSD / 60).toFixed(1)),
      semiAnalysis20x: Number(((58.9 + 26.1 + 9.3) / 3).toFixed(1)),
    },
    metrics: {
      cacheHitPercent: totalHitIn > 0 ? Number(((totalHitCache / totalHitIn) * 100).toFixed(1)) : null,
      cacheSavingsUSD: totalCacheSavingsUSD,
      avgStreamTps: antigravity.metrics?.avgStreamTps || null,
    },
    coworkEstimate: claude.coworkEstimate || null,
    bars21: buildSeries(combinedDaily, 21, now),
    heatmap140: buildSeries(combinedDaily, 140, now),
    models: Object.values(combinedModels)
      .sort((a, b) => b.total - a.total)
      .slice(0, 8),
    topSessions: combinedTopSessions,
    shares: list.map((a) => ({
      id: a.id,
      name: a.name,
      accent: a.accent,
      day30Tokens: a.summary.day30Tokens,
      day30CostUSD: a.summary.day30CostUSD,
      todayTokens: a.summary.todayTokens,
      totalTokens: a.summary.totalTokens,
      isActive: a.isActive,
    })),
  };

  return {
    updatedAt: now.toISOString(),
    updatedAtLocal: now.toLocaleTimeString('zh-CN', { hour12: false }),
    reminders: loadReminders(now),
    pricingFootnotes: PRICING_FOOTNOTE,
    overview,
    agents,
  };
}

module.exports = { collectAll };
