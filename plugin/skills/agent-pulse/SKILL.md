---
name: agent-pulse
description: Local AI usage dashboard & monitor for Antigravity (including Gemini CLI), Codex, and Claude Code. Use whenever the user asks to open AgentPulse, check remaining Codex 5h/7d quota, inspect token usage, compare spending across Antigravity/Codex/Claude, or view their coding agent activity heatmap.
---

# AgentPulse Usage Monitor

Use the `agent-pulse` MCP server tools directly:

- **`open_agent_pulse`**: Opens the interactive AgentPulse UI dashboard in the side pane (or updates it if already open). Optionally pass `tab` (`"overview"`, `"antigravity"`, `"codex"`, or `"claude"`).
- **`get_agent_usage`**: Returns a concise, real-time usage summary (1d/7d/30d/total tokens, estimated USD cost, Codex live 5h/7d remaining quota & reset countdown, and top models) directly in text + structured JSON.

All metrics are read locally from `~/.gemini/antigravity/`, `~/.codex/sessions/`, and `~/.claude/projects/` without sending credentials or session content externally.
