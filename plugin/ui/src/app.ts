import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

type TabId = "overview" | "antigravity" | "codex" | "claude";

interface DailyPoint {
  date: string;
  total: number;
  costUSD: number;
  calls: number;
  quotaDeltaPct?: number;
  coworkEstTokens?: number;
}

interface ModelRow {
  key: string;
  label: string;
  total: number;
  costUSD: number;
  calls: number;
  accent?: string;
}

interface UsagePayload {
  initialTab?: TabId;
  updatedAt: string;
  updatedAtLocal: string;
  reminders?: Array<{
    id: string;
    agentId: string;
    label: string;
    date: string;
    shortDate: string;
    accent: string;
    countdownText: string;
    severity: string;
  }>;
  pricingFootnotes?: Record<string, string>;
  overview: any;
  agents: Record<"antigravity" | "codex" | "claude", any>;
}

const rootEl = document.getElementById("root")!;
const tooltipEl = document.getElementById("tooltip")!;
const btnRefresh = document.getElementById("btn-refresh") as HTMLButtonElement;
const btnAskAi = document.getElementById("btn-ask-ai") as HTMLButtonElement;
const pollSelect = document.getElementById("poll-select") as HTMLSelectElement;

let currentData: UsagePayload | null = null;
let activeTab: TabId = "overview";
let chartMode: "cost" | "tokens" = "cost";
let bottomMode: "models" | "sessions" = "models";
let pollTimer: number | null = null;
let canSendMessage = false;

const app = new App({ name: "AgentPulse", version: "1.0.0" }, {});

function fmtTokens(n: number): string {
  const num = Number(n || 0);
  if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
  if (num >= 1e6) return `${(num / 1e6).toFixed(num >= 1e8 ? 0 : 1)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(num >= 1e5 ? 0 : 1)}K`;
  return String(Math.round(num));
}

function fmtUSD(n: number): string {
  const num = Number(n || 0);
  if (num >= 1000) return `$${Math.round(num).toLocaleString("en-US")}`;
  if (num >= 100) return `$${num.toFixed(0)}`;
  if (num >= 10) return `$${num.toFixed(1)}`;
  return `$${num.toFixed(2)}`;
}

