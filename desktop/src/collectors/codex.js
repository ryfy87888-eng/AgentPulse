'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  toLocalDateKey,
  estimateCostUSD,
  estimateCacheSavingsUSD,
  ensureDailyBucket,
  ensureModelBucket,
} = require('./pricing');

// Cache parsed per-file stats keyed by absolute path -> { mtimeMs, size, result }
const fileCache = new Map();
let sqliteCache = { key: '', rows: [] };

function readCodexSqliteThreads(codexDir) {
  try {
    // Find latest state_*.sqlite (e.g. state_5.sqlite)
    const entries = fs
      .readdirSync(codexDir)
      .filter((n) => /^state_\d+\.sqlite$/.test(n))
      .sort((a, b) => {
        const na = Number(a.match(/\d+/)[0]);
        const nb = Number(b.match(/\d+/)[0]);
        return nb - na;
      });
    if (entries.length === 0) return [];
    const dbPath = path.join(codexDir, entries[0]);
    const st = fs.statSync(dbPath);
    const walPath = `${dbPath}-wal`;
    let walSig = '0';
    try {
      if (fs.existsSync(walPath)) {
        const wst = fs.statSync(walPath);
        walSig = `${wst.mtimeMs}:${wst.size}`;
      }
    } catch {}
    const cacheKey = `${dbPath}:${st.mtimeMs}:${st.size}:${walSig}`;
    if (sqliteCache.key === cacheKey) return sqliteCache.rows;

    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    let rows = [];
    try {
      rows = db
        .prepare(
          'SELECT id, rollout_path, created_at, updated_at, tokens_used, model, title FROM threads WHERE tokens_used > 0'
        )
        .all();
    } finally {
      db.close();
    }
    sqliteCache = { key: cacheKey, rows };
    return rows;
  } catch {
    return sqliteCache.rows || [];
  }
}

function walkJsonlFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkJsonlFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

