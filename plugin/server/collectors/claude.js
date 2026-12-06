'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const {
  toLocalDateKey,
  estimateCostUSD,
  estimateCacheSavingsUSD,
  ensureDailyBucket,
  ensureModelBucket,
} = require('./pricing');

const fileCache = new Map();
const QUOTA_CACHE_TTL_MS = 5 * 60 * 1000;
const DISK_CACHE_PATH = path.join(os.tmpdir(), 'agentpulse-claude-quota-cache.json');
let memQuotaCache = { fetchedAt: 0, raw: null, subscriptionType: null };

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

function readClaudeOAuthMeta(claudeDir) {
  try {
    const credPath = path.join(claudeDir, '.credentials.json');
    if (!fs.existsSync(credPath)) return null;
    const raw = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const oa = raw?.claudeAiOauth;
    if (!oa || !oa.accessToken) return null;
    return {
      accessToken: oa.accessToken,
      subscriptionType: oa.subscriptionType || null,
      rateLimitTier: oa.rateLimitTier || null,
    };
  } catch {
    return null;
  }
}

function loadDiskQuotaCache() {
  try {
    if (!fs.existsSync(DISK_CACHE_PATH)) return null;
    const parsed = JSON.parse(fs.readFileSync(DISK_CACHE_PATH, 'utf8'));
    if (parsed && parsed.raw && typeof parsed.fetchedAt === 'number') return parsed;
  } catch {}
  return null;
}

function saveDiskQuotaCache(entry) {
  try {
    fs.writeFileSync(DISK_CACHE_PATH, JSON.stringify(entry), 'utf8');
  } catch {}
}

function fetchClaudeUsageApi(accessToken, timeoutMs = 4500) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: 'api.anthropic.com',
        path: '/api/oauth/usage',
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'User-Agent': 'claude-code/2.1.0',
          Accept: 'application/json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => {
          buf += c;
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
    req.end();
  });
}

function parseRawQuota(raw, subscriptionType, nowMs, observedAtMs) {
  if (!raw || (!raw.five_hour && !raw.seven_day)) return null;
  const nowSec = Math.floor(nowMs / 1000);
  const parseWin = (w) => {
    if (!w || typeof w.utilization !== 'number') return null;
    const resetSec = w.resets_at ? Math.floor(Date.parse(w.resets_at) / 1000) : 0;
    const expired = resetSec > 0 && nowSec >= resetSec;
    const used = expired
      ? 0
      : Math.min(100, Math.max(0, Math.round(Number(w.utilization_precise ?? w.utilization) * 10) / 10));
    const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
    return {
      usedPercent: used,
      remainingPercent: rem,
      resetsAt: resetSec || null,
      secondsUntilReset: resetSec > nowSec ? resetSec - nowSec : 0,
      expired,
    };
  };

  const breakdownRows = Array.isArray(raw.seven_day_breakdown?.rows)
    ? raw.seven_day_breakdown.rows.map((r) => ({
        key: String(r.key || ''),
        percent: Number(r.percent || 0),
        percentOfLimit: Number(r.percent_of_limit || 0),
      }))
    : [];

  const ccRow = breakdownRows.find((r) => r.key === 'claude_code');
  const windowStartedAt = raw.seven_day_breakdown?.window_started_at || null;
  const windowStartedAtMs = windowStartedAt ? Date.parse(windowStartedAt) : 0;

  return {
    primary: parseWin(raw.five_hour),
    secondary: parseWin(raw.seven_day),
    breakdown: breakdownRows,
    windowStartedAt,
    windowStartedAtMs: Number.isFinite(windowStartedAtMs) ? windowStartedAtMs : 0,
    claudeCodePctOfLimit: ccRow ? ccRow.percentOfLimit : 0,
    subscriptionType: subscriptionType || null,
    observedAtMs: observedAtMs || nowMs,
  };
}