function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  if (s <= 0) return "已重置";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}天${h}时重置`;
  if (h > 0) return `${h}时${m}分重置`;
  return `${Math.max(1, m)}分重置`;
}

function fmtRelative(ms: number | null): string {
  if (!ms) return "无记录";
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60000) return "刚刚活跃";
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return `${Math.floor(diff / 86400000)} 天前`;
}

function esc(str: unknown): string {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showTooltip(ev: MouseEvent, html: string) {
  tooltipEl.innerHTML = html;
  tooltipEl.classList.remove("hidden");
  const pad = 10;
  const rect = tooltipEl.getBoundingClientRect();
  let x = ev.clientX + 12;
  let y = ev.clientY - rect.height - 10;
  if (x + rect.width > window.innerWidth - pad) x = window.innerWidth - rect.width - pad;
  if (y < pad) y = ev.clientY + 14;
  tooltipEl.style.left = `${Math.max(pad, x)}px`;
  tooltipEl.style.top = `${y}px`;
}

function hideTooltip() {
  tooltipEl.classList.add("hidden");
}

function getHeroAndSubWindows(agent: any) {
  const q = agent.quota || {};
  if (!q.hasLivePercent) return { hero: null, heroLabel: "", sub: null, subLabel: "" };
  if (q.heroWindow === "primary" && q.primary) {
    return {
      hero: q.primary,
      heroLabel: q.primaryLabel || "5 小时额度",
      sub: q.secondary || null,
      subLabel: q.secondaryLabel || "副窗口额度",
    };
  }
  const hero = q.secondary || q.primary;
  const heroLabel = q.secondary ? (q.secondaryLabel || "每周额度 (7天)") : (q.primaryLabel || "5 小时额度");
  const sub = q.secondary ? (q.primary || null) : null;
  const subLabel = q.primaryLabel || "5 小时额度";
  return { hero, heroLabel, sub, subLabel };
}

function formatDualQuotaSummary(agent: any): string {
  const q = agent.quota || {};
  if (!q.hasLivePercent) return "额度待同步";
  const parts: string[] = [];
  if (q.primary) {
    const pShort = q.primaryShort === "Gemini 5h" ? "5h" : (q.primaryShort || "5h");
    parts.push(`${pShort} ${Math.round(q.primary.remainingPercent)}%`);
  }
  if (q.secondary) {
    const sShort = q.secondaryShort === "Claude 池" ? "副池" : (q.secondaryShort || "周");
    parts.push(`${sShort} ${Math.round(q.secondary.remainingPercent)}%`);
  }
  return parts.length ? parts.join(" · ") : "额度待同步";
}

function renderHeroOverview(data: UsagePayload) {
  const ov = data.overview;
  const total30 = Math.max(1, ov.summary.day30Tokens);
  const segs = ov.shares
    .map((s: any) => {
      const pct = Math.max(s.day30Tokens > 0 ? 3 : 0, (s.day30Tokens / total30) * 100);
      return `<div class="stacked-seg" style="width:${pct.toFixed(1)}%;background:${s.accent}" title="${esc(s.name)}: ${fmtTokens(s.day30Tokens)}"></div>`;
    })
    .join("");

  document.getElementById("hero-quota")!.innerHTML = `
    <div>
      <div class="row-between">
        <span class="label-xs">三端汇总用量</span>
        <span class="label-sub">${ov.summary.totalCalls.toLocaleString("en-US")} 次调用</span>
      </div>
      <div style="margin-top:6px">
        <span class="quota-big">${fmtTokens(ov.summary.day30Tokens)}</span>
        <span class="quota-unit">近 30 天 Tokens</span>
      </div>
      <div class="stacked-track">${segs}</div>
      <div class="sub-pill-row">
        <span>7 天三端合计</span>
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

  document.getElementById("hero-account")!.innerHTML = `
    <div>
      <div class="row-between" style="margin-bottom:8px">
        <span class="label-xs">剩余额度总览</span>
        <span class="status-badge ${ov.isActive ? "active" : ""}">${ov.isActive ? "● 活跃中" : "待机"}</span>
      </div>
      <div class="mini-agent-list">
        <div class="mini-agent-row" data-jump="antigravity">
          <span class="mini-agent-left"><span class="dot dot-ag ${ag.isActive ? "live" : ""}"></span>Antigravity</span>
          <span class="mini-agent-right">${formatDualQuotaSummary(ag)}</span>
        </div>
        <div class="mini-agent-row" data-jump="codex">
          <span class="mini-agent-left"><span class="dot dot-cx ${cx.isActive ? "live" : ""}"></span>Codex</span>
          <span class="mini-agent-right">${formatDualQuotaSummary(cx)}</span>
        </div>
        <div class="mini-agent-row" data-jump="claude">
          <span class="mini-agent-left"><span class="dot dot-cc ${cc.isActive ? "live" : ""}"></span>Claude</span>
          <span class="mini-agent-right">${formatDualQuotaSummary(cc)}</span>
        </div>
      </div>
    </div>
    <div class="row-between" style="padding-top:4px">
      <span class="label-sub">点击行切单端详情</span>
      <span class="label-xs">总估算 ${fmtUSD(ov.summary.totalCostUSD)}</span>
    </div>
  `;

  document.querySelectorAll<HTMLElement>("[data-jump]").forEach((el) => {
    el.addEventListener("click", () => {
      activeTab = el.dataset.jump as TabId;
      renderAll();
    });
  });
}

