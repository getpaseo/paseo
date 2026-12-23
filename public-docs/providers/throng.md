---
title: Throng
description: Run Throng's verified coding agent in Paseo over ACP.
nav: Throng
order: 134
category: Features
---

# Throng

Paseo includes Throng 0.6.0 and launches it over ACP when you choose **Throng** for an agent. You do not need to install a separate CLI or MCP server. Throng uses a configured API key, a Claude Code or Codex sign-in, or a running Ollama model on your daemon host. If none is available, its ACP setup prompt guides you through choosing one.

Throng checks a coding change before it claims completion. Paseo reads the verdict returned by the agent. A verified change completes the turn; an unverified or unchecked change appears as a failed turn with the reason. Ordinary answers and no-change turns complete with their respective outcomes.

Throng's default ACP mode writes only verified changes to your project. Use its **ask** mode to approve applying edits yourself. Its ACP interface is experimental in 0.6.0 and does not yet load earlier ACP sessions, accept images, or use MCP servers passed by the host. See [Throng's ACP guide](https://github.com/Mattbusel/throng/blob/v0.6.0/docs/acp.md) for the current behavior.
