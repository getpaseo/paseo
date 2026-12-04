---
title: DeepSeek Harness
description: Install and add DeepSeek Harness for Paseo.
nav: DeepSeek Harness
order: 33
category: Providers
---

# DeepSeek Harness

Paseo runs DeepSeek Harness (`dsh`) over the Agent Client Protocol (ACP) on your daemon host.

## Getting started

1. [Install DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) on your daemon host and put `dsh` on the daemon's PATH.
2. [Configure your model provider and credentials](https://deepseek-harness.github.io/deepseek-harness/en/guide/providers) for the ACP profile. If you use `DEEPSEEK_API_KEY`, make it available to the daemon process.
3. In Paseo, open **Settings → Host → Providers**, select **+ Provider**, find **DeepSeek Harness**, and select **Add**.

Paseo starts `dsh --profile acp` by default. Use a [command override](/docs/custom-providers#custom-binary) to choose a custom ACP profile with `--profile <name>`, apply a configuration patch with `--patch <path>`, or set the path to `dsh`.

## Models and sessions

Choose from the models configured in the active DSH profile. Paseo shows the provider for each model and offers reasoning effort when the model supports it.

The [DSH ACP bridge](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md) supports MCP tools and resumes persisted sessions.