function renderHeroAgent(agent: any) {
  let topBlock = "";
  const { hero, heroLabel, sub, subLabel } = getHeroAndSubWindows(agent);

  if (hero) {
    const fillCls = hero.remainingPercent <= 15 ? "danger" : hero.remainingPercent <= 35 ? "warn" : "";
    const subStr = sub
      ? sub.expired
        ? "100% 剩余 (已重置)"
        : `${Math.round(sub.remainingPercent)}% 剩余 · ${fmtDuration(sub.secondsUntilReset)}`
      : "—";
    topBlock = `
      <div class="row-between">
        <span class="label-xs">${esc(heroLabel)}</span>
        <span class="label-sub">${fmtDuration(hero.secondsUntilReset)}</span>
      </div>
      <div class="row-between" style="margin-top:6px">
        <div>
          <span class="quota-big">${Math.round(hero.remainingPercent)}%</span>
          <span class="quota-unit">剩余</span>
        </div>
        <span class="label-sub">已用 ${Math.round(hero.usedPercent)}%</span>
      </div>
      <div class="progress-track">
        <div class="progress-fill ${fillCls}" style="width:${Math.max(2, hero.remainingPercent)}%"></div>
      </div>
      <div class="sub-pill-row">
        <span>${esc(subLabel)}</span>
        <span><strong>${subStr}</strong></span>
      </div>
    `;
  } else {
    const w5 = agent.quota.primaryTokens || 0;
    const w7 = agent.quota.secondaryTokens || 0;
    const pct = w7 > 0 ? Math.min(100, Math.max(w5 > 0 ? 6 : 0, (w5 / Math.max(w7 / 7, 1)) * 45)) : 0;
    topBlock = `
      <div class="row-between">
        <span class="label-xs">${esc(agent.quota.primaryLabel)}活跃度</span>
        <span class="label-sub">${agent.quota.primaryCalls || 0} 次调用</span>
      </div>
      <div class="row-between" style="margin-top:6px">
        <div>
          <span class="quota-big">${fmtTokens(w5)}</span>
          <span class="quota-unit">近 5h Tokens</span>
        </div>
        <span class="label-sub">${fmtUSD(agent.quota.primaryCostUSD)}</span>
      </div>
      <div class="progress-track">
        <div class="progress-fill" style="width:${pct.toFixed(1)}%"></div>
      </div>
      <div class="sub-pill-row">
        <span>7 天窗口</span>
        <span><strong>${fmtTokens(w7)}</strong> · ${fmtUSD(agent.quota.secondaryCostUSD)}</span>
      </div>
    `;
  }

  document.getElementById("hero-quota")!.innerHTML = `
    <div>${topBlock}</div>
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

  const extra = agent.account.avgTps
    ? `均速 ${agent.account.avgTps} tok/s`
    : `${agent.account.sessions} 个会话`;

  document.getElementById("hero-account")!.innerHTML = `
    <div>
      <div class="row-between">
        <span class="label-xs">账户与计划</span>
        <span class="status-badge ${agent.isActive ? "active" : ""}">${agent.isActive ? "● 活跃" : fmtRelative(agent.lastActivityMs)}</span>
      </div>
      <div class="account-plan">${esc(agent.account.plan)}</div>
      <div class="account-detail">${esc(agent.account.detail)}</div>
    </div>
    <div class="model-box">
      <div class="label-sub">最近使用模型</div>
      <div class="model-box-val">${esc(agent.account.activeModel)}</div>
    </div>
    <div class="row-between">
      <span class="label-sub">${esc(extra)}</span>
      <span class="label-xs">${agent.summary.totalCalls.toLocaleString("en-US")} 次调用</span>
    </div>
  `;
}

function renderBars(entity: any) {
  const isCost = chartMode === "cost";
  document.getElementById("trend-title")!.textContent = isCost ? "等值 API 价值" : "全口径 Token";
  document.getElementById("metric-30d")!.textContent = isCost
    ? fmtUSD(entity.summary.day30CostUSD)
    : fmtTokens(entity.summary.day30Tokens);
  document.getElementById("metric-1d")!.textContent = isCost
    ? fmtUSD(entity.summary.day1CostUSD)
    : fmtTokens(entity.summary.day1Tokens);

  const bars: DailyPoint[] = entity.bars21 || [];
  const vals = bars.map((b) => (isCost ? b.costUSD : b.total));
  const maxVal = Math.max(0.0001, ...vals);

  const wrap = document.getElementById("daily-bars")!;
  wrap.innerHTML = "";
  bars.forEach((b, idx) => {
    const val = isCost ? b.costUSD : b.total;
    const pct = val > 0 ? Math.max(8, Math.round((val / maxVal) * 100)) : 5;
    const isPeak = val > 0 && val >= maxVal * 0.85;
    const isToday = idx === bars.length - 1;

    const col = document.createElement("div");
    col.className = "bar-col";
    const rect = document.createElement("div");
    rect.className = `bar-rect${isToday ? " today" : isPeak ? " peak" : ""}`;
    rect.style.height = `${pct}%`;
    col.appendChild(rect);

    const extra = b.coworkEstTokens ? `<div class="tt-row">其中 Cowork 推算: ${fmtTokens(b.coworkEstTokens)} (+${b.quotaDeltaPct || 0}%周额)</div>` : "";
    const tipHtml = `<div class="tt-date">${b.date}</div><div class="tt-row">Tokens: ${fmtTokens(b.total)}${b.calls > 0 ? ` (${b.calls} 次)` : ""}</div><div class="tt-row">等值 API 价值: ${fmtUSD(b.costUSD)}</div>${extra}`;
    col.addEventListener("mouseenter", (ev) => showTooltip(ev, tipHtml));
    col.addEventListener("mousemove", (ev) => showTooltip(ev, tipHtml));
    col.addEventListener("mouseleave", hideTooltip);
    wrap.appendChild(col);
  });
}

function renderHeatmap(entity: any) {
  const cells: DailyPoint[] = entity.heatmap140 || [];
  const nonZero = cells.map((c) => c.total).filter((v) => v > 0).sort((a, b) => a - b);
  const q1 = nonZero[Math.floor(nonZero.length * 0.25)] || 1;
  const q2 = nonZero[Math.floor(nonZero.length * 0.55)] || 2;
  const q3 = nonZero[Math.floor(nonZero.length * 0.85)] || 3;

  const grid = document.getElementById("heatmap-grid")!;
  grid.innerHTML = "";
  cells.forEach((c) => {
    let lv = 0;
    if (c.total > 0) {
      if (c.total >= q3) lv = 4;
      else if (c.total >= q2) lv = 3;
      else if (c.total >= q1) lv = 2;
      else lv = 1;
    }
    const el = document.createElement("div");
    el.className = `hm-cell lv-${lv}`;
    const tipHtml =
      c.total > 0
        ? `<div class="tt-date">${c.date}</div><div class="tt-row">Tokens: ${fmtTokens(c.total)}</div><div class="tt-row">等值 API: ${fmtUSD(c.costUSD)}${c.calls > 0 ? ` · ${c.calls} 次` : ""}</div>${c.coworkEstTokens ? `<div class="tt-row">含 Cowork 推算 ${fmtTokens(c.coworkEstTokens)} (+${c.quotaDeltaPct || 0}%周额)</div>` : ""}`
        : `<div class="tt-date">${c.date}</div><div class="tt-row">无活跃记录</div>`;
    el.addEventListener("mouseenter", (ev) => showTooltip(ev, tipHtml));
    el.addEventListener("mouseleave", hideTooltip);
    grid.appendChild(el);
  });

  const monthsEl = document.getElementById("heatmap-months")!;
  const labels: string[] = [];
  for (let i = 0; i < cells.length; i += 28) {
    const m = `${Number(cells[i].date.slice(5, 7))}月`;
    if (labels[labels.length - 1] !== m) labels.push(m);
  }
  const lastM = cells.length ? `${Number(cells[cells.length - 1].date.slice(5, 7))}月` : "";
  if (lastM && labels[labels.length - 1] !== lastM) labels.push(lastM);
  monthsEl.innerHTML = labels.map((m) => `<span>${m}</span>`).join("");
}

function renderReminders(data: UsagePayload) {
  const bar = document.getElementById("reminders-bar")!;
  const list = data.reminders || [];
  if (!list.length) {
    bar.innerHTML = "";
    return;
  }
  bar.innerHTML = list
    .map(
      (r) => `
      <div class="rem-pill ${r.severity}" data-rem-agent="${esc(r.agentId)}" title="${esc(r.label)} · 到期日 ${esc(r.date)}">
        <span class="rem-left">
          <span class="dot" style="background:${r.accent}"></span>
          <span>${esc(r.label)} (${esc(r.shortDate)})</span>
        </span>
        <span class="rem-right">${esc(r.countdownText)}</span>
      </div>`
    )
    .join("");
  bar.querySelectorAll<HTMLElement>("[data-rem-agent]").forEach((el) => {
    el.addEventListener("click", () => {
      const target = el.dataset.remAgent as TabId;
      if (["antigravity", "codex", "claude"].includes(target)) {
        activeTab = target;
        renderAll();
      }
    });
  });
}

function renderCoworkEstimate(entity: any, tabId: TabId) {
  const row = document.getElementById("cowork-estimate-row")!;
  const est = entity.coworkEstimate;
  if (!est || (tabId !== "claude" && tabId !== "overview")) {
    row.classList.add("hidden");
    row.innerHTML = "";
    return;
  }
  row.classList.remove("hidden");
  row.innerHTML = `
    <div class="est-top">
      <span><span class="est-badge">全口径</span>Claude 已含 Cowork 推算（公平对比三端）</span>
      <span class="est-val">CLI ${fmtTokens(est.cliMeasuredTokens)} (${fmtUSD(est.cliMeasuredCostUSD)}) + Cowork ${fmtTokens(est.totalTokens)} (${fmtUSD(est.totalCostUSD)})</span>
    </div>
    <div class="est-src">标定：${esc(est.calibrationSource)} · 累计 ${est.weeklyPctConsumed}% 周额</div>
  `;
}

function renderBottomCard(entity: any, isOverview: boolean) {
  const listEl = document.getElementById("models-list")!;
  document.querySelectorAll<HTMLButtonElement>("#bottom-mode-toggle .sub-tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.bmode === bottomMode);
  });

  if (bottomMode === "sessions") {
    const sessions: any[] = (entity.topSessions || []).slice(0, 10);
    document.getElementById("models-meta")!.textContent = `单会话总量 Top ${sessions.length}`;
    if (!sessions.length) {
      listEl.innerHTML = `<div class="label-sub">暂无本地会话记录</div>`;
      return;
    }
    listEl.innerHTML = sessions
      .map((s, idx) => {
        const turnsTxt = s.turns ? `${s.turns} 轮` : "归档会话";
        const cacheTxt =
          s.cacheReadPercent !== null && s.cacheReadPercent !== undefined
            ? `缓存读 ${s.cacheReadPercent}%`
            : "无明细";
        const isLong =
          (s.turns && s.turns >= 100) || (s.cacheReadPercent !== null && s.cacheReadPercent >= 95);
        return `
          <div class="sess-row" title="${esc(s.title)} (${esc(s.model)} · ${esc(s.lastDate)})">
            <span class="sess-rank">#${idx + 1}</span>
            <div class="sess-main">
              <div class="sess-title">
                <span class="dot" style="background:${s.accent || "var(--accent)"}"></span>
                <span>${esc(s.title)}</span>
              </div>
              <div class="sess-meta">
                <span class="${isLong ? "hot" : ""}">${turnsTxt} · ${cacheTxt}</span> · ${esc(s.lastDate || s.model)}
              </div>
            </div>
            <div class="sess-nums">${fmtTokens(s.totalTokens)} · ${fmtUSD(s.costUSD)}</div>
          </div>`;
      })
      .join("");
    return;
  }

  const models: ModelRow[] = (entity.models || []).slice(0, 6);
  document.getElementById("models-meta")!.textContent = `Top ${models.length}`;
  if (models.length === 0) {
    listEl.innerHTML = `<div class="label-sub">暂无本地模型调用记录</div>`;
    return;
  }
  const maxTok = Math.max(1, models[0].total);
  listEl.innerHTML = models
    .map((m) => {
      const pct = Math.max(4, Math.round((m.total / maxTok) * 100));
      const color = isOverview && m.accent ? m.accent : "var(--accent)";
      return `
        <div class="model-row">
          <div class="model-top">
            <span class="model-name" title="${esc(m.label)}">
              <span class="dot" style="background:${color}"></span>
              <span>${esc(m.label)}</span>
            </span>
            <span class="model-nums">${fmtTokens(m.total)} · ${fmtUSD(m.costUSD)}</span>
          </div>
          <div class="model-bar-bg">
            <div class="model-bar-fill" style="width:${pct}%;background:${color}"></div>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderMetricsStrip(entity: any, tabId: TabId) {
  const m = entity.metrics || {};
  const bm = entity.valueBenchmark || null;
  const hitText = typeof m.cacheHitPercent === "number" ? `${m.cacheHitPercent.toFixed(1)}%` : "—";
  const saveText = m.cacheSavingsUSD > 0 ? `省 ${fmtUSD(m.cacheSavingsUSD)}` : "—";

  let thirdLabel = "30天倍率";
  let thirdVal = "—";
  let thirdTip = "按官方 API 价值 ÷ 月订阅价核算（对照 SemiAnalysis 2026.12 基准）";
  if (bm) {
    if (tabId === "overview") {
      thirdLabel = "三端回本";
      thirdVal = `${bm.roi20x}x`;
      thirdTip = `近30天三端等值API总价值 ÷ $60(三家$20档合计) = ${bm.roi20x}x`;
    } else {
      thirdLabel = "$20档倍率";
      thirdVal = `${bm.roi20x}x / ${bm.semiAnalysis20x}x`;
      thirdTip = `近30天等值API价值 ÷ $20 = ${bm.roi20x}x（SemiAnalysis $20档基准 ${bm.semiAnalysis20x}x，满额约$${bm.monthlyCap20USD}/月）`;
    }
  }

  document.getElementById("metrics-strip")!.innerHTML = `
    <div class="metric-chip" title="Prompt 缓存命中率（基于本地实测输入 Token）">
      <span class="metric-chip-k">缓存命中</span>
      <span class="metric-chip-v accent">${hitText}</span>
    </div>
    <div class="metric-chip" title="相比无缓存原价累计节省的估算费用">
      <span class="metric-chip-k">缓存节省</span>
      <span class="metric-chip-v">${saveText}</span>
    </div>
    <div class="metric-chip" title="${esc(thirdTip)}">
      <span class="metric-chip-k">${esc(thirdLabel)}</span>
      <span class="metric-chip-v">${esc(thirdVal)}</span>
    </div>
  `;
}

function renderAll() {
  if (!currentData) return;
  rootEl.setAttribute("data-accent", activeTab);

  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === activeTab);
  });

  const ag = currentData.agents.antigravity;
  const cx = currentData.agents.codex;
  const cc = currentData.agents.claude;

  document.getElementById("global-orb")!.classList.toggle("active", currentData.overview.isActive);
  document.getElementById("tab-dot-ag")!.classList.toggle("live", ag.isActive);
  document.getElementById("tab-dot-cx")!.classList.toggle("live", cx.isActive);
  document.getElementById("tab-dot-cc")!.classList.toggle("live", cc.isActive);

  const agHero = getHeroAndSubWindows(ag).hero;
  const cxHero = getHeroAndSubWindows(cx).hero;
  const ccHero = getHeroAndSubWindows(cc).hero;
  document.getElementById("tab-badge-ag")!.textContent = agHero ? `${Math.round(agHero.remainingPercent)}%` : "";
  document.getElementById("tab-badge-cx")!.textContent = cxHero ? `${Math.round(cxHero.remainingPercent)}%` : "";
  document.getElementById("tab-badge-cc")!.textContent = ccHero ? `${Math.round(ccHero.remainingPercent)}%` : "";

  renderReminders(currentData);

  if (activeTab === "overview") {
    renderHeroOverview(currentData);
    renderMetricsStrip(currentData.overview, "overview");
    renderCoworkEstimate(currentData.overview, "overview");
    renderBars(currentData.overview);
    renderHeatmap(currentData.overview);
    renderBottomCard(currentData.overview, true);
  } else {
    const agent = currentData.agents[activeTab];
    renderHeroAgent(agent);
    renderMetricsStrip(agent, activeTab);
    renderCoworkEstimate(agent, activeTab);
    renderBars(agent);
    renderHeatmap(agent);
    renderBottomCard(agent, false);
  }

  const pf = currentData.pricingFootnotes?.[activeTab] || currentData.pricingFootnotes?.overview || "";
  document.getElementById("footer-pricing")!.textContent = pf;
  document.getElementById("header-updated")!.textContent = `更新于 ${currentData.updatedAtLocal}`;
}

