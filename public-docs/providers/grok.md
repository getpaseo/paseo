---
title: Grok Build
description: Run Grok Build in Paseo through the unified grok CLI over ACP.
nav: Grok Build
order: 126
category: Features
---

# Grok Build

Paseo runs Grok Build over the Agent Client Protocol through the unified `grok` CLI (`grok --no-auto-update agent --no-leader stdio`). Paseo uses your existing Grok Build sign-in, configuration, skills, and MCP servers, and sets `GROK_DISABLE_AUTOUPDATER=1` unless you already configured that variable.

## Getting started

Grok Build is built into Paseo and enabled by default. You do not need a plugin or extra configuration.

1. Install the unified [Grok Build CLI](https://docs.grok.com/build/overview) (`grok`) version 2.0.0 or later on your daemon host.

   Fresh install on macOS or Linux:

   ```bash
   curl -fsSL https://x.ai/cli/unified/install.sh | bash
   ```

   Fresh install on Windows (PowerShell):

   ```powershell
   irm https://x.ai/cli/unified/install.ps1 | iex
   ```

   Upgrade from legacy `grok` 1.x:

   ```bash
   grok update --channel unified
   ```

   Switch from legacy `cursor-agent`:

   ```bash
   cursor-agent update --channel grok
   ```

2. Run `grok login` in a terminal and sign in. On a headless or remote host, run `grok login --device-code`.
3. In Paseo, choose **Grok Build** when you start an agent.

If `grok` is outside your daemon `PATH`, use a [command override](/docs/providers/custom#custom-binary) and keep `agent --no-leader stdio` in the arguments.

Paseo marks `grok` versions older than 2.0.0 as unavailable because the unified 2.x CLI provides the ACP extensions that Paseo uses.

## Sign-in and plans

The `grok` CLI owns sign-in. You can authenticate in any of these ways:

- Run `grok login` for interactive browser sign-in.
- Run `grok login --device-code` on headless or remote hosts.
- Set `XAI_API_KEY` (or `GROK_CODE_XAI_API_KEY`) in the daemon or provider environment for API-key billing.

Grok Build works with **The X Subscription** (Free, Plus, Premium, Super, Ultra, or Teams) and legacy Cursor plans.

If you set `GROK_HOME`, `grok` reads its configuration and sign-in (`auth.json`) from that directory instead of `~/.grok`.

## Modes

Paseo shows the modes that Grok Build provides, along with **Full access**. **Agent** is the default mode.

| Mode        | Effect                                                                                                                                                                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent       | Grok Build edits files and runs tools, prompting for approval according to your Grok Build permission rules.                                                                                                                             |
| Plan        | Grok Build investigates and drafts a plan before editing files. When the plan is ready, you can implement, revise, or dismiss it.                                                                                                        |
| Ask         | Read-only mode for answering questions and exploring the codebase without making edits.                                                                                                                                                  |
| Full access | Paseo automatically approves tool permission requests that offer a single **Allow once** action. Interactive questions, plan approvals, and other permission requests still ask for your input. Paseo treats this as an unattended mode. |

Additional modes advertised by the CLI (such as **Accept edits**, **Auto**, **Don't ask**, **Bypass permissions**, or **Always approve**) appear automatically with their permission tiers.

## Models, sessions, and tools

- Models come dynamically from your Grok Build account, including Grok 5 Beta (with up to 576k context and `Low`, `Medium`, `High`, and `Max` reasoning effort when enabled on your account), Grok 4.7, Composer 2.5, `Auto`, and third-party models on eligible plans.
- Paseo can import and resume Grok Build sessions.
- Interactive questions appear in Paseo as question cards supporting single-select, multi-select, and custom text answers.
- Plans appear as plan cards where you can select **Implement**, send revision feedback, or select **Dismiss**.
- When you send a text-only follow-up while a turn is running, Paseo steers the active turn directly. Follow-ups with attachments cannot steer a turn. To wait until the current turn finishes, queue the message instead (long-press **Send** or use the alternate queue shortcut when **Steer** is the default, or send normally when **Queue** is the default).
- Paseo tracks per-turn token counts and context-window usage.
- Spawned subagents (including nested subagents) stream into Paseo's **Subagents** view.
- Grok Build built-in commands (`compact`, `always-approve`, `memory`, `flush`, `dream`, `context`, `session-info`, `feedback`) and installed skills appear in the slash-command menu.
- Grok Build accepts image attachments and receives the MCP servers configured for the agent.

## Updates

Open **Settings → Host → Providers → Grok Build** to check for a newer `grok` CLI release or run `grok update`.

Paseo checks for updates with `grok --no-auto-update update --check --json`. When your Grok Build configuration defines no custom update channel, Paseo checks `https://x.ai/cli/unified/latest` against your installed version instead.

Selecting **Update** runs `grok update` directly and streams its output. In-app updates require a direct `grok` command with no extra arguments before `agent` other than `--no-auto-update`. If you configured a wrapper script or other flags before `agent`, update your CLI manually. New agents use the updated binary while running agents keep theirs until restarted.

## Usage

The **Grok Build** card in **Usage** shows your subscription plan, included usage window (Weekly, Monthly, or Included on Free plans) with its reset time, and Pay as you go balance or status when returned by the CLI.

Paseo reads usage by running `grok --no-auto-update usage --json` with `GROK_DISABLE_AUTOUPDATER=1`.

The card appears only for signed-in subscription accounts. Launches using `XAI_API_KEY`, `GROK_CODE_XAI_API_KEY`, or a custom `GROK_AGENT_HOST_MODEL_ENDPOINT` bill outside the subscription, so Paseo skips them.

Custom Grok Build profiles that set different `GROK_HOME`, `GROK_AUTH`, or `GROK_AUTH_PATH` values appear as separate accounts in **Usage**.

If you switched from legacy `cursor-agent` to Grok Build (`~/.cursor/grok-switch.json` is pending or active), Paseo automatically skips the switched `cursor-agent` credential stores in the Cursor usage card so you do not see duplicate or failing cards.

## If you added Grok from the ACP catalog

You do not need to change anything. Paseo uses the built-in Grok Build provider for your existing `grok` entry (`extends: "acp"`, `["grok", "agent", "stdio"]`) and keeps your custom `label`, `command`, and `env`. If your entry had the label **Grok** or another custom name, it keeps that name in Settings and the provider picker. Paseo does not rewrite `config.json`, and your existing sessions still resume.

## Troubleshooting

In Paseo, open **Settings → Host → Providers → Grok Build** (or the custom label you gave your `grok` entry). If `grok` is missing, the page shows **Not installed** alongside **Install** and **⋮ → Diagnostic report**. If a status check fails, such as an outdated install or a missing sign-in, select the status line under the provider name to see why, or choose **Diagnostic report** from the ⋮ menu to see the command that Paseo runs and where the daemon found `grok`.

If an agent reports that Grok Build is not signed in, run `grok login` (or `grok login --device-code` on a headless or remote host) on the daemon host using the same `grok` binary and authentication environment (such as `GROK_HOME`) configured for the provider. Then choose **⋮ → Check again** in provider settings.

If Paseo reports a version older than 2.0.0, upgrade to the unified CLI:

```bash
grok update --channel unified
```

If upgrading fails, reinstall using the platform-specific unified installer under [Getting started](#getting-started).

If new models or updated account access (such as Grok 5 Beta) do not appear yet, open **Settings → Host → Providers → Grok Build** and select **Refresh** (or **⋮ → Check again**).
