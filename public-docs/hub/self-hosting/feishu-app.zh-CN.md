---
title: 为 Hub 配置飞书
description: 创建自托管 Hub 用于机器人提及的飞书或 Lark 应用。
nav: 飞书应用
---

# 为 Hub 配置飞书 {#feishu-for-hub}

飞书和 Lark 通过 HTTPS 向 Hub 推送事件。Hub 必须先能通过公网 HTTPS 地址访问，飞书才会接受请求地址。

## 配置飞书应用 {#set-up-the-feishu-app}

1. 在 Hub 中打开 **Apps → Feishu**，选择 **Feishu** 或 **Lark**。然后打开开发者后台，创建 **企业自建应用**，并添加 **机器人** 能力。
2. 在 **权限管理** 中添加 `im:message.group_at_msg:readonly` 和 `im:message:send_as_bot`。
3. 在 **事件与回调 → 加密策略** 中设置 **Encrypt Key**。Hub 会拒绝未加密的事件。
4. 发布一个应用版本，让权限生效。
5. 把 **App ID**、**App Secret**、**Verification Token** 和 **Encrypt Key** 粘贴到 Hub，选择 **Verify and save**。Hub 会校验凭据并读取机器人名称。
6. 回到开发者后台，填写 Hub 显示的请求地址（`https://<hub>/api/integrations/feishu/events`），并订阅 `im.message.receive_v1`。飞书会立即校验这个地址，所以要先在 Hub 中保存。
7. 把机器人拉进需要提及它的群聊。

保存应用后，它所在的租户会连接到 **Integrations** 下的当前组织。一个飞书应用对应一个租户。

已连接的飞书租户支持[飞书触发器](/docs/hub/triggers/feishu)。

## 只在 Hub 中配置 {#configure-in-hub-only}

飞书不支持环境变量配置。Hub 在你于 **Apps** 下保存应用时连接租户，所以请在那里配置。
