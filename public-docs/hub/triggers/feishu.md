---
title: Feishu triggers
description: Start Hub agents from Feishu or Lark bot mentions and reply in the chat.
nav: Feishu
order: 68
category: Triggers
---

# Feishu triggers

`feishu.mention` fires when someone mentions the bot in a Feishu (or Lark) group chat.

First configure a [Feishu app](/docs/hub/self-hosting/feishu-app) under **Apps**. Saving the app connects its tenant to your organization under **Integrations**.

`.paseo/triggers/feishu-help.yml`:

```yaml
name: feishu-help
on:
  feishu.mention:
    connection: acme-feishu
    filters:
      channels: ["oc_5ad11d72b830411d72b836c20"]
      from_users: ["ou_7d8a6e6df7621556ce0d21922b676706"]
run:
  target:
    daemon: devbox
    cwd: /workspace/project
  agent:
    provider: codex
    mode: full-access
  continuation:
    mode: conversation
  max_runtime: 30m
  idle_timeout: 5m
  prompt: |
    Answer the request using reply, then call finish_execution.

    <user-prompt>
    ${{ paseo.prompt }}
    </user-prompt>
  outputs:
    feishu.reply:
      max: 1
      required: true
```

## Filters and prompt text

`from_users` is required and matches the sender's `open_id` (`ou_…`) or `user_id`. Use `"*"` to accept anyone in the chat. `channels` restricts the chat by its `chat_id` (`oc_…`). `pattern` requires a prefix at the start of the message text (`contains` is its legacy alias with the same prefix behavior). All filters compose with AND.

`${{ paseo.prompt }}` contains the message text with the bot mention removed. Other mentions stay as `@Name`. Rich-text (`post`) messages are flattened to plain text, and links keep their URL. Hub parses leading `key=value` tokens for inputs you declare. If you declare `inputs.repo`, use `${{ paseo.inputs.repo }}` in `run.prompt` to insert its value.

Include `${{ paseo.context }}` in `run.prompt` to pass the chat, message, sender, and mention IDs as JSON.

## Replies and continuation

Hub replies to the triggering message in the same chat. Replies are sent as Markdown. Mentions that reply inside the same thread continue the same agent by default.

Feishu triggers automatically grant the `reply` tool (`feishu.reply`). Declare `run.outputs.feishu.reply` to enforce `max` or `required: true`. When Hub runs over HTTPS, replies include an **Open in Paseo** link.

## Find your Feishu IDs

Feishu does not show `open_id` or `chat_id` in the client. Open the [API Explorer](https://open.feishu.cn/api-explorer) and call **Obtain user ID via email or mobile number** for `from_users`, or **Search groups visible to a user or bot** for `channels`.
