---
title: 配置
description: 使用 config.json 配置 Paseo daemon，通过 paseo reload 热重载更改，并自定义元数据生成。
nav: 配置
---

# 配置 {#configuration}

托管运行的 Paseo daemon 从 `$PASEO_HOME/config.json` 和内置默认值加载配置。前台部署可以在此文件之上叠加环境变量。

## 配置存放在哪里 {#where-configuration-lives}

默认情况下，Paseo 的主目录位于 `~/.paseo`，主配置文件路径为：

```bash
~/.paseo/config.json
```

你可以通过环境变量 `PASEO_HOME` 或 CLI 的 `--home <dir>` 参数更改主目录。添加 `"$schema": "https://paseo.sh/schemas/paseo.config.v1.json"` 即可在编辑器中获得自动补全与校验，也可以在 [`config.json` 架构](/docs/reference/configuration#configjson)中查看全部配置项。

## 优先级 {#precedence}

托管方式的 `paseo daemon start` 和 Paseo 桌面应用先加载内置默认值，再应用 `config.json`。托管启动会移除继承来的 daemon 配置环境变量，使 `config.json` 保持权威。

前台运行的 `paseo daemon run`、Docker 容器以及直接由进程管理器启动的实例会在 `config.json` 之后应用部署[环境变量](/docs/reference/configuration#environment-variables)。旧版进程管理器参数在 worker 重启后仍保持原有优先级。`daemon.hostnames` 和 `daemon.cors.allowedOrigins` 等列表字段会在不同来源间追加合并。

## 最小示例 {#minimal-example}

在 `config.json` 中配置监听地址、允许的主机名以及内置 Agent 工具：

```json
{
  "$schema": "https://paseo.sh/schemas/paseo.config.v1.json",
  "version": 1,
  "daemon": {
    "listen": "127.0.0.1:6767",
    "hostnames": ["localhost", ".localhost"],
    "tools": {
      "enabled": true
    }
  }
}
```

## 应用更改 {#apply-changes}

通过 CLI 安全编辑 `config.json`：

```bash
paseo daemon config get daemon.listen --home ~/paseo-test
paseo daemon config set daemon.listen 127.0.0.1:6800 --home ~/paseo-test
paseo daemon config unset features.webUi.enabled --home ~/paseo-test
```

`get [path]` 会读取已配置的值，不会创建主目录，并将缺失字段标记为 unset。`set` 会优先按 JSON 解析输入，否则按字符串处理（传入 `--string` 可强制作为字面字符串）。传入 `--json` 可输出 JSON，包含点号的动态键请传入完整对象 JSON。未知路径、无效值以及损坏的现有文件都会被拒绝且不会写入。密码请通过 `paseo daemon set-password` 管理。

校验通过的编辑会保存文件，并在实例可达时自动执行一次重新加载。输出会区分已生效的更改、需要重启的路径以及部署覆盖项。已停止或不可达的实例会报告 **saved; not applied**；重新加载失败时会报告 **saved; reload failed** 并返回非零退出码，同时保留已保存的文件。配置编辑不会隐式重启 daemon。

在编辑器中直接修改 `config.json` 后，重新加载正在运行的 daemon：

```bash
paseo reload
```

daemon 会在应用任何更改前校验整个文件。它会立即应用 `daemon.tools`、`agents.providers` 和 `daemon.auth.password` 等支持热重载的设置，并列出仍需重启或被部署环境变量控制的路径（`overrideControlledPaths`）。

修改 `daemon.listen` 的主监听地址或编辑 `log` 等设置需要重启 daemon。完整逐项清单位于[可热重载与需要重启的设置](/docs/reference/configuration#reloadable-settings)。如果 `paseo reload` 报告了需要重启的路径，请运行：

```bash
paseo daemon restart
```

## 常用设置 {#common-settings}

### 监听地址 {#listen-addresses}

将 `daemon.listen` 设为单个 TCP 地址、逗号分隔的多个 TCP 地址（例如 `127.0.0.1:6767,100.101.102.103:6767`），或 Unix 套接字或命名管道路径（即使包含逗号也始终视作单个地址）。

第一个地址为主监听地址，修改后需要重启。增删额外的 TCP 监听地址可通过 `paseo reload` 实时生效；移除额外地址会断开经由该地址连接的客户端。daemon 会重试暂不可用的额外地址，并在 `paseo daemon status` 中显示其状态。

### Agent Provider 与空闲运行时 {#agent-providers-and-idle-runtimes}

参考 [Provider](/docs/providers) 在 `agents.providers` 下配置内置 Provider 覆盖项与自定义 Provider。

当 daemon 的基础安全条件及 Provider 已实现的安全检查允许清理时，Paseo 会在可恢复的 Agent 空闲 1 小时后释放其运行时进程；发送下一条提示词时会恢复同一段对话。`agents.idleRuntimeCleanup` 默认为 `true`。你可以在 **设置 → 主机 → 守护进程** 中关闭 **释放空闲智能体**，或在 `config.json` 中关闭：

```json
{
  "agents": {
    "idleRuntimeCleanup": false
  }
}
```

在设置界面或运行 `paseo reload` 后该更改会实时生效。进行中的工作、子 Agent、待发送的完成通知以及运行中的 ACP 终端都会阻止清理。

### 系统提示词 {#system-prompts}

在 `config.json` 中设置 `daemon.appendSystemPrompt`，为 Agent 会话请求附加的系统指令：

```json
{
  "daemon": {
    "appendSystemPrompt": "Always answer in haiku."
  }
}
```

指令能否传递取决于 Provider 适配器。Paseo 的 ACP 适配器无法应用 `daemon.appendSystemPrompt` 或单个 Agent 的 `systemPrompt`，包括插件钩子提供的指令。这一限制适用于使用 `extends: "acp"` 的自定义 Provider，也适用于使用 ACP 适配器的内置 Provider。这些指令不会通过 Paseo 传递给 Provider。请使用支持指令传递的 Provider，或通过 Agent 自身支持的机制配置指令。

配置了非空白指令时，ACP 适配器会在每次打开交互式会话时记录一条警告，恢复会话时也一样。警告会标明 Provider 和受影响的字段，不会记录指令内容。仅用于读取历史记录的会话不会触发警告。

配置重新加载成功、`paseo daemon config get` 的输出或持久化配置中存在相应字段，只能确认配置状态，不能证明指令已传递给 Provider。即使所选适配器无法应用这些指令，Paseo 仍会保留请求的配置。

### worktree {#worktrees}

Paseo 默认在 `$PASEO_HOME/worktrees` 下创建托管 worktree。设置 `worktrees.root` 可将新 worktree 放到其他位置（相对路径基于 `PASEO_HOME` 解析，修改后需要重启 daemon）：

```json
{
  "worktrees": {
    "root": "/mnt/fast/paseo-worktrees"
  }
}
```

按项目配置的 worktree 初始化命令、清理钩子、脚本和服务位于仓库根目录的 [`paseo.json`](/docs/worktrees#paseojson) 中。

### 密码认证与中继 {#password-authentication}

运行 `paseo daemon set-password` 为网络 HTTP 和 WebSocket 访问设置密码。密码优先级、配对邀请与权限预设详见[访问与权限](/docs/server/access-and-permissions)。

通过 `daemon.relay.enabled` 和 `daemon.relay.requireProtectedSecurity` 控制可选中继。配对与连接流程位于[远程访问](/docs/server/remote-access)，加密协议与默认值位于[中继加密](/docs/security/relay-encryption)。

### 内置 Web UI、日志与语音 {#bundled-web-ui-logging-and-voice}

- **内置 Web UI**：按[自托管 Web UI](/docs/server/web-ui) 启用 `features.webUi.enabled`，即可直接由 daemon 提供浏览器客户端。
- **日志**：在 [`log` 参考](/docs/reference/configuration#log)中调整控制台日志级别与轮转文件日志。
- **语音**：在[语音](/docs/voice)中了解如何通过 `features.dictation` 和 `features.voiceMode` 配置本地或云端听写与语音模式。

## 元数据生成 {#metadata-generation}

Paseo 会通过轻量的后台模型调用，独立于当前 Agent 会话生成简短文本：

- **工作区标题**：显示在侧边栏中的简短任务标签。
- **worktree 分支名**：新建 worktree 工作区使用的分支 slug。
- **提交信息**：为待提交改动生成的简洁提交说明。
- **PR 标题与正文**：打开 PR 时根据 diff 起草的标题与描述。

### 模型选择 {#model-selection}

Paseo 支持 **自动**（默认）与 **手动** 两种模式，可在 **设置 → 主机 → 工作区** 或 `config.json` 的 `agents.metadataGeneration.providers` 中配置。更改会在运行 `paseo reload` 时实时生效。

在 **自动** 模式下，Paseo 按以下顺序逐个尝试候选模型，直到成功：

1. 已启用 Provider 中匹配的 `haiku` 模型。
2. `gpt-5.4-mini`（低推理）。
3. `minimax-m3`。
4. `nemotron-3-super`。
5. 该 Agent 会话或草稿当前选中的模型（作为最后兜底）。

没有匹配的默认项会被跳过，去重后按顺序从上到下尝试。

在 **手动** 模式下，Paseo 只按顺序尝试 `agents.metadataGeneration.providers` 中列出的模型，不会附加内置默认值或当前选中模型。如果所有配置模型均失败，工作区标题与分支名将跳过生成，提交信息和 PR 则使用占位文本。所有失败记录都会写入 `$PASEO_HOME/daemon.log`，包含 Provider、模型与错误信息。

```json
{
  "agents": {
    "metadataGeneration": {
      "providers": [
        { "provider": "claude", "model": "claude-haiku-4-5-20251001", "thinkingOptionId": "low" },
        { "provider": "opencode" }
      ]
    }
  }
}
```

每个条目支持以下字段：

- `provider`（必填）：内置 Provider ID 包括 `claude`、`codex`、`copilot`、`opencode`、`pi` 和 `omp`，也支持任意自定义 Provider ID。
- `model`（可选）：具体模型 ID；省略时使用该 Provider 的默认模型。
- `thinkingOptionId`（可选）：该模型支持的推理或思考级别。

在 **设置 → 主机 → 工作区** 中选择模型会替换 `agents.metadataGeneration.providers` 的第一项，并保留其余自定义列表。切回 **自动** 会清空该列表。

### 主机级指令 {#host-wide-instructions}

在 **设置 → 主机 → 工作区** 的 **元数据生成 → 指令** 中，或在 `config.json` 中设置主机级风格指令（运行 `paseo reload` 后实时生效）：

```json
{
  "agents": {
    "metadataGeneration": {
      "instructions": "Write in Simplified Chinese. Keep phrasing consistent across titles and commits. Do not use em dashes."
    }
  }
}
```

主机级指令会与 Paseo 的默认风格共同作用于工作区标题、分支名、提交信息和 PR 草稿。如果项目同时在 `paseo.json` 中定义了风格指令，两者会共同生效，冲突时以项目指令为准。功能性约束（合法 Git 分支名与 JSON 输出格式）始终生效。

### 按项目设置指令 {#per-project-instructions}

在仓库根目录的 [`paseo.json`](/docs/reference/configuration#paseojson) 中添加 `metadataGeneration.<key>.instructions`，即可按仓库定制各类元数据的措辞。Paseo 会从仓库工作区（working tree）直接读取这些指令：

```json
{
  "metadataGeneration": {
    "title": { "instructions": "Keep titles to a few words, no leading verb." },
    "branchName": { "instructions": "Use the format <type>/<scope>-<short-desc>." },
    "commitMessage": { "instructions": "Follow Conventional Commits." },
    "pullRequest": { "instructions": "Include a Testing section in the body." }
  }
}
```

每个键均可选。设置某个键后会替换该类元数据的 Paseo 默认风格，而不是追加到默认风格之后，同时功能性输出要求依然生效。
