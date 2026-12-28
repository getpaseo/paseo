---
title: Git worktree
description: 在隔离的 Git worktree 中运行 Agent，并配置 .worktreeinclude、初始化与清理钩子、脚本、长时间运行的服务和终端。
nav: Git worktree
---

# Git worktree {#git-worktrees}

Git worktree 为[工作区](/docs/workspaces)提供独立的工作目录和分支，让并行的 Agent 会话可以同时编辑代码而互不干扰。

本页介绍 worktree 的存放位置、分支与 PR 的检出方式、`.worktreeinclude` 如何复制 Git 忽略的文件，以及如何通过 `paseo.json` 配置初始化钩子、脚本、服务和终端。

## 目录结构与工作流程 {#layout-and-workflow}

默认情况下，Paseo 在 `$PASEO_HOME/worktrees/` 下创建 worktree，并按源检出路径的哈希分组。你可以在 `config.json` 中使用 `worktrees.root` 修改基础目录。每个 worktree 在对应工作区创建时都会获得一个 slug 和一个分支。

```text
~/.paseo/worktrees/
└── 1vnnm9k3/               # hash of source checkout path
    ├── tidy-fox/           # worktree slug
    └── bold-owl/
```

使用自定义根目录时，Paseo 会在其下保持相同的哈希目录结构：

```json
{
  "worktrees": {
    "root": "/mnt/fast/paseo-worktrees"
  }
}
```