function parseCodexFile(filePath, st) {
  const cached = fileCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.result;
  }

  const events = [];
  const speeds = [];
  let currentModel = 'gpt-codex';
  let latestRateLimits = null;
  let latestRateLimitTs = 0;
  let lastTs = 0;
  let prevTotal = null;
  let turnStartTs = 0;

  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { events: [], speeds: [], latestRateLimits: null, latestRateLimitTs: 0, lastTs: 0, lastModel: null };
  }

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      !line ||
      (line.indexOf('token_count') === -1 &&
        line.indexOf('turn_context') === -1 &&
        line.indexOf('user_message') === -1 &&
        line.indexOf('task_started') === -1)
    ) {
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.type === 'turn_context') {
      const m = obj.payload && obj.payload.model;
      if (m) currentModel = m;
      continue;
    }

    if (obj.type === 'event_msg' && obj.payload && (obj.payload.type === 'user_message' || obj.payload.type === 'task_started')) {
      const ts = obj.timestamp ? Date.parse(obj.timestamp) : 0;
      if (ts > 0) turnStartTs = ts;
      continue;
    }

    if (obj.type === 'event_msg' && obj.payload && obj.payload.type === 'token_count') {
      const ts = obj.timestamp ? Date.parse(obj.timestamp) : st.mtimeMs;
      if (ts > lastTs) lastTs = ts;

      const rl = obj.payload.rate_limits;
      if (rl && (rl.primary || rl.secondary) && ts >= latestRateLimitTs) {
        latestRateLimitTs = ts;
        latestRateLimits = {
          ts,
          limitId: rl.limit_id || 'codex',
          primary: rl.primary || null,
          secondary: rl.secondary || null,
          credits: rl.credits || null,
          spendControlReached: Boolean(rl.spend_control_reached),
        };
      }

      const info = obj.payload.info;
      if (!info) continue;

      let dInputTotal = 0;
      let dCached = 0;
      let dCacheWrite = 0;
      let dOutput = 0;
      let dReasoning = 0;

      if (info.total_token_usage) {
        const cur = {
          input: Number(info.total_token_usage.input_tokens || 0),
          cached: Number(info.total_token_usage.cached_input_tokens || 0),
          cacheWrite: Number(info.total_token_usage.cache_write_input_tokens || 0),
          output: Number(info.total_token_usage.output_tokens || 0),
          reasoning: Number(info.total_token_usage.reasoning_output_tokens || 0),
        };
        if (
          prevTotal &&
          cur.input >= prevTotal.input &&
          cur.output >= prevTotal.output
        ) {
          dInputTotal = cur.input - prevTotal.input;
          dCached = Math.max(0, cur.cached - prevTotal.cached);
          dCacheWrite = Math.max(0, cur.cacheWrite - prevTotal.cacheWrite);
          dOutput = cur.output - prevTotal.output;
          dReasoning = Math.max(0, cur.reasoning - prevTotal.reasoning);
        } else if (!prevTotal) {
          dInputTotal = cur.input;
          dCached = cur.cached;
          dCacheWrite = cur.cacheWrite;
          dOutput = cur.output;
          dReasoning = cur.reasoning;
        } else if (info.last_token_usage) {
          // Session total reset
          dInputTotal = Number(info.last_token_usage.input_tokens || 0);
          dCached = Number(info.last_token_usage.cached_input_tokens || 0);
          dCacheWrite = Number(info.last_token_usage.cache_write_input_tokens || 0);
          dOutput = Number(info.last_token_usage.output_tokens || 0);
          dReasoning = Number(info.last_token_usage.reasoning_output_tokens || 0);
        }
        prevTotal = cur;
      } else if (info.last_token_usage) {
        dInputTotal = Number(info.last_token_usage.input_tokens || 0);
        dCached = Number(info.last_token_usage.cached_input_tokens || 0);
        dCacheWrite = Number(info.last_token_usage.cache_write_input_tokens || 0);
        dOutput = Number(info.last_token_usage.output_tokens || 0);
        dReasoning = Number(info.last_token_usage.reasoning_output_tokens || 0);
      }

      if (dInputTotal === 0 && dOutput === 0 && dCacheWrite === 0) continue;

      const uncachedInput = Math.max(0, dInputTotal - dCached);
      const total = dInputTotal + dOutput + dCacheWrite;
      const costUSD = estimateCostUSD(currentModel, {
        input: uncachedInput,
        cacheRead: dCached,
        cacheWrite: dCacheWrite,
        output: dOutput,
      });

      if (turnStartTs > 0 && ts > turnStartTs && dOutput >= 20) {
        const dtSec = (ts - turnStartTs) / 1000;
        if (dtSec >= 0.3 && dtSec <= 180) {
          speeds.push(dOutput / dtSec);
        }
        turnStartTs = ts;
      }

      events.push({
        ts,
        dateKey: toLocalDateKey(ts),
        model: currentModel,
        input: uncachedInput,
        cacheRead: dCached,
        cacheWrite: dCacheWrite,
        output: dOutput,
        thinking: dReasoning,
        total,
        costUSD,
      });
    }
  }

  const result = {
    events,
    speeds,
    latestRateLimits,
    latestRateLimitTs,
    lastTs,
    lastModel: currentModel,
  };
  fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}

function readCodexConfigModel(codexDir) {
  try {
    const cfgPath = path.join(codexDir, 'config.toml');
    if (!fs.existsSync(cfgPath)) return null;
    const text = fs.readFileSync(cfgPath, 'utf8');
    const m = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
    const e = text.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
    return { model: m ? m[1] : null, effort: e ? e[1] : null };
  } catch {
    return null;
  }
}

