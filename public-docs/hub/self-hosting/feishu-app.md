---
title: Feishu for Hub
description: Create the Feishu or Lark app your self-hosted Hub uses for bot mentions.
nav: Feishu app
order: 81
category: Operations
---

# Feishu for Hub

Feishu and Lark send events to Hub over HTTPS. Hub must be reachable at a public HTTPS URL before Feishu accepts the Request URL.

## Set up the Feishu app

1. Open **Apps → Feishu** in Hub and pick **Feishu** or **Lark**. Then open the developer console, create a **Custom App**, and add the **Bot** feature.
2. Under **Permissions & Scopes**, add `im:message.group_at_msg:readonly` and `im:message:send_as_bot`.
3. Under **Events & Callbacks → Encryption Strategy**, set an **Encrypt Key**. Hub rejects unencrypted events.
4. Publish an app version so the scopes take effect.
5. Paste the **App ID**, **App Secret**, **Verification Token**, and **Encrypt Key** into Hub and choose **Verify and save**. Hub checks the credentials and reads the bot name.
6. Back in the developer console, set the Request URL Hub shows (`https://<hub>/api/integrations/feishu/events`) and subscribe to `im.message.receive_v1`. Feishu checks the URL right away, so save in Hub first.
7. Add the bot to the group chats where people should mention it.

Saving the app connects its tenant to the active Hub organization under **Integrations**. One Feishu app serves one tenant.

A connected Feishu tenant supports [Feishu triggers](/docs/hub/triggers/feishu).

## Configure in Hub only

Feishu has no environment configuration. Hub connects the tenant when you save the app under **Apps**, so configure it there.