插件可以通过 [`worktree.create.before`](/docs/reference/plugins#worktreecreatebefore) 将 worktree 放到磁盘上的任意位置。[worktree-placement 示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/worktree-placement) 会把 worktree 放在源检出目录旁边。Paseo 会验证该路径，拒绝已存在的目标目录，并在该位置管理列表、归档和删除。恢复时直接使用已记录的路径，不运行创建钩子。

典型的 worktree 生命周期如下：

1. 使用 **新建 worktree** 隔离方式创建工作区。Paseo 会创建 worktree、复制 `.worktreeinclude` 匹配的文件并运行 setup 钩子。
2. 在该工作区中启动一个或多个 Agent 会话、终端或服务。
3. 对照基础分支审查 diff，然后合并分支或创建 PR。
4. 归档工作区。参见[归档时会删除什么](#what-archiving-removes)。

定时任务运行结束后默认会自动归档其工作区。关闭 **运行结束后归档**（Archive on finish），即可[保留运行工作区](/docs/schedules#keep-run-workspaces)及其 worktree，直到你手动归档。

## 创建由 worktree 支撑的工作区 {#create-a-worktree-backed-workspace}

在应用中，将 **隔离** 设为 **新建 worktree**，然后选择一个分支或 PR。在列表旁边选择新 worktree 对所选项的处理方式：

- **新建分支** 从该选择创建一个新分支。选择分支时默认采用此项。
- **检出** 直接在所选分支上工作。选择 PR 时默认采用此项。

从 PR 新建分支时，新分支从该 PR 的最新提交开始且不设置上游分支，因此推送不会覆盖原 PR 分支。工作区的基础分支为该 PR 的分支（如果 PR 来自 fork，则为基础目标分支）。

Git 同一时间只允许一个 worktree 检出某个分支。如果你对已被其他 worktree 检出的分支选择 **检出**，Paseo 会在 **已有 worktree** 下选中该 worktree，而不会创建重复副本。

以下 CLI 示例默认以当前目录为源检出。传入 `--path ~/dev/my-app` 可指定其他检出目录（参见 [CLI 工作区命令](/docs/reference/cli#paseo-workspace)）。

从基础分支分出新分支：

```bash
paseo workspace create \
  --isolation worktree \
  --mode branch-off \
  --new-branch feature/auth \
  --worktree-slug feature-auth \
  --base origin/main
```

使用 `origin/main` 可显式基于远程跟踪分支创建。Paseo 会先于 `refs/heads/main` 解析远程跟踪引用，因此当本地分支领先远程时，`--base main` 可能会遗漏未推送的本地提交。如需基于本地提交分出分支，请传入 `refs/heads/main`。

检出一个已有分支：

```bash
paseo workspace create \
  --isolation worktree \
  --mode checkout-branch \
  --branch feature/existing \
  --worktree-slug existing-copy
```

在独立工作区中打开一个 PR：

```bash
paseo workspace create \
  --isolation worktree \
  --mode checkout-pr \
  --pr-number 2186
```

当 Paseo 无法从源检出推断代码托管平台时，添加 `--forge <name>`。

## 在已有 worktree 中工作 {#work-in-an-existing-worktree}

要在磁盘上已有的 Git worktree 中继续工作，将 **隔离** 设为 **已有 worktree** 并选择目标目录。列表会显示该仓库的所有 Git worktree，包括使用 `git worktree add` 创建的目录。工作区会沿用该 worktree 当前检出的分支，Paseo 不会新建分支，也不会运行 setup。

在 CLI 中，指向该 worktree 目录创建一个本地工作区：

```bash
paseo workspace create --isolation local --path ~/dev/my-app-feature
```

## 使用 .worktreeinclude 复制本地文件 {#copy-local-files-with-worktreeinclude}

在源检出根目录添加 `.worktreeinclude` 文件，可以将 `.env` 或本地配置文件等选定的 Git 忽略文件复制到新建的 worktree 中。Paseo 会在 setup 钩子、终端和首个 Agent 会话启动之前复制匹配的文件。

如果项目的 `.gitignore` 忽略了 `.env` 和 `config/*.local.json`，可以创建以下 `.worktreeinclude`：

```gitignore
.env
config/*.local.json
```

通过 Paseo 创建 worktree 时，已有的 `.env` 和 `config/dev.local.json` 等匹配文件会被复制到新 worktree 的相同相对路径，同时仍保持不被 Git 跟踪。你可以提交 `.worktreeinclude` 与团队共享匹配规则；每位成员只需在本地提供各自的忽略文件。

### 模式语法 {#pattern-syntax}

`.worktreeinclude` 使用 gitignore 语法，每行一条模式。注释以 `#` 开头，前缀 `!` 可排除先前的匹配项：

```gitignore
# Local environment and configuration
.env
config/*.local.json
!config/production.local.json
```

模式只会匹配 Git 已经忽略的文件。在 `.worktreeinclude` 中列出路径并不会让 Git 忽略它，仍需正常配置 `.gitignore`。已跟踪文件以及未被 Git 忽略的未跟踪文件都不会被复制。

对于被 Git 整体忽略的目录（例如 `node_modules/`），除非模式明确写出该目录或其中的路径，否则 Paseo 不会进入该目录查找。像 `.env` 这样的纯文件名会匹配 `.env` 和 `apps/web/.env`，但不会匹配 `node_modules/pkg/.env`。要从被忽略的目录中复制文件，请在模式中直接写出该目录，例如 `node_modules/pkg/.env` 或 `.secrets/`。第一段路径带有通配符的模式（例如 `**/.env` 或 `*/.env`）会扫描包括 `node_modules/` 在内的所有被忽略目录，因此在大型仓库中应直接指定具体目录。

### 文件复制时机 {#when-files-are-copied}

内置的 `worktree-include` 插件从源检出目录读取 `.worktreeinclude`（源检出本身也可以是另一个 worktree）。需保持该插件处于启用状态，复制才会执行。

- 没有 `.worktreeinclude` 时，不会复制任何文件。
- 匹配文件必须存在于源检出中，且在目标 worktree 中仍处于 Git 忽略且未跟踪状态。
- 不受信任的跨仓库检出（例如 fork PR）会跳过复制。
- 目标中已存在的文件会被跳过，以保留其原有内容。
- 复制仅在 worktree 创建期间执行一次，之后不会在检出之间持续同步。
- 复制出错或目标路径包含符号链接会中止创建并删除新建的 worktree。请避免包含符号链接目录或嵌套仓库，它们无法作为文件复制。

本地已有的文件适合用 `.worktreeinclude` 复制；安装依赖、生成文件或拉取密钥则应使用 [setup 钩子](#setup-and-teardown)。setup 运行时，复制的文件已经就位。

## paseo.json {#paseojson}

在仓库根目录放置 `paseo.json` 来配置 worktree 钩子、脚本、服务和自动打开的终端。如果新建 worktree 的检出中已包含已提交的 `paseo.json`，Paseo 会保留并读取该文件；如果检出中不存在该文件，Paseo 会从源工作目录复制 `paseo.json`（包括未提交的修改）。完整字段见[配置参考](/docs/reference/configuration#paseojson)。

```json
{
  "worktree": {
    "setup": "npm ci",
    "teardown": "rm -rf .cache"
  },
  "scripts": {
    "test": { "command": "npm test" },
    "web": { "command": "npm run dev", "type": "service", "port": 3000 }
  }
}
```

## Setup 与 teardown {#setup-and-teardown}

插件可以通过 [`worktree.create.after`](/docs/reference/plugins#worktreecreateafter) 在 setup、终端和首个 Agent 会话启动之前写入文件。

`setup` 在 worktree 创建完成且 `.worktreeinclude` 文件复制完毕后运行一次，用于安装依赖或初始化项目。`teardown` 在归档工作区期间、删除 worktree 目录之前运行。

```json
{
  "worktree": {
    "setup": "npm ci\nnpm run db:migrate",
    "teardown": "npm run db:drop || true"
  }
}
```

两个字段都接受多行 shell 脚本或命令数组；无论哪种写法，命令都会按顺序依次执行。

命令以 worktree 目录作为 `cwd` 运行。使用 `$PASEO_SOURCE_CHECKOUT_PATH` 可以访问原始检出中的文件，例如未跟踪的配置或本地缓存。

所有 teardown 命令默认共用 1 分钟时限。可以通过 `teardownTimeoutMs` 按毫秒修改时限：

```json
{
  "worktree": {
    "teardown": "docker compose down",
    "teardownTimeoutMs": 300000
  }
}
```

达到时限后，Paseo 会尝试终止该命令及其子进程并停止等待输出。如果 teardown 失败或超时，工作区仍会完成归档，而 worktree 会保留在磁盘上。`teardownTimeoutMs` 接受 `1` 到 `2147483647` 之间的整数；其他值会回退到默认时限。

## 脚本与服务 {#scripts-and-services}

`scripts` 定义可以在 worktree 中按需运行的具名命令。为脚本设置 `"type": "service"` 后，Paseo 会将其作为长时间运行的进程进行监管、分配本地端口（`http://localhost:<port>`）并监测健康状态。由于 daemon 不再反向代理工作区服务，如需从其他设备访问服务，请开启[公共隧道](#public-tunnels)。

你可以在应用的 **Scripts** 菜单中运行它们，也可以在自动化流程中使用 [`paseo script`](/docs/reference/cli#paseo-script) 和 [MCP 工作区脚本工具](/docs/reference/mcp)进行管理。

### 普通脚本 {#plain-scripts}

```json
{
  "scripts": {
    "test": { "command": "npm test" },
    "lint": { "command": "npm run lint" },
    "generate": { "command": "npm run codegen" }
  }
}
```

### 服务 {#services}

```json
{
  "scripts": {
    "web": {
      "type": "service",
      "command": "npm run dev -- --port $PASEO_PORT",
      "port": 3000
    },
    "api": {
      "type": "service",
      "command": "npm run api -- --port $PASEO_PORT"
    }
  }
}
```

省略 `port` 可让 Paseo 自动分配端口。让服务绑定 `$PASEO_PORT` 而不是写死端口，确保每个 worktree 运行独立副本时不发生端口冲突。

`paseo.json` 中没有 `healthcheck` 字段。Paseo 会自动每隔 3 秒对每个正在运行的 `service` 脚本所分配的端口发起 TCP 探测，并在工作区行和 **Scripts** 菜单中显示服务是否健康。

### 动态端口分配 {#dynamic-port-allocation}

默认情况下，Paseo 向操作系统申请一个可用的临时端口。你可以在 `~/.paseo/config.json` 中全局配置端口范围，或在 `paseo.json` 中按项目配置（范围包含两端）：

```json
// ~/.paseo/config.json
{
  "worktrees": {
    "servicePorts": { "range": "3000-4000" }
  }
}
```

```json
// paseo.json
{
  "worktree": {
    "servicePorts": { "range": "3000-4000" }
  }
}
```

项目中的 `servicePorts` 配置块会替换全局配置块。在具体服务上显式指定的 `port` 优先级高于以上两种设置。

设置 `blockSize` 后，同一工作区内的脚本和服务可共用一段连续端口。启动配置也会获得端口段，未指定大小时使用 100 个端口。这样，现有的 Compose 封装脚本或主机上的开发脚本可以自行选择端口，无需把每个进程都声明为 Paseo 服务。

```json
{
  "worktree": {
    "servicePorts": { "range": "20000-50000", "blockSize": 100 }
  }
}
```

未设置 `blockSize` 时，Paseo 仍按服务分配端口，也不会以 `@workspace` 调用 `portScript`。端口段在 daemon 的运行期间保持有效，供同一工作区内使用端口段的命令共用。单独声明的服务仍按原有方式分配 `$PASEO_PORT`，显式设置的服务端口不包含在工作区端口段内。

如果使用外部分配器，请改为配置 `portScript`：

```json
{
  "worktree": {
    "servicePorts": { "portScript": "/usr/bin/portmake" }
  }
}
```

Paseo 在工作区目录中直接执行 `portScript`（不经过 shell），并传入四个位置参数：服务名称、工作区 ID、分支名称（分离头指针时为空字符串）和 worktree 路径。相同的值也会写入环境变量 `PASEO_SCRIPTNAME`、`PASEO_WORKSPACE_ID`、`PASEO_BRANCH_NAME` 和 `PASEO_WORKTREE_PATH`。由于不通过 shell 执行，`portScript` 必须指向真正的可执行文件（编译后的二进制文件，或带有 `#!/bin/bash` 等 shebang 的脚本），不能是内联 shell 命令或管道。

该可执行文件必须向 stdout 输出一个有效的 TCP 端口。在同一配置块中，`portScript` 优先于 `range`。Paseo 信任外部分配器返回的端口，即使该端口已被占用（例如供 Paseo 附着到已有服务）。

当脚本或服务配置了 `blockSize`，或有启动配置运行时，Paseo 会以服务名 `@workspace` 调用外部分配器一次，并通过 `PASEO_PORT_COUNT` 传入所需的端口数量。请输出端口段的第一个端口。

### 工作区启动配置 {#workspace-launches}

如果已有命令能启动整套开发环境（例如同时运行 Docker Compose 和主机进程的脚本），请使用 `launches`。脚本、服务和启动配置都在同一个 **运行** 菜单中。请按命令的用途选择：

| 类型     | 用途                                           |
| -------- | ---------------------------------------------- |
| 脚本     | 按需执行一次的命令，例如测试或迁移。           |
| 服务     | 长期运行的单个服务，分配一个 HTTP 端口。       |
| 启动配置 | 现有的开发入口，可查看终端输出并发现多个端口。 |

启动配置沿用项目已有的编排方式：

```json
{
  "worktree": {
    "servicePorts": { "range": "20000-50000", "blockSize": 100 }
  },
  "launches": {
    "dev": { "command": "./bin/dev" },
    "full": { "command": "./bin/dev --full" }
  }
}
```

命令以所选工作区为工作目录。请勿将这类命令配置为 `scripts` 下的服务：服务只获得一个 `$PASEO_PORT`，而启动配置可使用从 `$PASEO_PORT_BASE` 到 `$PASEO_PORT_END` 的共享端口段。项目的启动配置优先于 worktree 中的同名脚本。Paseo 会隐藏旧脚本，并在运行启动配置前停止它。

每个工作区同时只能运行一个启动配置。选择 **切换** 会停止当前命令，再运行所选命令。选择 **输出** 可打开终端标签页，查看 stdout 和 stderr。列表会显示运行、停止或最近的退出码。即使显示运行中，子服务也可能尚未就绪。

Paseo 会探测端口段内正在监听的 TCP 端口。探测会区分 HTTP 与普通 TCP 监听端口，不会自动将它们公开。此机制适用于主机监听端口和 Docker 发布的端口。

Docker、依赖项和重启策略由你的命令负责。Unix 上使用 Bash，Windows 上使用 PowerShell，与交互式 shell 的设置无关。命令退出后，启动配置也会停止。请让命令在前台运行，这样 Paseo 才能停止它。单独运行 `docker compose up -d` 会立即退出，不适合作为启动命令。

```bash
paseo launch ls
paseo launch start dev
paseo launch stop dev
```

要在临时的 Node.js 项目中试用切换功能，可以在 `paseo.json` 中将 `launches` 设置为：

```json
{
  "launches": {
    "dev": {
      "command": "node -e \"require('node:http').createServer((req, res) => res.end('dev')).listen(Number(process.env.PASEO_PORT_BASE), '127.0.0.1')\""
    },
    "full": {
      "command": "node -e \"require('node:http').createServer((req, res) => res.end('full')).listen(Number(process.env.PASEO_PORT_BASE), '127.0.0.1')\""
    }
  }
}
```

在 **运行** 菜单中启动 `dev`，打开检测到的 HTTP 链接。切换到 `full` 后打开它的链接。响应会从 `dev` 变成 `full`，端口段保持不变。
在桌面版 Paseo 中，打开受支持的远程主机上的 HTTP 端口时，工作区浏览器标签页会通过该主机的网络显示预览。

### 公共隧道 {#public-tunnels}

每个运行中的服务都监听在分配给它的 `http://localhost:<port>` 上。要通过 HTTPS 公开分享运行中的服务，请打开工作区的 **Scripts** 菜单，选择 **隧道**，然后选择一个已注册的隧道提供程序（例如 Cloudflare Tunnel 或 Tailscale Funnel）。当你停止或重启服务、进程退出或归档工作区时，Paseo 会自动关闭该隧道。

### 服务之间的访问 {#service-to-service}

同一工作区中启动的服务可以通过环境变量获取彼此的本地端口和 URL。以上述 `web` 和 `api` 服务为例，每个进程会收到：

```text
PASEO_PORT=3000                         # this service's port
PASEO_URL=http://localhost:3000         # this service's local URL
PASEO_SERVICE_API_PORT=51732
PASEO_SERVICE_API_URL=http://localhost:51732
PASEO_SERVICE_WEB_PORT=3000
PASEO_SERVICE_WEB_URL=http://localhost:3000
```

脚本名称会转为大写，非字母数字字符替换为 `_`。让前端指向 `$PASEO_SERVICE_API_URL`，而不是写死端口。

## 终端 {#terminals}

配置 `worktree.terminals` 可在 worktree 创建时自动打开终端，例如用于查看日志或保持交互式 shell 就绪：

```json
{
  "worktree": {
    "terminals": [
      { "name": "logs", "command": "tail -f dev.log" },
      { "name": "shell", "command": "bash" }
    ]
  }
}
```

## 环境变量 {#environment-variables}

Setup 钩子、teardown 钩子、普通脚本和服务都能读取以下环境变量：

- `$PASEO_SOURCE_CHECKOUT_PATH`：原始仓库根目录。
- `$PASEO_WORKTREE_PATH`：worktree 目录。
- `$PASEO_BRANCH_NAME`：worktree 所在分支。
- `$PASEO_WORKTREE_PORT`：旧版按 worktree 分配的端口（在服务中优先使用 `$PASEO_PORT`）。

服务还会额外收到：

- `$PASEO_PORT`：该服务分配到的端口。
- `$PASEO_URL`：该服务的本地 URL（`http://localhost:<port>`）。如需从其他设备访问，请开启[公共隧道](#public-tunnels)。
- `$PASEO_SERVICE_<NAME>_PORT` 和 `$PASEO_SERVICE_<NAME>_URL`：同工作区其他服务的端口和 URL。
- `$HOST`：仅本地访问的 daemon 为 `127.0.0.1`，绑定所有网络接口时为 `0.0.0.0`。

## 管理工作区 {#manage-the-workspace}

通过 CLI 列出、重命名、归档工作区，或在其中运行 Agent（参见 [CLI 工作区命令](/docs/reference/cli#paseo-workspace)）：

```bash
paseo workspace ls
paseo run --workspace <workspace-id> "implement auth"
paseo workspace rename <workspace-id> "Auth rework"
```

即使不加 `--force`，归档也可能删除 Git 忽略的文件。请先查看[归档时会删除什么](#what-archiving-removes)。

```bash
paseo workspace archive <workspace-id>
```

通过一条命令同时创建由 worktree 支撑的工作区并启动首个 Agent 会话：

```bash
paseo run \
  --new-workspace worktree \
  --worktree-mode branch-off \
  --new-branch feature/auth \
  --base origin/main \
  "implement auth"
```

### 归档时会删除什么 {#what-archiving-removes}

只有确认 worktree 归 Paseo 所有，且没有仍在使用它的活跃工作区时，Paseo 才会删除该 worktree 目录。归档本地工作区或使用手动创建的 worktree 的工作区时，检出目录会保留在磁盘上。

如果归档会删除 Paseo 所有的 worktree，已暂存或未暂存的更改，以及 Git 未忽略的未跟踪文件，默认都会阻止归档。Git 忽略的文件（包括 `.worktreeinclude` 复制的文件）即使未使用 `--force`，也可能随目录一起删除。

使用 `--force`（API 中为 `force: true`）可跳过归档安全检查，允许删除未提交的更改和未跟踪的文件。所有权检查和活跃工作区检查仍然适用。如果 teardown 或删除失败，工作区仍可能成功归档。CLI 会在有原因可报告时显示 **RETAINED PATH** 和 **REASON**。在 JSON 输出中，`removedDirectory` 表示删除是否成功，`directoryLeftBehind`（如果存在）会给出保留的路径和原因。
