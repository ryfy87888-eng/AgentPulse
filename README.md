# AgentPulse

一站式本地 AI Coding Agent 用量监控看板，同时提供 **Antigravity 内置 UI 插件（Win / macOS / Linux 通用）** 与 **Windows 独立桌面液态玻璃灵动岛** 两种形态。

支持同时监控本机的 **Antigravity（含 Gemini CLI）**、**Codex**、**Claude（Code + Cowork 全口径）**。

---

## 核心特性

- **统一三端剩余额度**：Antigravity（5h 双池）、Codex（5h + 7d 周额度与重置倒计时）、Claude（5h + 7d 官方实时额度）统一按剩余百分比展示。
- **统一官方 API 度量衡 & 回本倍率**：按 2026 各家官方 API 单价（区分输入 / 缓存写 5m·1h / 缓存读 / 输出）统一核算等值 API 价值，并对照 **SemiAnalysis（2026.12）** `$20` 档倍率基准直观展示回本倍率。
- **Claude Cowork 全口径融合**：利用本地实测 CLI 与官方周额度历史动态自标定，将 Cowork 云端用量公平并入总览与柱状图，同时保留透明拆分说明。
- **Codex SQLite 历史补全**：除 `sessions/*.jsonl` 外，自动只读合并 `state_*.sqlite` 中的归档历史会话，还原完整月度与年度热力图。
- **效率指标与过长会话排查**：
  - 实时统计 **Prompt 缓存命中率** 与 **缓存累计节省费用（`$`）**；
  - 内置 **单会话排行 Top 10**（显示轮次与缓存读取占比），一键找出上下文膨胀的超长会话；
  - 21 天成本/Token 趋势柱状图 + 20 周 Token 活动热力图。
- **100% 本地只读，零数据外传**：不上传任何对话内容、账号或凭据。

---

## 快速安装（推荐：Antigravity 内置插件，免 `npm install`）

仅需系统已安装 **Node.js 20+**，Windows / macOS / Linux 通用：

1. 前往本仓库右侧 **[Releases](https://github.com/ryfy87888-eng/AgentPulse/releases/latest)** 下载 **`AgentPulse-Plugin.zip`**（约 `217 KB`，已预打包全部依赖，无需 `npm install`）；
2. 解压出 `agent-pulse` 文件夹，放到你的 Antigravity 插件目录：
   - **Windows**：`C:\Users\<你的用户名>\.gemini\config\plugins\agent-pulse\`
   - **macOS / Linux**：`~/.gemini/config/plugins/agent-pulse/`
3. 回到 Antigravity（如未立即出现，在 MCP Servers 设置点刷新或重启一次）：
   - 在 **右侧边栏 `+` 号菜单** 选择 **AgentPulse**（侧边面板模式）；
   - 或在 **左侧导航栏** 点击 **AgentPulse**（全屏大看板模式）。

### 可选：自定义到期 / 重置倒计时提醒
在用户主目录创建 `~/.agentpulse-reminders.json`，顶部即可自动展示到期倒计时：
```json
[
  {
    "id": "claude-reset",
    "agentId": "claude",
    "label": "Claude 重置卡",
    "date": "2026-12-10",
    "accent": "#F59E0B"
  },
  {
    "id": "codex-sub",
    "agentId": "codex",
    "label": "Codex 订阅",
    "date": "2026-12-12",
    "accent": "#34D399"
  }
]
```

---

## Windows 独立桌面灵动岛（`desktop/`）

暗黑液态玻璃风格桌面顶部悬浮胶囊，支持悬停展开、Pin 固定、左右拖动、系统托盘与 20s 静默刷新：

```powershell
cd desktop
npm install
npm start
```

---

## 统一官方 API 定价参考（`$/1M Tokens`）

| 模型 | 输入 | 缓存写入 | 缓存读取 | 输出 | SemiAnalysis `$20` 档基准 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Claude Opus 5.5** | `$4.00` | `$5.00` (5m) / `$8.00` (1h) | `$0.20` | `$20.00` | `58.9x` |
| **Gemini 4 Neon** | `$3.00` | `$3.00` | `$0.15` | `$15.00` | `26.1x` |
| **GPT-6.2 Sol** | `$2.00` | `$2.00` | `$0.10` | `$10.00` | `9.3x` |
| **GPT-6.2 Astra** | `$8.00` | `$8.00` | `$0.40` | `$40.00` | — |

## License

[MIT](LICENSE)
