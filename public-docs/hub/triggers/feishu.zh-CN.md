---
title: 飞书触发器
description: 根据飞书或 Lark 机器人提及启动 Hub Agent，并在群聊中回复。
nav: 飞书
---

# 飞书触发器 {#feishu-triggers}

当有人在飞书（或 Lark）群聊中提及机器人时，`feishu.mention` 会触发。

请先在 **Apps** 下配置[飞书应用](/docs/hub/self-hosting/feishu-app)。保存应用后，它所在的租户会连接到 **Integrations** 下的当前组织。

`.paseo/triggers/feishu-help.yml`：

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

## 过滤条件与提示词文本 {#filters-and-prompt-text}

`from_users` 必填，匹配发送者的 `open_id`（`ou_…`）或 `user_id`。填 `"*"` 表示接受群里任何人。`channels` 按 `chat_id`（`oc_…`）限定群聊。`pattern` 要求消息文本以指定前缀开头（`contains` 是旧别名，同样按前缀匹配）。所有过滤条件按 AND 组合。

`${{ paseo.prompt }}` 是去掉机器人提及后的消息文本，其他提及保留为 `@名字`。富文本（`post`）消息会转成纯文本，链接保留网址。Hub 会解析开头的 `key=value`，作为你声明的输入。如果声明了 `inputs.repo`，可在 `run.prompt` 中用 `${{ paseo.inputs.repo }}` 插入它的值。

在 `run.prompt` 中加入 `${{ paseo.context }}`，可以把群聊、消息、发送者和提及的 ID 以 JSON 传给 Agent。

## 回复与续接 {#replies-and-continuation}

Hub 会在同一个群聊里回复触发消息，回复按 Markdown 发送。在同一话题内回复并再次提及机器人，默认续接同一个 Agent。

飞书触发器会自动授予 `reply` 工具（`feishu.reply`）。声明 `run.outputs.feishu.reply` 可以设置 `max` 或 `required: true`。Hub 通过 HTTPS 运行时，回复会带 **Open in Paseo** 链接。

## 查找飞书 ID {#find-your-feishu-ids}

飞书客户端不显示 `open_id` 和 `chat_id`。打开 [API 调试台](https://open.feishu.cn/api-explorer)，调用 **通过手机号或邮箱获取用户 ID** 得到 `from_users`，调用 **搜索对用户或机器人可见的群列表** 得到 `channels`。