async function fetchLiveClaudeQuota(claudeDir, nowMs) {
  const oauth = readClaudeOAuthMeta(claudeDir);

  if (memQuotaCache.raw && nowMs - memQuotaCache.fetchedAt < QUOTA_CACHE_TTL_MS) {
    return parseRawQuota(
      memQuotaCache.raw,
      oauth?.subscriptionType || memQuotaCache.subscriptionType,
      nowMs,
      memQuotaCache.fetchedAt
    );
  }

  const disk = loadDiskQuotaCache();
  if (disk && disk.raw && nowMs - disk.fetchedAt < QUOTA_CACHE_TTL_MS) {
    memQuotaCache = disk;
    return parseRawQuota(
      disk.raw,
      oauth?.subscriptionType || disk.subscriptionType,
      nowMs,
      disk.fetchedAt
    );
  }

  if (oauth?.accessToken) {
    const raw = await fetchClaudeUsageApi(oauth.accessToken);
    if (raw && (raw.five_hour || raw.seven_day)) {
      const entry = {
        fetchedAt: nowMs,
        raw,
        subscriptionType: oauth.subscriptionType || null,
      };
      memQuotaCache = entry;
      saveDiskQuotaCache(entry);
      return parseRawQuota(raw, entry.subscriptionType, nowMs, nowMs);
    }
  }

  const fallback = memQuotaCache.raw ? memQuotaCache : disk;
  if (fallback && fallback.raw) {
    memQuotaCache = {
      ...fallback,
      fetchedAt: Math.max(fallback.fetchedAt, nowMs - QUOTA_CACHE_TTL_MS + 60000),
    };
    return parseRawQuota(
      fallback.raw,
      oauth?.subscriptionType || fallback.subscriptionType,
      nowMs,
      fallback.fetchedAt
    );
  }

  return null;
}

function detectClaudeDesktopActivity() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const claudeDataRoot = path.join(localAppData, 'Claude-Data');
  let latestMs = 0;
  const dailyQuotaDelta = {};
  let lastSampleSd = null;
  let lastSampleTs = 0;

  try {
    if (!fs.existsSync(claudeDataRoot)) {
      return { latestMs: 0, dailyQuotaDelta, lastSampleSd, lastSampleTs };
    }
    for (const ent of fs.readdirSync(claudeDataRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const profileDir = path.join(claudeDataRoot, ent.name);
      for (const rel of ['last-run-marks.json', 'Preferences', 'plan-usage-history.json']) {
        const p = path.join(profileDir, rel);
        try {
          if (fs.existsSync(p)) {
            const mt = fs.statSync(p).mtimeMs;
            if (mt > latestMs) latestMs = mt;
          }
        } catch {}
      }
      const histPath = path.join(profileDir, 'plan-usage-history.json');
      try {
        if (fs.existsSync(histPath)) {
          const hist = JSON.parse(fs.readFileSync(histPath, 'utf8'));
          const samples = Array.isArray(hist?.samples) ? hist.samples : [];
          let prev = null;
          for (const s of samples) {
            const t = Number(s?.t || 0);
            const fh = Number(s?.u?.fh || 0);
            const sd = Number(s?.u?.sd || 0);
            if (!t) continue;
            if (t >= lastSampleTs) {
              lastSampleTs = t;
              lastSampleSd = sd;
            }
            const dateKey = toLocalDateKey(t);
            if (!dateKey) continue;
            let delta = 0;
            if (!prev) {
              delta = sd > 0 ? sd : fh > 0 ? Math.round(fh * 0.2) : 0;
            } else {
              const prevSd = Number(prev?.u?.sd || 0);
              if (sd > prevSd) delta = sd - prevSd;
              else if (sd < prevSd && sd > 0) delta = sd;
            }
            if (delta > 0) {
              dailyQuotaDelta[dateKey] = (dailyQuotaDelta[dateKey] || 0) + delta;
            }
            prev = s;
          }
        }
      } catch {}
    }
  } catch {}
  return { latestMs, dailyQuotaDelta, lastSampleSd, lastSampleTs };
}

function cleanProjectDirName(filePath) {
  const parent = path.basename(path.dirname(filePath));
  return parent.replace(/^C--Users-[^-]+-?/i, '').replace(/--+/g, '/').replace(/^-|-$/g, '') || 'Claude';
}

