'use strict';

const shell = document.getElementById('island-shell');
const pillView = document.getElementById('pill-view');
const tooltipEl = document.getElementById('tooltip');

let currentData = null;
let activeTab = 'overview'; // overview | antigravity | codex | claude
let chartMode = 'cost'; // cost | tokens
let bottomMode = 'models'; // models | sessions
let isExpanded = true;
let isPinned = false;
let hoverExpandTimer = null;
let hoverCollapseTimer = null;

function fmtTokens(n) {
  const num = Number(n || 0);
  if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
  if (num >= 1e6) return `${(num / 1e6).toFixed(num >= 1e8 ? 0 : 1)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(num >= 1e5 ? 0 : 1)}K`;
  return String(Math.round(num));
}

function fmtUSD(n) {
  const num = Number(n || 0);
  if (num >= 1000) return `$${Math.round(num).toLocaleString('en-US')}`;
  if (num >= 100) return `$${num.toFixed(0)}`;
  if (num >= 10) return `$${num.toFixed(1)}`;
  return `$${num.toFixed(2)}`;
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  if (s <= 0) return '已重置';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}天${h}时重置`;
  if (h > 0) return `${h}时${m}分重置`;
  return `${Math.max(1, m)}分重置`;
}

function fmtRelativeTime(ms) {
  if (!ms) return '无记录';
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60000) return '刚刚活跃';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return `${Math.floor(diff / 86400000)} 天前`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showTooltip(ev, html) {
  tooltipEl.innerHTML = html;
  tooltipEl.classList.remove('hidden');
  const pad = 10;
  const rect = tooltipEl.getBoundingClientRect();
  let x = ev.clientX + 12;
  let y = ev.clientY - rect.height - 10;
  if (x + rect.width > window.innerWidth - pad) {
    x = window.innerWidth - rect.width - pad;
  }
  if (y < pad) y = ev.clientY + 14;
  tooltipEl.style.left = `${Math.max(pad, x)}px`;
  tooltipEl.style.top = `${y}px`;
}

function hideTooltip() {
  tooltipEl.classList.add('hidden');
}

async function applyExpanded(expanded, pinned = isPinned) {
  isExpanded = expanded;
  isPinned = pinned;
  shell.classList.toggle('expanded', isExpanded);
  shell.classList.toggle('collapsed', !isExpanded);
  document.getElementById('btn-pin').classList.toggle('active', isPinned);
  if (!isExpanded) hideTooltip();
  await window.agentPulse.setIslandState({ expanded: isExpanded, pinned: isPinned });
}

function getHeroAndSubWindows(agent) {
  const q = agent.quota || {};
  if (!q.hasLivePercent) return { hero: null, heroLabel: '', sub: null, subLabel: '' };
  if (q.heroWindow === 'primary' && q.primary) {
    return {
      hero: q.primary,
      heroLabel: q.primaryLabel || '5 小时额度',
      sub: q.secondary || null,
      subLabel: q.secondaryLabel || '副窗口额度',
    };
  }
  const hero = q.secondary || q.primary;
  const heroLabel = q.secondary ? (q.secondaryLabel || '每周额度 (7天)') : (q.primaryLabel || '5 小时额度');
  const sub = q.secondary ? (q.primary || null) : null;
  const subLabel = q.primaryLabel || '5 小时额度';
  return { hero, heroLabel, sub, subLabel };
}

function formatDualQuotaSummary(agent) {
  const q = agent.quota || {};
  if (!q.hasLivePercent) return '额度待同步';
  const parts = [];
  if (q.primary) {
    const pShort = q.id === 'antigravity' ? '5h' : (q.primaryShort === 'Gemini 5h' ? '5h' : (q.primaryShort || '5h'));
    parts.push(`${pShort} ${Math.round(q.primary.remainingPercent)}%`);
  }
  if (q.secondary) {
    const sShort = q.secondaryShort === 'Claude 池' ? '副池' : (q.secondaryShort || '周');
    parts.push(`${sShort} ${Math.round(q.secondary.remainingPercent)}%`);
  }
  return parts.length ? parts.join(' · ') : '额度待同步';
}

function formatPillQuota(agent) {
  const { hero } = getHeroAndSubWindows(agent);
  if (hero) return `剩 ${Math.round(hero.remainingPercent)}%`;
  return '—';
}

function renderPill(data) {
  const ag = data.agents.antigravity;
  const cx = data.agents.codex;
  const cc = data.agents.claude;

  document.getElementById('global-orb').classList.toggle('active', data.overview.isActive);
  document.getElementById('pill-dot-ag').classList.toggle('live', ag.isActive);
  document.getElementById('pill-dot-cx').classList.toggle('live', cx.isActive);
  document.getElementById('pill-dot-cc').classList.toggle('live', cc.isActive);

  document.getElementById('pill-val-ag').textContent = formatPillQuota(ag);
  document.getElementById('pill-val-cx').textContent = formatPillQuota(cx);
  document.getElementById('pill-val-cc').textContent = formatPillQuota(cc);
}

function renderHeroOverview(data) {
  const ov = data.overview;
  const total30 = Math.max(1, ov.summary.day30Tokens);
  const segs = ov.shares
    .map((s) => {
      const pct = Math.max(s.day30Tokens > 0 ? 3 : 0, (s.day30Tokens / total30) * 100);
      return `<div class="stacked-seg" style="width:${pct.toFixed(1)}%;background:${s.accent}" title="${escapeHtml(s.name)}: ${fmtTokens(s.day30Tokens)}"></div>`;
    })
    .join('');

  document.getElementById('hero-quota-card').innerHTML = `
    <div>
      <div class="hero-top-line">
        <span class="label-xs">三端汇总用量</span>
        <span class="label-sub">${ov.summary.totalCalls.toLocaleString('en-US')} 次调用</span>
      </div>
      <div class="quota-big-row">
        <div>
          <span class="quota-big">${fmtTokens(ov.summary.day30Tokens)}</span>
          <span class="quota-unit">近 30 天 Tokens</span>
        </div>
      </div>
      <div class="stacked-track">${segs}</div>
      <div class="sub-window-row">
        <span>7 天汇总</span>
        <span><strong>${fmtTokens(ov.summary.day7Tokens)}</strong> · ${fmtUSD(ov.summary.day7CostUSD)}</span>
      </div>
    </div>
    <div class="kpi-strip">
      <div class="kpi-item">
        <span class="label-sub">近 1 天</span>
        <span class="kpi-val">${fmtTokens(ov.summary.day1Tokens)}</span>
      </div>
      <div class="kpi-item">
        <span class="label-sub">近 30 天</span>
        <span class="kpi-val">${fmtTokens(ov.summary.day30Tokens)}</span>
      </div>
      <div class="kpi-item">
        <span class="label-sub">累计 Tokens</span>
        <span class="kpi-val">${fmtTokens(ov.summary.totalTokens)}</span>
      </div>
    </div>
  `;

  const ag = data.agents.antigravity;
  const cx = data.agents.codex;
  const cc = data.agents.claude;

  document.getElementById('hero-account-card').innerHTML = `
    <div>
      <div class="hero-top-line">
        <span class="label-xs">剩余额度总览</span>
        <span class="status-badge ${ov.isActive ? 'active' : ''}">${ov.isActive ? '● 活跃中' : '待机'}</span>
      </div>
      <div class="agent-mini-list">
        <div class="agent-mini-row" data-jump-card="antigravity">
          <span class="agent-mini-left"><span class="dot dot-ag ${ag.isActive ? 'live' : ''}"></span>AG</span>
          <span class="agent-mini-right">${formatDualQuotaSummary(ag)}</span>
        </div>
        <div class="agent-mini-row" data-jump-card="codex">
          <span class="agent-mini-left"><span class="dot dot-cx ${cx.isActive ? 'live' : ''}"></span>Codex</span>
          <span class="agent-mini-right">${formatDualQuotaSummary(cx)}</span>
        </div>
        <div class="agent-mini-row" data-jump-card="claude">
          <span class="agent-mini-left"><span class="dot dot-cc ${cc.isActive ? 'live' : ''}"></span>Claude</span>
          <span class="agent-mini-right">${formatDualQuotaSummary(cc)}</span>
        </div>
      </div>
    </div>
    <div class="account-foot">
      <span class="label-sub">点击行切单端详情</span>
      <span class="label-xs">${fmtUSD(ov.summary.totalCostUSD)}</span>
    </div>
  `;

  document.querySelectorAll('[data-jump-card]').forEach((el) => {
    el.addEventListener('click', () => {
      activeTab = el.dataset.jumpCard;
      renderAll();
    });
  });
}

function renderHeroAgent(agent) {
  let quotaTopHtml = '';
  const { hero, heroLabel, sub, subLabel } = getHeroAndSubWindows(agent);

  if (hero) {
    const fillClass = hero.remainingPercent <= 15 ? 'danger' : hero.remainingPercent <= 35 ? 'warn' : '';
    const subText = sub
      ? `${sub.expired ? '100% 剩余 (已重置)' : `${Math.round(sub.remainingPercent)}% 剩余 · ${fmtDuration(sub.secondsUntilReset)}`}`
      : '—';

    quotaTopHtml = `
      <div class="hero-top-line">
        <span class="label-xs">${escapeHtml(heroLabel)}</span>
        <span class="label-sub">${fmtDuration(hero.secondsUntilReset)}</span>
      </div>
      <div class="quota-big-row">
        <div>
          <span class="quota-big">${Math.round(hero.remainingPercent)}%</span>
          <span class="quota-unit">剩余</span>
        </div>
        <span class="label-sub">已用 ${Math.round(hero.usedPercent)}%</span>
      </div>
      <div class="progress-track">
        <div class="progress-fill ${fillClass}" style="width:${Math.max(2, hero.remainingPercent)}%"></div>
      </div>
      <div class="sub-window-row">
        <span>${escapeHtml(subLabel)}</span>
        <span><strong>${subText}</strong></span>
      </div>
    `;
  } else {
    const w5 = agent.quota.primaryTokens || 0;
    const w7 = agent.quota.secondaryTokens || 0;
    const pct5 = w7 > 0 ? Math.min(100, Math.max(w5 > 0 ? 6 : 0, (w5 / Math.max(w7 / 7, 1)) * 45)) : 0;
    quotaTopHtml = `
      <div class="hero-top-line">
        <span class="label-xs">${escapeHtml(agent.quota.primaryLabel)}活跃度</span>
        <span class="label-sub">${agent.quota.primaryCalls || 0} 次调用</span>
      </div>
      <div class="quota-big-row">
        <div>
          <span class="quota-big">${fmtTokens(w5)}</span>
          <span class="quota-unit">近 5h Tokens</span>
        </div>
        <span class="label-sub">${fmtUSD(agent.quota.primaryCostUSD)}</span>
      </div>
      <div class="progress-track">
        <div class="progress-fill" style="width:${pct5.toFixed(1)}%"></div>
      </div>
      <div class="sub-window-row">
        <span>7 天窗口</span>
        <span><strong>${fmtTokens(w7)}</strong> · ${fmtUSD(agent.quota.secondaryCostUSD)}</span>
      </div>
    `;
  }

  document.getElementById('hero-quota-card').innerHTML = `
    <div>${quotaTopHtml}</div>
    <div class="kpi-strip">
      <div class="kpi-item">
        <span class="label-sub">近 1 天</span>
        <span class="kpi-val">${fmtTokens(agent.summary.day1Tokens)}</span>
      </div>
      <div class="kpi-item">
        <span class="label-sub">近 30 天</span>
        <span class="kpi-val">${fmtTokens(agent.summary.day30Tokens)}</span>
      </div>
      <div class="kpi-item">
        <span class="label-sub">累计 Tokens</span>
        <span class="kpi-val">${fmtTokens(agent.summary.totalTokens)}</span>
      </div>
    </div>
  `;

  const extraStat = agent.account.avgTps
    ? `均速 ${agent.account.avgTps} tok/s`
    : `${agent.account.sessions} 个会话`;

  document.getElementById('hero-account-card').innerHTML = `
    <div>
      <div class="hero-top-line">
        <span class="label-xs">账户与计划</span>
        <span class="status-badge ${agent.isActive ? 'active' : ''}">${agent.isActive ? '● 活跃' : fmtRelativeTime(agent.lastActivityMs)}</span>
      </div>
      <div class="account-plan" title="${escapeHtml(agent.account.plan)}">${escapeHtml(agent.account.plan)}</div>
      <div class="account-detail">${escapeHtml(agent.account.detail)}</div>
      <div class="account-mid">
        <div class="model-chip-label">最近使用模型</div>
        <div class="model-chip-name" title="${escapeHtml(agent.account.activeModel)}">${escapeHtml(agent.account.activeModel)}</div>
      </div>
    </div>
    <div class="account-foot">
      <span class="label-sub">${escapeHtml(extraStat)}</span>
      <span class="label-xs">${agent.summary.totalCalls.toLocaleString('en-US')} 次</span>
    </div>
  `;
}

function renderTrendBars(entity) {
  const isCost = chartMode === 'cost';
  document.getElementById('trend-title').textContent = isCost ? '等值 API 价值' : '全口径 Token';
  document.getElementById('metric-30d').textContent = isCost
    ? fmtUSD(entity.summary.day30CostUSD)
    : fmtTokens(entity.summary.day30Tokens);
  document.getElementById('metric-1d').textContent = isCost
    ? fmtUSD(entity.summary.day1CostUSD)
    : fmtTokens(entity.summary.day1Tokens);

  const bars = entity.bars21 || [];
  const vals = bars.map((b) => (isCost ? b.costUSD : b.total));
  const maxVal = Math.max(0.0001, ...vals);

  const container = document.getElementById('daily-bars');
  container.innerHTML = '';
  bars.forEach((b, idx) => {
    const val = isCost ? b.costUSD : b.total;
    const pct = val > 0 ? Math.max(8, Math.round((val / maxVal) * 100)) : 5;
    const isPeak = val > 0 && val >= maxVal * 0.85;
    const isToday = idx === bars.length - 1;

    const col = document.createElement('div');
    col.className = 'bar-col';
    const rect = document.createElement('div');
    rect.className = `bar-rect${isToday ? ' today' : isPeak ? ' peak' : ''}`;
    rect.style.height = `${pct}%`;
    col.appendChild(rect);

    const tipHtml =
      `<div class="tt-date">${b.date}</div>
       <div class="tt-row">Tokens: ${fmtTokens(b.total)}${b.calls > 0 ? ` (${b.calls} 次)` : ''}</div>
       <div class="tt-row">等值 API 价值: ${fmtUSD(b.costUSD)}</div>` +
      (b.coworkEstTokens > 0
        ? `<div class="tt-row">其中 Cowork 推算: ${fmtTokens(b.coworkEstTokens)} (+${b.quotaDeltaPct}%周额)</div>`
        : '');
    col.addEventListener('mouseenter', (ev) => showTooltip(ev, tipHtml));
    col.addEventListener('mousemove', (ev) => showTooltip(ev, tipHtml));
    col.addEventListener('mouseleave', hideTooltip);
    container.appendChild(col);
  });
}

function renderHeatmap(entity) {
  const cells = entity.heatmap140 || [];
  const nonZero = cells.map((c) => c.total).filter((v) => v > 0).sort((a, b) => a - b);
  const q1 = nonZero[Math.floor(nonZero.length * 0.25)] || 1;
  const q2 = nonZero[Math.floor(nonZero.length * 0.55)] || 2;
  const q3 = nonZero[Math.floor(nonZero.length * 0.85)] || 3;

  const grid = document.getElementById('heatmap-grid');
  grid.innerHTML = '';

  cells.forEach((c) => {
    let lv = 0;
    if (c.total > 0) {
      if (c.total >= q3) lv = 4;
      else if (c.total >= q2) lv = 3;
      else if (c.total >= q1) lv = 2;
      else lv = 1;
    }
    const el = document.createElement('div');
    el.className = `hm-cell lv-${lv}`;
    el.addEventListener('mouseenter', (ev) => {
      const tipHtml =
        c.total > 0
          ? `<div class="tt-date">${c.date}</div>
             <div class="tt-row">Tokens: ${fmtTokens(c.total)}</div>
             <div class="tt-row">等值 API: ${fmtUSD(c.costUSD)}${c.calls > 0 ? ` · ${c.calls} 次` : ''}</div>` +
            (c.coworkEstTokens > 0
              ? `<div class="tt-row">含 Cowork 推算 ${fmtTokens(c.coworkEstTokens)} (+${c.quotaDeltaPct}%周额)</div>`
              : '')
          : `<div class="tt-date">${c.date}</div>
             <div class="tt-row">无活跃记录</div>`;
      showTooltip(ev, tipHtml);
    });
    el.addEventListener('mouseleave', hideTooltip);
    grid.appendChild(el);
  });

  // Render month labels across 20 weeks
  const monthsEl = document.getElementById('heatmap-months');
  const seenMonths = [];
  for (let i = 0; i < cells.length; i += 28) {
    const m = Number(cells[i].date.slice(5, 7));
    const label = `${m}月`;
    if (seenMonths[seenMonths.length - 1] !== label) seenMonths.push(label);
  }
  const lastM = cells.length ? `${Number(cells[cells.length - 1].date.slice(5, 7))}月` : '';
  if (lastM && seenMonths[seenMonths.length - 1] !== lastM) seenMonths.push(lastM);
  monthsEl.innerHTML = seenMonths.map((m) => `<span>${m}</span>`).join('');
}

function renderReminders(data) {
  const bar = document.getElementById('reminders-bar');
  const list = Array.isArray(data.reminders) ? data.reminders : [];
  if (!list.length) {
    bar.innerHTML = '';
    return;
  }
  bar.innerHTML = list
    .map(
      (r) => `
      <div class="rem-pill ${r.severity}" data-rem-agent="${escapeHtml(r.agentId)}" title="${escapeHtml(r.label)} · 到期日 ${escapeHtml(r.date)}">
        <span class="rem-left">
          <span class="dot" style="background:${r.accent}"></span>
          <span>${escapeHtml(r.label)} (${escapeHtml(r.shortDate)})</span>
        </span>
        <span class="rem-right">${escapeHtml(r.countdownText)}</span>
      </div>`
    )
    .join('');

  bar.querySelectorAll('[data-rem-agent]').forEach((el) => {
    el.addEventListener('click', () => {
      const target = el.dataset.remAgent;
      if (['antigravity', 'codex', 'claude'].includes(target)) {
        activeTab = target;
        renderAll();
      }
    });
  });
}

function renderCoworkEstimate(entity, tabId) {
  const row = document.getElementById('cowork-estimate-row');
  const est = entity.coworkEstimate;
  if (!est || (tabId !== 'claude' && tabId !== 'overview')) {
    row.classList.add('hidden');
    row.innerHTML = '';
    return;
  }
  row.classList.remove('hidden');
  row.innerHTML = `
    <div class="est-top">
      <span><span class="est-badge">全口径</span>Claude 已含 Cowork 推算（公平对比三端）</span>
      <span class="est-val">CLI ${fmtTokens(est.cliMeasuredTokens)} (${fmtUSD(est.cliMeasuredCostUSD)}) + Cowork ${fmtTokens(est.totalTokens)} (${fmtUSD(est.totalCostUSD)})</span>
    </div>
    <div class="est-src">标定：${escapeHtml(est.calibrationSource)} · 累计 ${est.weeklyPctConsumed}% 周额</div>
  `;
}

function renderBottomCard(entity, isOverview) {
  const listEl = document.getElementById('models-list');
  document.querySelectorAll('#bottom-mode-toggle .sub-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.bmode === bottomMode);
  });

  if (bottomMode === 'sessions') {
    const sessions = (entity.topSessions || []).slice(0, 10);
    document.getElementById('models-meta').textContent = `按单会话总量 Top ${sessions.length}`;
    if (!sessions.length) {
      listEl.innerHTML = `<div class="label-sub">暂无本地会话记录</div>`;
      return;
    }
    listEl.innerHTML = sessions
      .map((s, idx) => {
        const turnsTxt = s.turns ? `${s.turns} 轮` : '归档会话';
        const cacheTxt = s.cacheReadPercent !== null && s.cacheReadPercent !== undefined
          ? `缓存读 ${s.cacheReadPercent}%`
          : '无明细';
        const isLong = (s.turns && s.turns >= 100) || (s.cacheReadPercent !== null && s.cacheReadPercent >= 95);
        return `
          <div class="sess-row" title="${escapeHtml(s.title)} (${escapeHtml(s.model)} · ${escapeHtml(s.lastDate)})">
            <span class="sess-rank">#${idx + 1}</span>
            <div class="sess-main">
              <div class="sess-title">
                <span class="dot" style="background:${s.accent || 'var(--accent)'}"></span>
                <span>${escapeHtml(s.title)}</span>
              </div>
              <div class="sess-meta">
                <span class="${isLong ? 'hot' : ''}">${turnsTxt} · ${cacheTxt}</span> · ${escapeHtml(s.lastDate || s.model)}
              </div>
            </div>
            <div class="sess-nums">${fmtTokens(s.totalTokens)} · ${fmtUSD(s.costUSD)}</div>
          </div>`;
      })
      .join('');
    return;
  }

  const models = (entity.models || []).slice(0, 6);
  document.getElementById('models-meta').textContent = `Top ${models.length}`;
  if (models.length === 0) {
    listEl.innerHTML = `<div class="label-sub">暂无本地模型调用记录</div>`;
    return;
  }
  const maxTok = Math.max(1, models[0].total);
  listEl.innerHTML = models
    .map((m) => {
      const pct = Math.max(4, Math.round((m.total / maxTok) * 100));
      const dotColor = isOverview && m.accent ? m.accent : 'var(--accent)';
      return `
        <div class="model-row">
          <div class="model-name" title="${escapeHtml(m.label)}">
            <span class="dot" style="background:${dotColor}"></span>
            <span>${escapeHtml(m.label)}</span>
          </div>
          <div class="model-bar-bg">
            <div class="model-bar-fill" style="width:${pct}%;background:${dotColor}"></div>
          </div>
          <div class="model-nums">${fmtTokens(m.total)} · ${fmtUSD(m.costUSD)}</div>
        </div>
      `;
    })
    .join('');
}

function renderMetricsStrip(entity, tabId) {
  const m = entity.metrics || {};
  const bm = entity.valueBenchmark || null;
  const hitText = typeof m.cacheHitPercent === 'number' ? `${m.cacheHitPercent.toFixed(1)}%` : '—';
  const saveText = m.cacheSavingsUSD > 0 ? `省 ${fmtUSD(m.cacheSavingsUSD)}` : '—';

  let thirdLabel = '30天倍率';
  let thirdVal = '—';
  let thirdTip = '按官方 API 价值 ÷ 月订阅价核算（对照 SemiAnalysis 2026.12 基准）';
  if (bm) {
    if (tabId === 'overview') {
      thirdLabel = '三端回本';
      thirdVal = `${bm.roi20x}x`;
      thirdTip = `近30天三端等值API总价值 ÷ $60(三家$20档合计) = ${bm.roi20x}x`;
    } else {
      thirdLabel = '$20档倍率';
      thirdVal = `${bm.roi20x}x / ${bm.semiAnalysis20x}x`;
      thirdTip = `近30天等值API价值 ÷ $20 = ${bm.roi20x}x（SemiAnalysis $20档基准 ${bm.semiAnalysis20x}x，满额约$${bm.monthlyCap20USD}/月）`;
    }
  }

  document.getElementById('metrics-strip').innerHTML = `
    <div class="metric-chip" title="Prompt 缓存命中率（基于本地实测输入 Token）">
      <span class="metric-chip-k">缓存命中</span>
      <span class="metric-chip-v accent">${hitText}</span>
    </div>
    <div class="metric-chip" title="相比无缓存原价累计节省的估算费用">
      <span class="metric-chip-k">缓存节省</span>
      <span class="metric-chip-v">${saveText}</span>
    </div>
    <div class="metric-chip" title="${escapeHtml(thirdTip)}">
      <span class="metric-chip-k">${escapeHtml(thirdLabel)}</span>
      <span class="metric-chip-v">${escapeHtml(thirdVal)}</span>
    </div>
  `;
}

function renderAll() {
  if (!currentData) return;
  shell.setAttribute('data-accent', activeTab);

  // Sync tab button highlights
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeTab);
  });

  renderPill(currentData);
  renderReminders(currentData);

  if (activeTab === 'overview') {
    renderHeroOverview(currentData);
    renderMetricsStrip(currentData.overview, 'overview');
    renderCoworkEstimate(currentData.overview, 'overview');
    renderTrendBars(currentData.overview);
    renderHeatmap(currentData.overview);
    renderBottomCard(currentData.overview, true);
  } else {
    const ag = currentData.agents[activeTab];
    renderHeroAgent(ag);
    renderMetricsStrip(ag, activeTab);
    renderCoworkEstimate(ag, activeTab);
    renderTrendBars(ag);
    renderHeatmap(ag);
    renderBottomCard(ag, false);
  }

  const pf = currentData.pricingFootnotes?.[activeTab] || currentData.pricingFootnotes?.overview || '';
  const fpEl = document.getElementById('footer-pricing');
  fpEl.textContent = pf;
  fpEl.title = pf;
  document.getElementById('footer-updated').textContent = `更新于 ${currentData.updatedAtLocal}`;
}

// --- Interactions ---

// Hover expand / auto-collapse (unless pinned)
shell.addEventListener('mouseenter', () => {
  clearTimeout(hoverCollapseTimer);
  if (!isExpanded) {
    hoverExpandTimer = setTimeout(() => {
      applyExpanded(true, isPinned);
    }, 180);
  }
});

shell.addEventListener('mouseleave', () => {
  clearTimeout(hoverExpandTimer);
  hideTooltip();
  if (isExpanded && !isPinned) {
    hoverCollapseTimer = setTimeout(() => {
      applyExpanded(false, false);
    }, 450);
  }
});

// Clicking a mini-chip on the pill jumps directly to that agent and expands
pillView.querySelectorAll('[data-jump]').forEach((btn) => {
  btn.addEventListener('click', () => {
    clearTimeout(hoverExpandTimer);
    activeTab = btn.dataset.jump;
    renderAll();
    applyExpanded(true, isPinned);
  });
});

// Tab switches
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    renderAll();
  });
});

// Chart mode toggle ($ / Tokens)
document.getElementById('chart-mode-toggle').addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-mode]');
  if (!btn) return;
  chartMode = btn.dataset.mode;
  document.querySelectorAll('#chart-mode-toggle .mini-pill').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === chartMode);
  });
  renderAll();
});

// Bottom mode toggle (Models / Top 10 Sessions)
document.getElementById('bottom-mode-toggle').addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-bmode]');
  if (!btn) return;
  bottomMode = btn.dataset.bmode;
  renderAll();
});

// Pin / Refresh / Hide / Collapse buttons
document.getElementById('btn-pin').addEventListener('click', () => {
  applyExpanded(true, !isPinned);
});

document.getElementById('btn-refresh').addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  btn.classList.add('spinning');
  try {
    currentData = await window.agentPulse.refreshUsage();
    renderAll();
  } finally {
    setTimeout(() => btn.classList.remove('spinning'), 400);
  }
});

document.getElementById('btn-hide').addEventListener('click', () => {
  window.agentPulse.hideToTray();
});

document.getElementById('btn-collapse').addEventListener('click', () => {
  applyExpanded(false, false);
});

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && isExpanded && !isPinned) {
    applyExpanded(false, false);
  }
});

// Horizontal drag along top edge
function attachHorizontalDrag(el) {
  let dragging = false;
  let lastScreenX = 0;
  el.addEventListener('mousedown', (ev) => {
    if (ev.target.closest('button')) return;
    dragging = true;
    lastScreenX = ev.screenX;
  });
  window.addEventListener('mousemove', (ev) => {
    if (!dragging) return;
    const dx = ev.screenX - lastScreenX;
    if (dx !== 0) {
      lastScreenX = ev.screenX;
      window.agentPulse.dragMove(dx);
    }
  });
  window.addEventListener('mouseup', () => {
    dragging = false;
  });
}

attachHorizontalDrag(document.getElementById('pill-drag'));
attachHorizontalDrag(document.getElementById('panel-drag'));

// IPC sync
window.agentPulse.onUsageUpdate((payload) => {
  currentData = payload;
  renderAll();
});

window.agentPulse.onStateSync((state) => {
  isExpanded = Boolean(state.expanded);
  isPinned = Boolean(state.pinned);
  shell.classList.toggle('expanded', isExpanded);
  shell.classList.toggle('collapsed', !isExpanded);
  document.getElementById('btn-pin').classList.toggle('active', isPinned);
});

// Initial bootstrap
window.agentPulse.getUsage().then((data) => {
  currentData = data;
  renderAll();
});
