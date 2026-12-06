'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const {
  toLocalDateKey,
  estimateCostUSD,
  estimateCacheSavingsUSD,
  ensureDailyBucket,
  ensureModelBucket,
} = require('./pricing');

let cachedLedger = { mtimeMs: 0, size: 0, data: null };
let cachedArchive = { mtimeMs: 0, size: 0, data: null };
let cachedLiveQuota = { fetchedAt: 0, data: null };

function readJsonCached(filePath, cacheObj) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (cacheObj.data && cacheObj.mtimeMs === st.mtimeMs && cacheObj.size === st.size) {
      return cacheObj.data;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    cacheObj.mtimeMs = st.mtimeMs;
    cacheObj.size = st.size;
    cacheObj.data = parsed;
    return parsed;
  } catch {
    return null;
  }
}

function postLocalJson(port, csrfToken, methodPath, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const body = '{}';
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: methodPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'x-codeium-csrf-token': csrfToken || '',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk;
        });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(buf));
            } catch {
              resolve(null);
            }
          } else {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.write(body);
    req.end();
  });
}

function findHubCandidates(baseDir) {
  const candidates = [];

  // 1. Prefer env vars when running inside Antigravity plugin
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    const parts = String(process.env.ANTIGRAVITY_LS_ADDRESS).split(':');
    const port = Number(parts[parts.length - 1]);
    if (port > 0) {
      candidates.push({ port, csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN });
    }
  }

  // 2. Scan recent daemon hub_*.json files (works for standalone desktop app too)
  const daemonDir = path.join(baseDir, 'daemon');
  if (fs.existsSync(daemonDir)) {
    try {
      const files = fs
        .readdirSync(daemonDir)
        .filter((f) => f.startsWith('hub_') && f.endsWith('.json'))
        .map((f) => {
          const full = path.join(daemonDir, f);
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 6);

      for (const f of files) {
        try {
          const j = JSON.parse(fs.readFileSync(f.full, 'utf8'));
          const port = Number(j.httpPort || 0);
          if (port > 0 && j.csrfToken && !candidates.some((c) => c.port === port)) {
            candidates.push({ port, csrfToken: j.csrfToken });
          }
        } catch {}
      }
    } catch {}
  }

  return candidates;
}

async function fetchLiveAntigravityQuota(baseDir, nowMs) {
  if (cachedLiveQuota.data && nowMs - cachedLiveQuota.fetchedAt < 25000) {
    return cachedLiveQuota.data;
  }
  const candidates = findHubCandidates(baseDir);
  for (const cand of candidates) {
    const res = await postLocalJson(
      cand.port,
      cand.csrfToken,
      '/exa.language_server_pb.LanguageServerService/GetUserStatus',
      1400
    );
    const configs = res?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
    if (Array.isArray(configs) && configs.length > 0) {
      const nowSec = Math.floor(nowMs / 1000);
      let geminiPool = null;
      let claudePool = null;

      for (const cfg of configs) {
        const label = String(cfg?.label || '');
        const qi = cfg?.quotaInfo;
        if (!qi || typeof qi.remainingFraction !== 'number') continue;
        const resetSec = qi.resetTime ? Math.floor(Date.parse(qi.resetTime) / 1000) : 0;
        const expired = resetSec > 0 && nowSec >= resetSec;
        const remPct = expired
          ? 100
          : Math.min(100, Math.max(0, Math.round(qi.remainingFraction * 1000) / 10));
        const winObj = {
          remainingPercent: remPct,
          usedPercent: Math.max(0, Math.round((100 - remPct) * 10) / 10),
          resetsAt: resetSec || null,
          secondsUntilReset: resetSec > nowSec ? resetSec - nowSec : 0,
          expired,
        };
        if (/gemini/i.test(label) && (!geminiPool || remPct < geminiPool.remainingPercent)) {
          geminiPool = winObj;
        } else if (/claude/i.test(label) && (!claudePool || remPct < claudePool.remainingPercent)) {
          claudePool = winObj;
        }
      }

      const data = {
        geminiPool,
        claudePool,
        availablePromptCredits: res?.userStatus?.planStatus?.availablePromptCredits ?? null,
        availableFlowCredits: res?.userStatus?.planStatus?.availableFlowCredits ?? null,
        observedAtMs: nowMs,
      };
      cachedLiveQuota = { fetchedAt: nowMs, data };
      return data;
    }
  }
  return cachedLiveQuota.data;
}