async function refreshFromServer() {
  btnRefresh.classList.add("spinning");
  try {
    const res = await app.callServerTool({
      name: "app_refresh_usage",
      arguments: {},
    });
    const payload = (res as any)?.structuredContent as UsagePayload | undefined;
    if (payload && payload.overview) {
      currentData = payload;
      renderAll();
    }
  } catch (err) {
    console.error("[AgentPulse] refresh failed:", err);
  } finally {
    setTimeout(() => btnRefresh.classList.remove("spinning"), 350);
  }
}

function setupPolling() {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  const ms = Number(pollSelect.value || 0);
  if (ms > 0) {
    pollTimer = window.setInterval(() => {
      refreshFromServer();
    }, ms);
  }
}

// UI event listeners
document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    activeTab = btn.dataset.tab as TabId;
    renderAll();
  });
});

document.getElementById("chart-mode-toggle")!.addEventListener("click", (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-mode]");
  if (!btn) return;
  chartMode = btn.dataset.mode as "cost" | "tokens";
  document.querySelectorAll<HTMLButtonElement>("#chart-mode-toggle .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === chartMode);
  });
  renderAll();
});

document.getElementById("bottom-mode-toggle")!.addEventListener("click", (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-bmode]");
  if (!btn) return;
  bottomMode = btn.dataset.bmode as "models" | "sessions";
  renderAll();
});