function collectCodex(now = new Date()) {
  const home = os.homedir();
  const codexDir = path.join(home, '.codex');
  const files = [
    ...walkJsonlFiles(path.join(codexDir, 'sessions')),
    ...walkJsonlFiles(path.join(codexDir, 'archived_sessions')),
  ];

  const nowMs = now.getTime();
  const nowSec = Math.floor(nowMs / 1000);
  const fiveHoursAgo = nowMs - 5 * 3600 * 1000;
  const oneDayAgo = nowMs - 24 * 3600 * 1000;
  const sevenDaysAgo = nowMs - 7 * 86400 * 1000;
  const thirtyDaysAgo = nowMs - 30 * 86400 * 1000;
  const todayKey = toLocalDateKey(now);

  const dailyMap = {};
  const modelMap = {};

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

  let latestRL = null;
  let latestRLTs = 0;
  let lastActivityMs = 0;
  let lastModel = null;

  // Real JSONL-only telemetry accumulators (for exact cache hit %, reasoning %, throughput)
  let realInputTotal = 0;
  let realCacheRead = 0;
  let realOutput = 0;
  let realReasoning = 0;
  let cacheSavingsUSD = 0;
  const allSpeeds = [];
  const sessionList = [];

  // Map thread titles from SQLite for readable Top-10 session names
  const dbRows = readCodexSqliteThreads(codexDir);
  const titleById = new Map();
  for (const r of dbRows) {
    if (r.id && r.title) titleById.set(String(r.id).toLowerCase(), String(r.title).replace(/\s+/g, ' ').trim());
  }

  const seenPaths = new Set(files);
  const parsedNormPaths = new Set();
  const parsedThreadIds = new Set();
  for (const f of files) {
    parsedNormPaths.add(path.resolve(f).toLowerCase());
    const idMatch = path.basename(f).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (idMatch) parsedThreadIds.add(idMatch[1].toLowerCase());
  }
  for (const k of fileCache.keys()) {
    if (!seenPaths.has(k)) fileCache.delete(k);
  }

  for (const filePath of files) {
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      continue;
    }
    const parsed = parseCodexFile(filePath, st);
    if (parsed.latestRateLimits && parsed.latestRateLimitTs >= latestRLTs) {
      latestRLTs = parsed.latestRateLimitTs;
      latestRL = parsed.latestRateLimits;
    }
    if (parsed.lastTs > lastActivityMs) {
      lastActivityMs = parsed.lastTs;
      lastModel = parsed.lastModel;
    }
    if (Array.isArray(parsed.speeds)) {
      for (const sp of parsed.speeds) allSpeeds.push(sp);
    }
    let sTot = 0;
    let sIn = 0;
    let sCr = 0;
    let sCost = 0;
    let sTurns = 0;
    for (const ev of parsed.events) {
      if (!ev.dateKey) continue;
      realInputTotal += ev.input + ev.cacheRead;
      realCacheRead += ev.cacheRead;
      realOutput += ev.output;
      realReasoning += ev.thinking;
      cacheSavingsUSD += estimateCacheSavingsUSD(ev.model, ev.cacheRead);
      sTot += ev.total;
      sIn += ev.input + ev.cacheRead;
      sCr += ev.cacheRead;
      sCost += ev.costUSD;
      sTurns += 1;
      const dBucket = ensureDailyBucket(dailyMap, ev.dateKey);
      dBucket.total += ev.total;
      dBucket.input += ev.input;
      dBucket.output += ev.output;
      dBucket.cacheRead += ev.cacheRead;
      dBucket.cacheWrite += ev.cacheWrite;
      dBucket.thinking += ev.thinking;
      dBucket.costUSD += ev.costUSD;
      dBucket.calls += 1;

      const mBucket = ensureModelBucket(modelMap, ev.model, ev.model);
      mBucket.total += ev.total;
      mBucket.input += ev.input;
      mBucket.output += ev.output;
      mBucket.cacheRead += ev.cacheRead;
      mBucket.cacheWrite += ev.cacheWrite;
      mBucket.thinking += ev.thinking;
      mBucket.costUSD += ev.costUSD;
      mBucket.calls += 1;

      totalTokens += ev.total;
      totalCostUSD += ev.costUSD;
      totalCalls += 1;

      if (ev.ts >= fiveHoursAgo) {
        win5hTokens += ev.total;
        win5hCostUSD += ev.costUSD;
        win5hCalls += 1;
      }
      if (ev.ts >= oneDayAgo) {
        day1Tokens += ev.total;
        day1CostUSD += ev.costUSD;
      }
      if (ev.ts >= sevenDaysAgo) {
        day7Tokens += ev.total;
        day7CostUSD += ev.costUSD;
      }
      if (ev.ts >= thirtyDaysAgo) {
        day30Tokens += ev.total;
        day30CostUSD += ev.costUSD;
      }
    }
    if (sTot > 0) {
      const idMatch = path.basename(filePath).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      const sid = idMatch ? idMatch[1].toLowerCase() : path.basename(filePath);
      const rawTitle = titleById.get(sid) || path.basename(filePath).replace(/^rollout-|\.jsonl$/g, '').slice(0, 28);
      sessionList.push({
        id: sid,
        title: rawTitle.slice(0, 42),
        agentId: 'codex',
        agentName: 'Codex',
        accent: '#34D399',
        model: parsed.lastModel || 'gpt-codex',
        totalTokens: sTot,
        turns: sTurns,
        cacheReadPercent: sIn > 0 ? Number(((sCr / sIn) * 100).toFixed(1)) : null,
        costUSD: sCost,
        lastDate: parsed.lastTs ? toLocalDateKey(parsed.lastTs) : '',
      });
    }
  }

  // Backfill historical archived threads from state_*.sqlite whose .jsonl files were pruned
  let sqliteExtraSessions = 0;
  for (const row of dbRows) {
    const tid = String(row.id || '').toLowerCase();
    const rpathNorm = row.rollout_path ? path.resolve(String(row.rollout_path)).toLowerCase() : '';
    if ((tid && parsedThreadIds.has(tid)) || (rpathNorm && parsedNormPaths.has(rpathNorm))) {
      continue;
    }
    const tot = Number(row.tokens_used || 0);
    if (tot <= 0) continue;
    const rawTs = Number(row.created_at || row.updated_at || 0);
    const tsMs = rawTs > 1e12 ? rawTs : rawTs * 1000;
    const dateKey = toLocalDateKey(tsMs);
    if (!dateKey) continue;

    sqliteExtraSessions += 1;
    const model = String(row.model || 'gpt-codex');
    // Empirical Codex split (cached-heavy agentic context: ~95% cached, ~3.5% uncached input, ~1.5% output)
    const cached = Math.round(tot * 0.95);
    const output = Math.round(tot * 0.015);
    const input = Math.max(0, tot - cached - output);
    const costUSD = estimateCostUSD(model, { input, cacheRead: cached, output });
    cacheSavingsUSD += estimateCacheSavingsUSD(model, cached);

    const dBucket = ensureDailyBucket(dailyMap, dateKey);
    dBucket.total += tot;
    dBucket.input += input;
    dBucket.cacheRead += cached;
    dBucket.output += output;
    dBucket.costUSD += costUSD;
    dBucket.calls += 1;

    const mBucket = ensureModelBucket(modelMap, model, model);
    mBucket.total += tot;
    mBucket.input += input;
    mBucket.cacheRead += cached;
    mBucket.output += output;
    mBucket.costUSD += costUSD;
    mBucket.calls += 1;

    totalTokens += tot;
    totalCostUSD += costUSD;
    totalCalls += 1;

    if (tsMs >= fiveHoursAgo) {
      win5hTokens += tot;
      win5hCostUSD += costUSD;
      win5hCalls += 1;
    }
    if (tsMs >= oneDayAgo) {
      day1Tokens += tot;
      day1CostUSD += costUSD;
    }
    if (tsMs >= sevenDaysAgo) {
      day7Tokens += tot;
      day7CostUSD += costUSD;
    }
    if (tsMs >= thirtyDaysAgo) {
      day30Tokens += tot;
      day30CostUSD += costUSD;
    }

    sessionList.push({
      id: tid || `sqlite-${sqliteExtraSessions}`,
      title: (row.title ? String(row.title).replace(/\s+/g, ' ').trim() : `Codex · ${dateKey}`).slice(0, 42),
      agentId: 'codex',
      agentName: 'Codex',
      accent: '#34D399',
      model,
      totalTokens: tot,
      turns: null,
      cacheReadPercent: null,
      costUSD,
      lastDate: dateKey,
    });
  }

  const topSessions = sessionList
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 10);

  const cfg = readCodexConfigModel(codexDir);
  const models = Object.values(modelMap).sort((a, b) => b.total - a.total);
  const isActive = lastActivityMs > 0 && nowMs - lastActivityMs < 120 * 1000;
  const totalSessions = files.length + sqliteExtraSessions;

  // Format rate limits (handling expired reset windows cleanly)
  function buildWindow(win, fallbackMinutes) {
    if (!win) return null;
    const resetsAt = Number(win.resets_at || 0);
    const expired = resetsAt > 0 && nowSec >= resetsAt;
    const usedPercent = expired ? 0 : Math.min(100, Math.max(0, Number(win.used_percent || 0)));
    const remainingPercent = Math.max(0, Math.round((100 - usedPercent) * 10) / 10);
    return {
      usedPercent: Math.round(usedPercent * 10) / 10,
      remainingPercent,
      windowMinutes: Number(win.window_minutes || fallbackMinutes),
      resetsAt: resetsAt || null,
      secondsUntilReset: resetsAt > nowSec ? resetsAt - nowSec : 0,
      expired,
    };
  }

  const primaryWin = buildWindow(latestRL?.primary, 300);
  const secondaryWin = buildWindow(latestRL?.secondary, 10080);

  const cacheHitPercent = realInputTotal > 0 ? Number(((realCacheRead / realInputTotal) * 100).toFixed(1)) : null;
  const thinkingPercent = realOutput > 0 ? Number(((realReasoning / realOutput) * 100).toFixed(1)) : null;
  allSpeeds.sort((a, b) => a - b);
  const medianThroughput = allSpeeds.length > 0 ? Number(allSpeeds[Math.floor(allSpeeds.length / 2)].toFixed(1)) : null;

  return {
    id: 'codex',
    name: 'Codex',
    subtitle: 'OpenAI Codex CLI & App',
    accent: '#34D399',
    available: fs.existsSync(codexDir) && totalSessions > 0,
    isActive,
    lastActivityMs: lastActivityMs || null,
    account: {
      plan: latestRL?.credits?.unlimited ? 'Codex Unlimited' : 'Codex Plus / Pro',
      detail: cfg?.effort ? `推理强度: ${cfg.effort}` : '本地会话实时追踪',
      badge: 'Codex',
      sessions: totalSessions,
      activeModel: cfg?.model || lastModel || (models[0] ? models[0].label : '—'),
      creditsBalance: latestRL?.credits?.balance ?? '0',
    },
    metrics: {
      cacheHitPercent,
      cacheSavingsUSD,
      thinkingPercent,
      avgTps: medianThroughput,
      avgStreamTps: null,
      avgTtft: null,
      totalInputForHit: realInputTotal,
      totalCacheReadForHit: realCacheRead,
    },
    quota: {
      hasLivePercent: Boolean(primaryWin || secondaryWin),
      mode: 'rate_limits',
      heroWindow: 'secondary',
      primaryShort: '5h',
      primaryLabel: '5 小时额度',
      primary: primaryWin,
      secondaryShort: '周',
      secondaryLabel: '每周额度 (7天)',
      secondary: secondaryWin,
      primaryTokens: win5hTokens,
      primaryCostUSD: win5hCostUSD,
      primaryCalls: win5hCalls,
      secondaryTokens: day7Tokens,
      secondaryCostUSD: day7CostUSD,
      observedAtMs: latestRL?.ts || null,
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

module.exports = { collectCodex };