function parseClaudeFile(filePath, st) {
  const cached = fileCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.result;
  }

  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { messages: [], lastTs: 0, lastModel: null, title: cleanProjectDirName(filePath) };
  }

  const byId = new Map();
  let anonymousIdx = 0;
  let lastTs = 0;
  let lastModel = null;
  let firstUserSnippet = null;

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    if (!firstUserSnippet && line.indexOf('"user"') !== -1 && line.indexOf('"content"') !== -1) {
      try {
        const uo = JSON.parse(line);
        if (uo.type === 'user' && uo.message?.content) {
          const c = uo.message.content;
          let txt = '';
          if (typeof c === 'string') txt = c;
          else if (Array.isArray(c)) {
            const tb = c.find((x) => x && x.type === 'text' && typeof x.text === 'string');
            if (tb) txt = tb.text;
          }
          txt = txt.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          if (txt && txt.length >= 2) firstUserSnippet = txt.slice(0, 36);
        }
      } catch {}
    }

    if (line.indexOf('"usage"') === -1 || line.indexOf('"assistant"') === -1) {
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type !== 'assistant') continue;
    const msg = obj.message;
    if (!msg || typeof msg !== 'object' || !msg.usage) continue;
    const model = msg.model || '';
    if (!model || model === '<synthetic>') continue;

    const u = msg.usage;
    const input = Number(u.input_tokens || 0);
    const cacheWrite = Number(u.cache_creation_input_tokens || 0);
    const cacheWrite1h = Number(u.cache_creation?.ephemeral_1h_input_tokens || 0);
    const cacheWrite5m = Number(u.cache_creation?.ephemeral_5m_input_tokens || 0);
    const cacheRead = Number(u.cache_read_input_tokens || 0);
    const output = Number(u.output_tokens || 0);
    const thinking = Number(u.output_tokens_details?.thinking_tokens || 0);
    const ts = obj.timestamp ? Date.parse(obj.timestamp) : st.mtimeMs;
    const costOverride = typeof obj.costUSD === 'number' ? obj.costUSD : null;

    if (ts > lastTs) {
      lastTs = ts;
      lastModel = model;
    }

    const msgId = msg.id || `${filePath}#${anonymousIdx++}`;
    const prev = byId.get(msgId);
    if (!prev) {
      byId.set(msgId, {
        id: msgId,
        ts,
        model,
        input,
        cacheWrite,
        cacheWrite1h,
        cacheWrite5m,
        cacheRead,
        output,
        thinking,
        costOverride,
      });
    } else {
      prev.ts = Math.max(prev.ts, ts);
      prev.input = Math.max(prev.input, input);
      prev.cacheWrite = Math.max(prev.cacheWrite, cacheWrite);
      prev.cacheWrite1h = Math.max(prev.cacheWrite1h, cacheWrite1h);
      prev.cacheWrite5m = Math.max(prev.cacheWrite5m, cacheWrite5m);
      prev.cacheRead = Math.max(prev.cacheRead, cacheRead);
      prev.output = Math.max(prev.output, output);
      prev.thinking = Math.max(prev.thinking, thinking);
      if (costOverride !== null) prev.costOverride = costOverride;
    }
  }

  const messages = [];
  for (const m of byId.values()) {
    const total = m.input + m.cacheWrite + m.cacheRead + m.output;
    if (total <= 0) continue;
    const costUSD =
      m.costOverride !== null
        ? m.costOverride
        : estimateCostUSD(m.model, {
            input: m.input,
            cacheWrite: m.cacheWrite,
            cacheWrite1h: m.cacheWrite1h,
            cacheWrite5m: m.cacheWrite5m,
            cacheRead: m.cacheRead,
            output: m.output,
          });
    messages.push({
      ...m,
      dateKey: toLocalDateKey(m.ts),
      total,
      costUSD,
    });
  }

  const proj = cleanProjectDirName(filePath);
  const title = firstUserSnippet ? `${proj} · ${firstUserSnippet}` : `${proj} · ${path.basename(filePath, '.jsonl').slice(0, 8)}`;
  const result = { messages, lastTs, lastModel, title: title.slice(0, 44) };
  fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}

function readClaudeSettingsModel(claudeDir) {
  try {
    const p = path.join(claudeDir, 'settings.json');
    if (!fs.existsSync(p)) return null;
    const s = JSON.parse(fs.readFileSync(p, 'utf8'));
    return s.model || null;
  } catch {
    return null;
  }
}

