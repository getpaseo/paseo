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

## Usage

Paseo shows the quota of your Antigravity plan in **Usage**. To read it, Paseo runs `agy usage --output-format json`, which needs `agy` 1.5.22 or later. With an older `agy`, Paseo runs `agy -p "/usage" --output-format json`. Neither command starts a model turn or uses model quota, but each run refreshes your quota on Google's backend.

By default, Paseo runs the command only when you select **Refresh** on the Antigravity card or **Refresh all**. Until your first refresh after the daemon starts, the card says that usage is not checked yet. After a refresh, the card keeps the result until you refresh again.

To keep the card current without selecting **Refresh**, open **Settings → Providers → Antigravity**, turn on **Refresh usage automatically** and save. While a Paseo client shows usage, Paseo then runs the command every 15 minutes. Google publishes no safe polling interval, so the setting is off by default. Each Antigravity provider that you add has its own setting. If two providers use the same sign-in, Paseo refreshes it automatically when either setting is on.

If your organization manages your account, `agy` can report no quota. The card then shows the message that `agy` gives, such as "Contact your administrator for usage details."

API-key authentication has no subscription quota, so with an API key the Antigravity card shows a message instead of quota.

## Sessions and tools

- Paseo can import CLI sessions and restore conversation history when it reopens a chat.
- Antigravity publishes slash commands and skills, accepts image attachments, and receives the MCP servers configured for the agent.
- Send a follow-up after the current turn finishes, or interrupt the turn to change direction.
- Local Antigravity sessions surface spawned subagents (including nested subagents) in Paseo's **Subagents** track from `agy`'s local transcripts. Wrapped or `--remote-agent` sessions show subagent calls inline.

After an upgrade, an older Hub trigger can report that its Antigravity model is unavailable. Open the trigger in Hub and select the model and thinking level again.

## Updates

**Settings → Providers → Antigravity** shows the installed `agy` version and whether a newer one is available. Select the update action to run `agy update` on the daemon host. If you run Antigravity through a custom command, update `agy` yourself.

## Troubleshooting

In Paseo, open **Settings → Providers → Antigravity** and choose **Diagnostic report** from the ⋮ menu. The report shows the command that Paseo runs, where the daemon found `agy`, the `agy` version, the number of models, and whether `agy` runs in an SSH session.

### `agy` cannot read its sign-in on a Linux or SSH host

`agy` keeps its sign-in in the keyring of the operating system. On a headless Linux host, the keyring can be locked or missing, so `agy` cannot read the sign-in. Set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` to make `agy` use a file instead:

1. On the daemon host, run `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` and sign in.
2. Set the same variable for the provider in `~/.paseo/config.json`:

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

3. Run `paseo reload`.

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
