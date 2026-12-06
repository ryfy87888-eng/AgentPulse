import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import aggregator from "./collectors/aggregator.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, "..");
const DEFAULT_HTML_PATH = resolve(PLUGIN_ROOT, "ui", "dist", "dashboard.html");
const APP_URI = "ui://agent-pulse/dashboard.html";
const APP_MIME = "text/html;profile=mcp-app";

const { collectAll } = aggregator;

function fmtTokens(n) {
  const num = Number(n || 0);
  if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
  if (num >= 1e6) return `${(num / 1e6).toFixed(2)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(1)}K`;
  return String(Math.round(num));
}

function fmtUSD(n) {
  return `$${Number(n || 0).toFixed(2)}`;
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  if (s <= 0) return "已重置";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}天${h}时`;
  if (h > 0) return `${h}时${m}分`;
  return `${Math.max(1, m)}分`;
}

function fmtQuotaPair(ag) {
  const q = ag.quota || {};
  if (!q.hasLivePercent) return "额度待同步";
  const parts = [];
  if (q.primary) {
    const s = q.primaryShort === "Gemini 5h" ? "5h" : (q.primaryShort || "5h");
    parts.push(`${s} 剩 ${Math.round(q.primary.remainingPercent)}% (${fmtDuration(q.primary.secondsUntilReset)})`);
  }
  if (q.secondary) {
    const s = q.secondaryShort === "Claude 池" ? "副池" : (q.secondaryShort || "周");
    parts.push(`${s} 剩 ${Math.round(q.secondary.remainingPercent)}% (${fmtDuration(q.secondary.secondsUntilReset)})`);
  }
  return parts.join(" · ");
}

function formatSummaryText(data, focusTab = "overview") {
  const ov = data.overview.summary;
  const ag = data.agents.antigravity;
  const cx = data.agents.codex;
  const cc = data.agents.claude;

  const lines = [
    `AgentPulse 本地三端用量快照 (${data.updatedAtLocal}, 视图: ${focusTab})`,
    `- 三端总计: 近1天 ${fmtTokens(ov.day1Tokens)} (${fmtUSD(ov.day1CostUSD)}) | 近30天 ${fmtTokens(ov.day30Tokens)} (${fmtUSD(ov.day30CostUSD)}) | 累计 ${fmtTokens(ov.totalTokens)}`,
    `- Antigravity (${ag.account.plan}): ${fmtQuotaPair(ag)} | 近30天 ${fmtTokens(ag.summary.day30Tokens)} (${fmtUSD(ag.summary.day30CostUSD)})`,
    `- Codex (${cx.account.plan}): ${fmtQuotaPair(cx)} | 近30天 ${fmtTokens(cx.summary.day30Tokens)} (${fmtUSD(cx.summary.day30CostUSD)})`,
    `- Claude: ${fmtQuotaPair(cc)} | 近30天 ${fmtTokens(cc.summary.day30Tokens)} (${fmtUSD(cc.summary.day30CostUSD)})`,
  ];
  return lines.join("\n");
}

async function buildPayload(tab) {
  const validTabs = new Set(["overview", "antigravity", "codex", "claude"]);
  const initialTab = validTabs.has(tab) ? tab : "overview";
  const data = await collectAll();
  return {
    initialTab,
    ...data,
  };
}

const server = new Server(
  {
    name: "agent-pulse",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "AgentPulse" },
      { type: "global", title: "AgentPulse" },
    ],
  },
};

const MODEL_AND_APP_META = {
  ui: { visibility: ["model", "app"] },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "open_agent_pulse",
        title: "AgentPulse",
        description:
          "Open the AgentPulse interactive usage dashboard for Antigravity (incl. Gemini CLI), Codex, and Claude Code in the side pane or sidebar.",
        inputSchema: {
          type: "object",
          properties: {
            tab: {
              type: "string",
              enum: ["overview", "antigravity", "codex", "claude"],
              description: "Optional initial tab to focus (defaults to overview).",
            },
          },
          additionalProperties: false,
        },
        _meta: PANE_META,
      },
      {
        name: "get_agent_usage",
        title: "Get Three-Agent Usage Summary",
        description:
          "Read local usage statistics for Antigravity (incl. Gemini CLI), Codex (with live 5h/7d remaining quota), and Claude Code.",
        inputSchema: {
          type: "object",
          properties: {
            agent: {
              type: "string",
              enum: ["overview", "antigravity", "codex", "claude"],
              description: "Optional agent filter (defaults to overview).",
            },
          },
          additionalProperties: false,
        },
        _meta: MODEL_AND_APP_META,
      },
      {
        name: "app_refresh_usage",
        title: "Refresh AgentPulse Dashboard",
        description: "App-only tool to fetch fresh local usage data across all three agents.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        _meta: APP_ONLY_META,
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  if (name === "open_agent_pulse") {
    const payload = await buildPayload(args?.tab);
    return {
      content: [{ type: "text", text: formatSummaryText(payload, payload.initialTab) }],
      structuredContent: payload,
    };
  }

  if (name === "get_agent_usage") {
    const payload = await buildPayload(args?.agent);
    return {
      content: [{ type: "text", text: formatSummaryText(payload, payload.initialTab) }],
      structuredContent: payload,
    };
  }

  if (name === "app_refresh_usage") {
    const payload = await buildPayload("overview");
    return {
      content: [{ type: "text", text: `Updated at ${payload.updatedAtLocal}` }],
      structuredContent: payload,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  return {
    resources: [
      {
        uri: APP_URI,
        name: "AgentPulse Dashboard",
        description: "Interactive Liquid Glass usage dashboard for Antigravity, Codex, and Claude Code.",
        mimeType: APP_MIME,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource: ${request.params.uri}`);
  }
  const htmlPath = process.env.AGENT_PULSE_APP_HTML || DEFAULT_HTML_PATH;
  const html = readFileSync(htmlPath, "utf8");
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[agent-pulse] MCP App server started");