async function collectClaude(now = new Date()) {
  const home = os.homedir();
  const claudeDir = path.join(home, '.claude');
  const files = walkJsonlFiles(path.join(claudeDir, 'projects'));

  const nowMs = now.getTime();
  const liveQuota = await fetchLiveClaudeQuota(claudeDir, nowMs);

  const fiveHoursAgo = nowMs - 5 * 3600 * 1000;
  const oneDayAgo = nowMs - 24 * 3600 * 1000;
  const sevenDaysAgo = nowMs - 7 * 86400 * 1000;
  const thirtyDaysAgo = nowMs - 30 * 86400 * 1000;
  const todayKey = toLocalDateKey(now);

  const dailyMap = {};
  const modelMap = {};
  const sessionList = [];

  // STRICTLY MEASURED LOCAL CLI TOTALS (Cowork estimate is kept completely separate!)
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

  let curWindowCliTokens = 0;
  let curWindowCliCostUSD = 0;
  const winStartMs = liveQuota?.windowStartedAtMs || 0;

  let lastActivityMs = 0;
  let lastModel = null;

  let cliInputDenom = 0;
  let cliCacheRead = 0;
  let cliCacheWrite = 0;
  let cliOutput = 0;
  let cliThinking = 0;
  let cacheSavingsUSD = 0;

  const seenPaths = new Set(files);
  for (const k of fileCache.keys()) {
    if (!seenPaths.has(k)) fileCache.delete(k);
  }

  const globalSeen = new Set();

  for (const filePath of files) {
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      continue;
    }
    const parsed = parseClaudeFile(filePath, st);
    if (parsed.lastTs > lastActivityMs) {
      lastActivityMs = parsed.lastTs;
      lastModel = parsed.lastModel;
    }

    let sTot = 0;
    let sInDenom = 0;
    let sCr = 0;
    let sCost = 0;
    let sTurns = 0;

    for (const m of parsed.messages) {
      if (!m.dateKey) continue;
      if (m.id.startsWith('msg_') && globalSeen.has(m.id)) continue;
      globalSeen.add(m.id);

      const dBucket = ensureDailyBucket(dailyMap, m.dateKey);
      dBucket.total += m.total;
      dBucket.input += m.input;
      dBucket.output += m.output;
      dBucket.cacheRead += m.cacheRead;
      dBucket.cacheWrite += m.cacheWrite;
      dBucket.thinking += m.thinking;
      dBucket.costUSD += m.costUSD;
      dBucket.calls += 1;

      const mBucket = ensureModelBucket(modelMap, m.model, m.model);
      mBucket.total += m.total;
      mBucket.input += m.input;
      mBucket.output += m.output;
      mBucket.cacheRead += m.cacheRead;
      mBucket.cacheWrite += m.cacheWrite;
      mBucket.thinking += m.thinking;
      mBucket.costUSD += m.costUSD;
      mBucket.calls += 1;

      totalTokens += m.total;
      totalCostUSD += m.costUSD;
      totalCalls += 1;

      cliInputDenom += m.input + m.cacheWrite + m.cacheRead;
      cliCacheRead += m.cacheRead;
      cliCacheWrite += m.cacheWrite;
      cliOutput += m.output;
      cliThinking += m.thinking;
      cacheSavingsUSD += estimateCacheSavingsUSD(m.model, m.cacheRead);

      sTot += m.total;
      sInDenom += m.input + m.cacheWrite + m.cacheRead;
      sCr += m.cacheRead;
      sCost += m.costUSD;
      sTurns += 1;

      if (winStartMs > 0 && m.ts >= winStartMs) {
        curWindowCliTokens += m.total;
        curWindowCliCostUSD += m.costUSD;
      }

      if (m.ts >= fiveHoursAgo) {
        win5hTokens += m.total;
        win5hCostUSD += m.costUSD;
        win5hCalls += 1;
      }
      if (m.ts >= oneDayAgo) {
        day1Tokens += m.total;
        day1CostUSD += m.costUSD;
      }
      if (m.ts >= sevenDaysAgo) {
        day7Tokens += m.total;
        day7CostUSD += m.costUSD;
      }
      if (m.ts >= thirtyDaysAgo) {
        day30Tokens += m.total;
        day30CostUSD += m.costUSD;
      }
    }

    if (sTot > 0) {
      sessionList.push({
        id: path.basename(filePath, '.jsonl'),
        title: parsed.title,
        agentId: 'claude',
        agentName: 'Claude',
        accent: '#F59E0B',
        model: parsed.lastModel || 'claude',
        totalTokens: sTot,
        turns: sTurns,
        cacheReadPercent: sInDenom > 0 ? Number(((sCr / sInDenom) * 100).toFixed(1)) : null,
        costUSD: sCost,
        lastDate: parsed.lastTs ? toLocalDateKey(parsed.lastTs) : '',
      });
    }
  }

  // Unified full-scope calibration: merge Cowork into Claude totals using official Opus 5.5 API rate
  // Cross-anchored with local CLI measurement & SemiAnalysis (2026.12) $20 Pro = 58.9x ($1,178/mo ~= $272/full week)
  const measuredCliTokens = totalTokens;
  const measuredCliCostUSD = totalCostUSD;

  let tokensPer1Pct = 7_610_000;
  let costPer1Pct = 3.35; // $3.35/1% ~= $335/wk at Opus 5.5 ($4/$5·8/$0.2/$20), matching SemiAnalysis 58.9x ($272/wk)
  let calibrationSource = '本机 Opus 5.5 实测 (274M÷36%周额 ≈ 7.6M/1%) · 对标 SemiAnalysis $20档 58.9x';

  if (liveQuota?.claudeCodePctOfLimit >= 3 && curWindowCliTokens > 0) {
    const rawT = curWindowCliTokens / liveQuota.claudeCodePctOfLimit;
    const rawC = curWindowCliCostUSD / liveQuota.claudeCodePctOfLimit;
    if (rawT >= 1_000_000 && rawT <= 35_000_000) {
      tokensPer1Pct = rawT;
      costPer1Pct = rawC;
      const startDay = liveQuota.windowStartedAt ? liveQuota.windowStartedAt.slice(5, 10) : '本周期';
      calibrationSource = `本周期(${startDay}起)实测 ${(curWindowCliTokens / 1e6).toFixed(1)}M ÷ ${liveQuota.claudeCodePctOfLimit}%周额 (1% ≈ ${(rawT / 1e6).toFixed(1)}M / $${rawC.toFixed(2)}) · 对标 SemiAnalysis 58.9x`;
    }
  }

  const desktopInfo = detectClaudeDesktopActivity();
  const desktopActivityMs = desktopInfo.latestMs;
  const dailyQuotaDelta = { ...desktopInfo.dailyQuotaDelta };

  if (liveQuota?.secondary && !liveQuota.secondary.expired && desktopInfo.lastSampleSd !== null) {
    const curSd = liveQuota.secondary.usedPercent;
    const prevSd = desktopInfo.lastSampleSd;
    const liveDelta = curSd >= prevSd ? curSd - prevSd : curSd;
    if (liveDelta >= 0.5) {
      dailyQuotaDelta[todayKey] = (dailyQuotaDelta[todayKey] || 0) + Math.round(liveDelta * 10) / 10;
    }
  }

  const todayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let coworkTotalEstTokens = 0;
  let coworkTotalEstCost = 0;
  let coworkDay30EstTokens = 0;
  let coworkDay30EstCost = 0;
  let totalWeeklyPctConsumed = 0;

  for (const [dateKey, deltaPct] of Object.entries(dailyQuotaDelta)) {
    if (!(deltaPct > 0)) continue;
    totalWeeklyPctConsumed += deltaPct;
    const dBucket = ensureDailyBucket(dailyMap, dateKey);
    dBucket.quotaDeltaPct = (dBucket.quotaDeltaPct || 0) + deltaPct;

    const impliedTokens = Math.round(deltaPct * tokensPer1Pct);
    const impliedCost = deltaPct * costPer1Pct;
    const extraTokens = Math.max(0, impliedTokens - dBucket.total);
    const extraCost = Math.max(0, impliedCost - dBucket.costUSD);

    if (extraTokens > 0) {
      // Include Cowork in Claude totals & daily charts for fair cross-agent comparison (while keeping transparent split)
      dBucket.total += extraTokens;
      dBucket.costUSD += extraCost;
      dBucket.coworkEstTokens = (dBucket.coworkEstTokens || 0) + extraTokens;

      coworkTotalEstTokens += extraTokens;
      coworkTotalEstCost += extraCost;
      totalTokens += extraTokens;
      totalCostUSD += extraCost;

      const dayDt = new Date(`${dateKey}T12:00:00`);
      const diffDays = Math.floor(
        (todayDate.getTime() - new Date(dayDt.getFullYear(), dayDt.getMonth(), dayDt.getDate()).getTime()) / 86400000
      );
      if (diffDays <= 0) {
        day1Tokens += extraTokens;
        day1CostUSD += extraCost;
      }
      if (diffDays <= 6) {
        day7Tokens += extraTokens;
        day7CostUSD += extraCost;
      }
      if (diffDays <= 29) {
        day30Tokens += extraTokens;
        day30CostUSD += extraCost;
        coworkDay30EstTokens += extraTokens;
        coworkDay30EstCost += extraCost;
      }
    }
  }

  if (coworkTotalEstTokens > 0) {
    const primaryModel = Object.values(modelMap).sort((a, b) => b.total - a.total)[0]?.label || 'claude-opus-5-5';
    const cwBucket = ensureModelBucket(modelMap, 'cowork-calibrated', `${primaryModel} (Cowork 推算)`);
    cwBucket.total += coworkTotalEstTokens;
    cwBucket.costUSD += coworkTotalEstCost;
    cwBucket.calls += Object.keys(dailyQuotaDelta).length;
  }

  const settingsModel = readClaudeSettingsModel(claudeDir);
  const models = Object.values(modelMap).sort((a, b) => b.total - a.total);
  const topSessions = sessionList.sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 10);

  const fiveHourStartedMs =
    liveQuota?.primary && !liveQuota.primary.expired && liveQuota.primary.usedPercent > 0 && liveQuota.primary.resetsAt
      ? (liveQuota.primary.resetsAt - 5 * 3600) * 1000
      : 0;
  const effectiveLastMs = Math.max(
    lastActivityMs,
    desktopActivityMs > fiveHourStartedMs ? desktopActivityMs : 0,
    fiveHourStartedMs
  );
  const isActive = effectiveLastMs > 0 && nowMs - effectiveLastMs < 180 * 1000;
  const hasLive = Boolean(liveQuota && (liveQuota.primary || liveQuota.secondary));

  const cacheHitPercent = cliInputDenom > 0 ? Number(((cliCacheRead / cliInputDenom) * 100).toFixed(1)) : null;
  const thinkingPercent = cliOutput > 0 && cliThinking > 0 ? Number(((cliThinking / cliOutput) * 100).toFixed(1)) : null;

  return {
    id: 'claude',
    name: 'Claude',
    subtitle: 'Claude',
    accent: '#F59E0B',
    available: fs.existsSync(claudeDir) && (files.length > 0 || hasLive || coworkTotalEstTokens > 0),
    isActive,
    lastActivityMs: effectiveLastMs || null,
    account: {
      plan: 'Claude',
      detail: '5h + 7d 实时额度 · 含 Cowork 全口径',
      badge: 'Claude',
      sessions: files.length,
      activeModel: lastModel || settingsModel || (models[0] ? models[0].label : '—'),
    },
    metrics: {
      cacheHitPercent,
      cacheSavingsUSD,
      thinkingPercent,
      avgTps: null,
      avgStreamTps: null,
      avgTtft: null,
      cliRealTokens: measuredCliTokens,
      cliRealCostUSD: measuredCliCostUSD,
      totalInputForHit: cliInputDenom,
      totalCacheReadForHit: cliCacheRead,
    },
    coworkEstimate:
      coworkTotalEstTokens > 0
        ? {
            includedInTotal: true,
            cliMeasuredTokens: measuredCliTokens,
            cliMeasuredCostUSD: measuredCliCostUSD,
            totalTokens: coworkTotalEstTokens,
            day30Tokens: coworkDay30EstTokens,
            totalCostUSD: coworkTotalEstCost,
            day30CostUSD: coworkDay30EstCost,
            tokensPer1Pct: Math.round(tokensPer1Pct),
            costPer1Pct: Number(costPer1Pct.toFixed(2)),
            weeklyPctConsumed: Math.round(totalWeeklyPctConsumed * 10) / 10,
            calibrationSource,
          }
        : null,
    quota: {
      hasLivePercent: hasLive,
      mode: hasLive ? 'rate_limits' : 'window_activity',
      heroWindow: 'secondary',
      primaryShort: '5h',
      primaryLabel: '5 小时额度',
      primary: liveQuota?.primary || null,
      secondaryShort: '周',
      secondaryLabel: '每周额度 (7天)',
      secondary: liveQuota?.secondary || null,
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

module.exports = { collectClaude };
