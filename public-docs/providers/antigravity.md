---
title: Antigravity
description: Run Antigravity in Paseo through the official agy CLI over ACP.
nav: Antigravity
order: 121
category: Features
---

# Antigravity

Paseo runs Antigravity through the official Agent Client Protocol (`agy acp`) on your installed `agy` CLI. Paseo drives your local CLI with your existing sign-in instead of calling Google endpoints directly.

## Getting started

Antigravity is built into Paseo and enabled by default. You do not need a plugin or extra configuration.

1. Install the [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli) (`agy`) version 1.5.1 or later on your daemon host.
2. Run `agy` in a terminal and sign in.
3. In Paseo, choose **Antigravity** when you start an agent.

If `agy` is outside your daemon PATH, use a [command override](/docs/providers/custom#custom-binary) and keep `acp` in the arguments.

## Updates

Open **Settings → Providers → Antigravity** to check for a newer `agy` CLI release or run `agy update`. Paseo checks the official Antigravity CLI release manifest for your platform and architecture (`linux_amd64`, `linux_arm64`, `darwin_amd64`, `darwin_arm64`, `windows_amd64`, or `windows_arm64`) only when you open provider settings or refresh the check.

If the manifest cannot be reached, times out, returns an unreadable response, or your host architecture has no published manifest, Paseo reports the update status as unknown.

Clicking **Update** runs `agy update` directly and streams its output. Automatic updates require a direct `agy` command with no extra arguments before `acp`; if you configured a wrapper command or extra pre-`acp` flags, update your CLI manually.

## Permissions

Paseo connects to `agy acp` and shows the permission modes that the CLI provides. **Full access** is the default mode.

| Mode         | Effect                                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Full access  | Paseo approves tool requests that offer a single **Allow once** action. Antigravity still enforces its own tool policy. |
| Default      | Paseo shows approval requests for edits and commands that Antigravity policy requires you to approve.                   |
| Accept edits | Antigravity approves workspace edits automatically and still asks about commands that require approval.                 |
| Auto         | Antigravity can write files outside the workspace without asking for approval.                                          |
| Plan         | Antigravity plans before it acts.                                                                                       |

With `agy` 1.6.4, **Auto** can still ask for approval before running an MCP tool.

Finish or stop the current turn before you switch to or from **Full access**.

## Sign-in and terms

The Antigravity [Terms](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq/) permit running the unmodified harness through its supported interfaces. This includes the `agy acp` connection that Paseo uses, and Antigravity agents that another agent starts as subagents.

Personal Google sign-in (`oauth-personal`) uses the quota of your Antigravity plan. Configure API-key authentication (`GEMINI_API_KEY` or `agent-platform`) if you want pay-as-you-go billing, or if your agents reach the limits of your plan.

To isolate an Antigravity sign-in and app data directory (for example across multiple accounts or plugins), set `ANTIGRAVITY_HOME` in the provider or session environment to the target app data directory (such as `/path/to/profile/.gemini/antigravity-cli`). Because `agy` itself ignores `ANTIGRAVITY_HOME`, Paseo translates it into `--gemini_dir` (and a relative `--app_data_dir` when the directory name is not `antigravity-cli`) for both `agy acp` and `agy -p "/usage"`, unless `--gemini_dir` / `--gemini-dir` or `--app_data_dir` / `--app-data-dir` is already set in the command arguments.

## Usage

Paseo shows the quota of your Antigravity plan in **Usage**. On `agy` 1.5.22 or later, Paseo runs `agy usage --output-format json`. On earlier versions (or wrappers without the `usage` subcommand), Paseo falls back to `agy -p "/usage" --output-format json --print-timeout 20s`. Both commands start no model turn and use no model quota, but each run refreshes your quota on Google's backend.

Paseo disables the `agy` background auto-updater during usage checks by setting `AGY_CLI_DISABLE_AUTO_UPDATE=true` unless you already set that variable in the provider environment.

Paseo runs the command only when you select **Refresh** on the Antigravity card or **Refresh all**. It never runs the command when the daemon starts, when you open Usage, or on a schedule. Until your first refresh after the daemon starts, the card says that usage is not checked yet. After a refresh, the card keeps the result until you refresh again.

API-key authentication has no subscription quota, so with an API key the Antigravity card shows a message instead of quota. For managed Google Workspace or Gemini Enterprise accounts that return no quota buckets, the card displays the note reported by `agy`.

## Sessions and tools

- Paseo can import CLI sessions and restore conversation history when it reopens a chat.
- Antigravity publishes slash commands and skills, accepts image attachments, and receives the MCP servers configured for the agent.
- Send a follow-up after the current turn finishes, or interrupt the turn to change direction.
- Local Antigravity sessions surface spawned subagents (including nested subagents) in Paseo's **Subagents** track from `agy`'s local transcripts. Wrapped or `--remote-agent` sessions show subagent calls inline.

After an upgrade, an older Hub trigger can report that its Antigravity model is unavailable. Open the trigger in Hub and select the model and thinking level again.

## Troubleshooting

In Paseo, open **Settings → Providers → Antigravity** and choose **Diagnostic report** from the ⋮ menu. The report shows the command that Paseo runs, where the daemon found `agy`, the `agy` version, the number of models, and whether `agy` runs in an SSH session.

### New models are missing

Paseo discovers Antigravity models and thinking levels once on first startup (or after you update the `agy` CLI) and caches the catalog on disk across daemon restarts without background polling. When your account gains new models, open **Settings → Providers → Antigravity** and select **Refresh**.

### Paseo shows different models than `agy models`

`agy` keeps two sign-ins on one machine. In an SSH session, `agy` reads its sign-in from a token file. Outside an SSH session, `agy` reads its sign-in from the keyring of the operating system. If the two sign-ins use different Google accounts, your terminal and Paseo show different models. [Antigravity CLI issue 1336](https://github.com/google-antigravity/antigravity-cli/issues/1336) tracks this behavior.

Paseo runs `agy` with the environment of the daemon. A daemon that you started from an SSH session runs `agy` in an SSH session. A daemon that a desktop session or a service manager started runs `agy` outside one. The `SSH session` row of the diagnostic report shows which one applies.

If the row shows `SSH session: no`, do these steps in a terminal on the daemon host:

1. List the models of the sign-in that Paseo uses:

   ```bash
   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY agy models
   ```

2. If the list is not the one you expect, start `agy` with the same sign-in:

   ```bash
   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY agy
   ```

3. Run `/logout`, then sign in with the account that has your plan.
4. In Paseo, open **Settings → Providers → Antigravity** and select **Refresh**.

If the row shows `SSH session: yes`, do the same steps in a terminal that is not an SSH session. Use `SSH_CONNECTION=1 agy models` in step 1 and `SSH_CONNECTION=1 agy` in step 2.

To keep both sign-ins and make Paseo use the one from your SSH terminal, set an SSH variable for the provider in `~/.paseo/config.json`:

```json
{
  "agents": {
    "providers": {
      "antigravity": {
        "env": { "SSH_CONNECTION": "paseo" }
      }
    }
  }
}
```

Run `paseo reload`, then select **Refresh**. The row then shows `SSH session: yes (SSH_CONNECTION)`.

### Keyring errors on headless Linux or SSH hosts

When the OS keyring is locked or unavailable on a headless Linux or SSH host, `agy` can fail to read or save its sign-in. Set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` to `1` for the provider in `~/.paseo/config.json` so `agy` uses file-based token storage instead:

```json
{
  "agents": {
    "providers": {
      "antigravity": {
        "env": { "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1" }
      }
    }
  }
}
```

Run `paseo reload`, sign in again with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy`, and select **Refresh** in Paseo.