async function collectAntigravity(now = new Date()) {
  const home = os.homedir();
  const baseDir = path.join(home, '.gemini', 'antigravity');
  const v2Path = path.join(baseDir, 'token_usage_archive_v2.json');
  const ledgerPath = path.join(baseDir, 'pricing_ledger_v1.json');

  const v2 = readJsonCached(v2Path, cachedArchive);
  const ledger = readJsonCached(ledgerPath, cachedLedger);
  const nowMs = now.getTime();
  const liveQuota = await fetchLiveAntigravityQuota(baseDir, nowMs);

  const fiveHoursAgo = nowMs - 5 * 3600 * 1000;
  const oneDayAgo = nowMs - 24 * 3600 * 1000;
  const sevenDaysAgo = nowMs - 7 * 86400 * 1000;
  const thirtyDaysAgo = nowMs - 30 * 86400 * 1000;
  const todayKey = toLocalDateKey(now);

  const dailyMap = {};
  const modelMap = {};
  const sourceStats = { desktop: 0, cli: 0 };

  let totalTokens = 0;
  let totalCostUSD = 0;
  let totalCalls = 0;

  let day1Tokens = 0;
  let day1CostUSD = 0;
  let day7Tokens = 0;
  let day7CostUSD = 0;
  let day30Tokens = 0;
  let day30CostUSD = 0;

  let win5hTokens = 0;
  let win5hCostUSD = 0;
  let win5hCalls = 0;

  let lastActivityMs = 0;
  let lastModel = null;
  let tpsSum = 0;
  let tpsCount = 0;
  const streamTpsList = [];
  let ttftSum = 0;
  let ttftCount = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalThinking = 0;
  let cacheSavingsUSD = 0;
  const sessions = new Set();
  const sessionMap = new Map();

  if (ledger && ledger.calls && typeof ledger.calls === 'object') {
    for (const call of Object.values(ledger.calls)) {
      if (!call || typeof call !== 'object') continue;
      const ts = Number(call.timestamp || (call.created_at ? Date.parse(call.created_at) : 0)) || 0;
      const dateKey = ts ? toLocalDateKey(ts) : (call.date || null);
      if (!dateKey) continue;

      const input = Number(call.inputTokens || 0);
      const cacheRead = Number(call.cacheReadTokens ?? call.cacheTokens ?? 0);
      const output = Number(call.outputTokens || 0);
      const thinking = Number(call.thinkingTokens || 0);
      const tot = Number(call.totalTokens || (input + cacheRead + output));
      const modelKey = call.modelKey || call.model || 'unknown';
      const modelLabel = call.modelLabel || call.model || modelKey;
      const cost =
        typeof call.costUSD === 'number' && Number.isFinite(call.costUSD)
          ? call.costUSD
          : estimateCostUSD(modelKey, { input, cacheRead, output });

      totalInput += input;
      totalCacheRead += cacheRead;
      totalOutput += output;
      totalThinking += thinking;
      cacheSavingsUSD += estimateCacheSavingsUSD(modelKey, cacheRead);

      const sid = call.cascadeId || call.callId || 'unknown';
      sessions.add(sid);
      let sRec = sessionMap.get(sid);
      if (!sRec) {
        sRec = {
          id: sid,
          title: `AG · ${sid.slice(0, 8)}`,
          agentId: 'antigravity',
          agentName: 'Antigravity',
          accent: '#60A5FA',
          model: modelLabel,
          totalTokens: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          costUSD: 0,
          turns: 0,
          lastTs: 0,
        };
        sessionMap.set(sid, sRec);
      }
      sRec.totalTokens += tot;
      sRec.inputTokens += input;
      sRec.cacheReadTokens += cacheRead;
      sRec.outputTokens += output;
      sRec.costUSD += cost;
      sRec.turns += 1;
      if (ts > sRec.lastTs) {
        sRec.lastTs = ts;
        sRec.model = modelLabel;
      }

      const dBucket = ensureDailyBucket(dailyMap, dateKey);
      dBucket.total += tot;
      dBucket.input += input;
      dBucket.output += output;
      dBucket.cacheRead += cacheRead;
      dBucket.thinking += thinking;
      dBucket.costUSD += cost;
      dBucket.calls += 1;

      const mBucket = ensureModelBucket(modelMap, modelKey, modelLabel);
      mBucket.total += tot;
      mBucket.input += input;
      mBucket.output += output;
      mBucket.cacheRead += cacheRead;
      mBucket.thinking += thinking;
      mBucket.costUSD += cost;
      mBucket.calls += 1;

      totalTokens += tot;
      totalCostUSD += cost;
      totalCalls += 1;

      if (call.source === 'cli') sourceStats.cli += tot;
      else sourceStats.desktop += tot;

      if (call.cascadeId) sessions.add(call.cascadeId);
      if (typeof call.tps === 'number' && call.tps > 0) {
        tpsSum += call.tps;
        tpsCount += 1;
      }
      if (typeof call.streamingTps === 'number' && call.streamingTps > 0 && call.streamingTps < 2000) {
        streamTpsList.push(call.streamingTps);
      }
      if (typeof call.ttftSec === 'number' && call.ttftSec > 0 && call.ttftSec < 120) {
        ttftSum += call.ttftSec;
        ttftCount += 1;
      }

      if (ts >= fiveHoursAgo) {
        win5hTokens += tot;
        win5hCostUSD += cost;
        win5hCalls += 1;
      }
      if (ts >= oneDayAgo || (!ts && dateKey === todayKey)) {
        day1Tokens += tot;
        day1CostUSD += cost;
      }
      if (ts >= sevenDaysAgo) {
        day7Tokens += tot;
        day7CostUSD += cost;
      }
      if (ts >= thirtyDaysAgo) {
        day30Tokens += tot;
        day30CostUSD += cost;
      }
      if (ts > lastActivityMs) {
        lastActivityMs = ts;
        lastModel = modelLabel;
      }
    }
  }

  if (v2 && v2.unpersistedBySource && v2.unpersistedBySource.cli) {
    for (const [convId, dayObj] of Object.entries(v2.unpersistedBySource.cli)) {
      if (sessions.has(convId) || !dayObj || typeof dayObj !== 'object') continue;
      sessions.add(convId);
      for (const [dateKey, rec] of Object.entries(dayObj)) {
        const input = Number(rec.input || 0);
        const cacheRead = Number(rec.cache || 0);
        const output = Number(rec.output || 0);
        const tot = Number(rec.total || (input + cacheRead + output));
        const steps = Number(rec.steps || 1);
        const cost = estimateCostUSD('gemini-3.8-flash', { input, cacheRead, output });

        const dBucket = ensureDailyBucket(dailyMap, dateKey);
        dBucket.total += tot;
        dBucket.input += input;
        dBucket.output += output;
        dBucket.cacheRead += cacheRead;
        dBucket.costUSD += cost;
        dBucket.calls += steps;

        const mBucket = ensureModelBucket(modelMap, 'gemini-cli', 'Gemini CLI');
        mBucket.total += tot;
        mBucket.input += input;
        mBucket.output += output;
        mBucket.cacheRead += cacheRead;
        mBucket.costUSD += cost;
        mBucket.calls += steps;

        totalTokens += tot;
        totalCostUSD += cost;
        totalCalls += steps;
        sourceStats.cli += tot;

        const approxTs = Date.parse(`${dateKey}T12:00:00`);
        if (dateKey === todayKey) {
          day1Tokens += tot;
          day1CostUSD += cost;
        }
        if (approxTs >= sevenDaysAgo) {
          day7Tokens += tot;
          day7CostUSD += cost;
        }
        if (approxTs >= thirtyDaysAgo) {
          day30Tokens += tot;
          day30CostUSD += cost;
        }
      }
    }
  }

  const plan = v2 && v2.planStatus ? v2.planStatus : null;
  const planName = plan ? (plan.tierName || plan.planName || 'Pro') : 'Antigravity';
  const windowDesc = plan?.planSpec?.windowDescZh || '5h 实时窗口';
  const officialPrice = plan?.planSpec?.officialPriceUSD ?? null;

  let fileMtimeMs = 0;
  try {
    if (fs.existsSync(ledgerPath)) fileMtimeMs = Math.max(fileMtimeMs, fs.statSync(ledgerPath).mtimeMs);
  } catch {}
  const effectiveLastMs = Math.max(lastActivityMs, fileMtimeMs);
  const isActive = effectiveLastMs > 0 && nowMs - effectiveLastMs < 120 * 1000;

  // Enrich Antigravity session titles from conversation_summaries.db if available
  try {
    const sumDb = path.join(baseDir, 'conversation_summaries.db');
    if (fs.existsSync(sumDb) && sessionMap.size > 0) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(sumDb, { readOnly: true });
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
        if (tables.includes('conversation_summaries')) {
          const cols = db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name);
          const idCol = cols.find((c) => /id/i.test(c));
          const titleCol = cols.find((c) => /title|summary|name/i.test(c));
          if (idCol && titleCol) {
            for (const row of db.prepare(`SELECT "${idCol}" as id, "${titleCol}" as title FROM conversation_summaries`).all()) {
              const s = sessionMap.get(String(row.id || ''));
              if (s && row.title) s.title = String(row.title).trim().slice(0, 40);
            }
          }
        }
      } finally {
        db.close();
      }
    }
  } catch {}

  const topSessions = Array.from(sessionMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 10)
    .map((s) => {
      const inDenom = s.inputTokens + s.cacheReadTokens;
      return {
        id: s.id,
        title: s.title,
        agentId: s.agentId,
        agentName: s.agentName,
        accent: s.accent,
        model: s.model,
        totalTokens: s.totalTokens,
        turns: s.turns,
        cacheReadPercent: inDenom > 0 ? Number(((s.cacheReadTokens / inDenom) * 100).toFixed(1)) : null,
        costUSD: s.costUSD,
        lastDate: s.lastTs ? toLocalDateKey(s.lastTs) : '',
      };
    });

  const models = Object.values(modelMap).sort((a, b) => b.total - a.total);
  const hasLive = Boolean(liveQuota && (liveQuota.geminiPool || liveQuota.claudePool));
  const recentStream = streamTpsList.slice(-30);
  const avgStreamTps = recentStream.length
    ? Math.round(recentStream.reduce((a, b) => a + b, 0) / recentStream.length)
    : null;
  const avgTps = tpsCount > 0 ? Number((tpsSum / tpsCount).toFixed(1)) : null;
  const avgTtft = ttftCount > 0 ? Number((ttftSum / ttftCount).toFixed(1)) : null;
  const cacheDenom = totalInput + totalCacheRead;
  const cacheHitPercent = cacheDenom > 0 ? Number(((totalCacheRead / cacheDenom) * 100).toFixed(1)) : null;
  const thinkingPercent = totalOutput > 0 ? Number(((totalThinking / totalOutput) * 100).toFixed(1)) : null;

  return {
    id: 'antigravity',
    name: 'Antigravity',
    subtitle: '含 Gemini CLI',
    accent: '#60A5FA',
    available: Boolean(v2 || ledger || hasLive),
    isActive,
    lastActivityMs: effectiveLastMs || null,
    account: {
      plan: planName,
      detail: officialPrice ? `$${officialPrice}/月 · ${windowDesc}` : windowDesc,
      badge: plan?.planName || 'Pro',
      sessions: Math.max(sessions.size, Number(v2?.maxConversations || 0)),
      activeModel: lastModel || (models[0] ? models[0].label : '—'),
      extraLabel: sourceStats.cli > 0 ? '含 CLI' : '桌面端',
      avgTps,
    },
    metrics: {
      cacheHitPercent,
      cacheSavingsUSD,
      thinkingPercent,
      avgTps,
      avgStreamTps,
      avgTtft,
      totalInputForHit: cacheDenom,
      totalCacheReadForHit: totalCacheRead,
    },
    quota: {
      hasLivePercent: hasLive,
      mode: hasLive ? 'rate_limits' : 'window_activity',
      // Antigravity exposes Gemini 5h pool (primary) and Claude 5h pool (secondary)
      heroWindow: 'primary',
      primaryShort: 'Gemini 5h',
      primaryLabel: 'Gemini 5h 额度',
      primary: liveQuota?.geminiPool || null,
      secondaryShort: 'Claude 池',
      secondaryLabel: 'Claude 池 5h 额度',
      secondary: liveQuota?.claudePool || null,
      primaryTokens: win5hTokens,
      primaryCostUSD: win5hCostUSD,
      primaryCalls: win5hCalls,
      secondaryTokens: day7Tokens,
      secondaryCostUSD: day7CostUSD,
      observedAtMs: liveQuota?.observedAtMs || null,
    },
    summary: {
      day1Tokens,
      day7Tokens,
      day30Tokens,
      totalTokens,
      day1CostUSD,
      day7CostUSD,
      day30CostUSD,
      totalCostUSD,
      totalCalls,
      todayTokens: dailyMap[todayKey]?.total || 0,
      todayCostUSD: dailyMap[todayKey]?.costUSD || 0,
    },
    dailyMap,
    models: models.slice(0, 8),
    topSessions,
  };
}

module.exports = { collectAntigravity };
