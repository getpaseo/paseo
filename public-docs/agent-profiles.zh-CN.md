---
title: Agent 配置
description: 在主机上保存可复用的 Agent 启动设置，并添加适用说明以指导跨 Provider 的工作委派。
nav: Agent 配置
---

# Agent 配置 {#agent-profiles}

将经常一起使用的设置保存为命名的 Agent 配置。启动 Agent 会话时，可以直接选择 **UI 工作**、**规划**或**审查**，无需每次重新挑选 Provider、模型、思考级别和模式。

- **对你来说**：一次选择即可应用保存的 Provider、模型、模式、思考级别、功能选项和可选的系统提示词。
- **对负责编排的 Agent 来说**：**适用场景**说明可以帮助它判断何时为委派的子 Agent 选择这组设置。

## 创建 Agent 配置 {#create-an-agent-profile}

1. 打开 **设置 → 主机 → 智能体配置文件**。
2. 选择 **新建配置**，并为它命名，例如 **UI 工作**。
3. 选择 [Provider](/docs/providers)、模型、模式、思考级别以及可用的功能选项。
4. 可选填写 **系统提示词**，用于指导通过此配置启动的新 Agent 会话。
5. 在 **适用场景** 中填写该配置适合处理的工作类型。
6. 选择 **保存**。

Agent 配置保存在该主机的 `daemon.agentProfiles` 中。可用的设置项取决于你选择的 Provider 和模型。

## 一键应用设置 {#apply-settings-in-one-click}

创建 Agent 会话时，打开模型选择器，在 **配置文件** 下选择已保存的条目。Paseo 会将该配置的所有值填入 Agent 控件中，发送提示词之前你仍可以单独调整任意设置。

**系统提示词**仅适用于新的 Agent 会话。将 Agent 配置应用到已在运行的会话时，Paseo 会忽略系统提示词。

应用 Agent 配置只会写入对应设置值，不会将会话与该配置绑定。修改已保存的 Agent 配置仅影响之后的选择，不会改动正在运行的 Agent 会话。

## 用说明指导委派 {#guide-delegation-with-notes}

**适用场景**字段存储该配置的路由说明。Paseo 会通过 [`list_profiles`](/docs/reference/mcp#list_profiles) 工具向负责编排的 Agent 公开已保存的 Agent 配置及其说明，方便它在启动子 Agent 前先做判断。

为每个 Agent 配置设定清晰的专长：

| Agent 配置 | 示例说明                                                |
| ---------- | ------------------------------------------------------- |
| UI 工作    | 用于组件、布局、样式和视觉打磨。                        |
| 规划       | 用于架构设计、排查根本原因以及比较不同的实现方案。      |
| 审查       | 用于独立审查 diff、正确性、缺失的测试和不必要的复杂度。 |

每个配置可以使用不同的 Provider 和模型，也可以对同一个模型保存不同的参数组合。

在[启用 Paseo 工具](/docs/orchestration#get-started)后，你可以让 Agent 根据配置委派工作：

> 查看我的 Paseo Agent 配置及其说明。为设置页面的 UI 改动选择一个配置，然后用审查配置对 diff 做一次独立审查。

编排者会调用 [`list_profiles`](/docs/reference/mcp#list_profiles)，为每项任务选择合适的设置并启动子 Agent。说明仅用于指导设置选择，子 Agent 的具体工作内容仍应写在它的任务提示词中。

[`create_agent`](/docs/reference/mcp#create_agent) 没有 `profile` 参数。按下表传入所选配置的值：

| `list_profiles` 字段 | `create_agent` 输入                     |
| -------------------- | --------------------------------------- |
| `provider` + `model` | `provider`，格式为 `<provider>/<model>` |
| `modeId`             | `settings.modeId`                       |
| `thinkingOptionId`   | `settings.thinkingOptionId`             |
| `systemPrompt`       | `settings.systemPrompt`                 |
| `options`            | `settings.features`                     |

省略未设置的选项。如果配置没有 `model`，请先选择一个模型，再调用 `create_agent`。

主机启用用量报告后，有匹配报告的配置会通过 `usageReportIds` 引用 `list_profiles` 返回的顶层 `usage` 映射中的报告。

内置的 [Paseo 技能](/docs/skills#paseo-paseo-reference)会指示 Agent 在委派前查看已保存的配置并阅读说明。如果没有匹配的配置，它会引导 Agent 检查已配置的 [Provider](/docs/providers) 和模型，并向你说明所采用的备选方案。

## 使用自定义模式 {#use-a-custom-mode}

Agent 配置适用于整台主机。Paseo 从 daemon 用户的主目录加载模式，因此仅在项目中定义的模式不会出现在配置编辑器中。

1. 按照 [OpenCode 指南](/docs/providers/opencode#add-a-global-coordinator)创建全局 `coordinator` 模式。
2. [创建 Agent 配置](#create-an-agent-profile)，选择 **OpenCode** 和 `coordinator` 模式。
3. 在 **系统提示词** 中填写“按严重程度列出问题，并为每个问题附上文件路径和行号”。
4. 在 **适用场景** 中填写“用于协调审查，不用于直接修改文件”。

**直接启动时**，保持 **Auto Accept** 关闭，以便审批 shell 命令。

**委派时**，请让编排者调用 `create_agent` 时将 `settings.features.auto_accept` 显式设为 `false`。如果未操作过开关，保存的配置中可能没有这个选项。无人值守的编排者省略该选项时，Paseo 会自动批准 shell 命令。
