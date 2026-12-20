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

内置的 [Paseo 技能](/docs/skills#paseo-paseo-reference)会指示 Agent 在委派前查看已保存的配置并阅读说明。如果没有匹配的配置，它会引导 Agent 检查已配置的 [Provider](/docs/providers) 和模型，并向你说明所采用的备选方案。

## 将自定义模式与角色指令和权限结合 {#pair-custom-modes-with-role-instructions-and-permissions}

当某个角色需要独立的工具规则和默认值时，可以将自定义 Provider 模式与 Agent 配置结合使用。

由于配置是主机级的，Paseo 会从 daemon 的主目录范围而不是项目工作区加载配置可选项。如果你希望自定义模式出现在配置表单和多个工作区中，请在 Provider 的全局配置中定义它。项目级模式只会出现在对应的工作区中。

如果自定义模式没有内置权限等级（例如自定义 OpenCode Agent），Paseo 对 MCP 调用方会将其视为未分级：受限调用方无法启动或切换到该模式，但已在同一 Provider 的同一模式中运行的调用方可以保持该模式。

请将每项设置放在各自负责的层级中：

| 层级                | 作用范围                            | 用途                                                  |
| ------------------- | ----------------------------------- | ----------------------------------------------------- |
| Provider 模式定义   | 全局或工作区                        | 在 Paseo 内外都会生效的角色默认值和工具规则。         |
| 配置 `systemPrompt` | 仅限新建的 Paseo 会话               | 启动会话时追加的额外角色指令。                        |
| 配置 `notes`        | 主机级（通过 `list_profiles` 公开） | 给编排者看的路由说明。具体任务应写在 Agent 提示词中。 |
| 配置 `options`      | 按配置生效                          | Provider 选项，例如 OpenCode 的 `auto_accept`。       |

### OpenCode 示例 {#opencode-example}

下面的示例在 OpenCode v2（Paseo 要求 v2.0.10 或更高版本；已在 v2.5.1 上验证）中定义一个全局协调者模式，并为它配对一个 Paseo 配置。它会拒绝直接编辑工具和原生子 Agent，对大多数 shell 命令发起审批提示，不宣称提供严格的只读隔离。

1. 创建 `~/.config/opencode/agents/coordinator.md`：

   ```markdown
   ---
   description: Coordinator (edits and subagents denied; shell prompts except selected git inspection commands)
   mode: primary
   permissions:
     - action: edit
       resource: "*"
       effect: deny
     - action: subagent
       resource: "*"
       effect: deny
     - action: shell
       resource: "*"
       effect: ask
     - action: shell
       resource: "git status"
       effect: allow
     - action: shell
       resource: "git status *"
       effect: allow
     - action: shell
       resource: "git diff *"
       effect: allow
     - action: shell
       resource: "git log *"
       effect: allow
   ---

   Summarize findings and delegate edits instead of modifying files directly.
   ```

   配置注意事项：
   - OpenCode 按“最后匹配生效”的顺序评估规则，因此要把 `shell: "*"`（`ask`）放在具体的 `allow` 规则之前。
   - 拒绝 `subagent` 可以让委派留在 Paseo 工具上，而不是使用 OpenCode 原生子 Agent。
   - 权限规则不是操作系统沙箱，也不是严格的只读边界。批准弹出的 shell 命令仍可写入文件，`git diff *` 这类通配规则不会检查参数（例如 `--output`），已连接的 MCP 工具也保留各自的权限。
   - OpenCode v2 的 Agent Markdown 使用包含 `{ action, resource, effect }` 的 `permissions` 列表，动作名为 `shell` 和 `subagent`。OpenCode v1（以及 Paseo 的 [`options.permission`](/docs/reference/sdk#opencode)）使用 `bash` 和 `task`，Paseo 连接 v2 时会自动转换。

2. 在 `$PASEO_HOME/config.json` 的 `daemon.agentProfiles` 下添加对应条目（如需固定模型，可添加 `model`）：

   ```json
   {
     "daemon": {
       "agentProfiles": [
         {
           "id": "coordinator",
           "name": "Coordinator",
           "provider": "opencode",
           "modeId": "coordinator",
           "options": {
             "auto_accept": false
           },
           "systemPrompt": "Coordinate work and report concise decisions. Do not edit files directly.",
           "notes": "Coordination and review routing (edits denied; most shell commands prompt). Do not select for repository edits."
         }
       ]
     }
   }
   ```

   `auto_accept: false` 会保留 `ask` 审批提示，不会覆盖 `deny`。将 `auto_accept` 设为 `true` 会自动批准工具权限提示；提问表单仍会提示。

3. 检查编译后的模式并重载 Paseo：

   ```bash
   opencode debug agents --standalone
   paseo reload
   ```

   在无关目录中运行 `opencode debug agents --standalone` 以确认全局发现和规则顺序（如果 OpenCode 后台服务正在运行，请运行 `opencode reload`）。`paseo reload` 会热重载 `daemon.agentProfiles`，详见[可热重载与需重启的设置](/docs/reference/configuration#reloadable-settings)。如果新的全局模式尚未出现在缓存的 Provider 快照中，请在 Paseo 中刷新 Provider 或在空闲时重启 daemon。