btnRefresh.addEventListener("click", () => {
  refreshFromServer();
});

pollSelect.addEventListener("change", () => {
  setupPolling();
});

btnAskAi.addEventListener("click", async () => {
  if (!canSendMessage || !currentData) return;
  const ov = currentData.overview.summary;
  const cx = currentData.agents.codex;
  const cxRemain = cx.quota.secondary ? `${Math.round(cx.quota.secondary.remainingPercent)}%` : "未知";
  await app.sendMessage({
    role: "user",
    content: [
      {
        type: "text",
        text: `基于我当前的 AgentPulse 三端用量快照（近30天总计 ${fmtTokens(ov.day30Tokens)} Tokens，估算 ${fmtUSD(ov.day30CostUSD)}；Codex 周额度剩余 ${cxRemain}），帮我分析一下三个 Agent 的消耗结构和省费/额度分配建议。`,
      },
    ],
  });
});

// Register MCP App handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  const tab = (args as any)?.tab;
  if (tab && ["overview", "antigravity", "codex", "claude"].includes(tab)) {
    activeTab = tab;
  }
};

app.ontoolresult = (result) => {
  const payload = (result as any)?.structuredContent as UsagePayload | undefined;
  if (payload && payload.overview) {
    if (payload.initialTab && !currentData) {
      activeTab = payload.initialTab;
    }
    currentData = payload;
    renderAll();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  canSendMessage = Boolean((caps as any)?.message);
  btnAskAi.classList.toggle("hidden", !canSendMessage);

  // If opened directly without initial toolresult yet, pull fresh data immediately
  if (!currentData) {
    await refreshFromServer();
  }
  setupPolling();
}

init().catch((err) => {
  console.error("[AgentPulse] init failed:", err);
  document.getElementById("header-updated")!.textContent = "初始化失败";
});
