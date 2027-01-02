---
title: 工作区
description: 将工作目录、Agent 会话、终端、diff 和浏览器标签页组织到工作区中，并在隔离的 worktree 中并行运行任务。
nav: 工作区
---

# 工作区 {#workspaces}

工作区是 Paseo 中的基本工作单元。它指向 daemon 主机上的一个具体工作目录，并容纳该任务涉及的所有 Agent 会话、终端、文件编辑器、diff 和浏览器标签页。

## 项目包含工作区 {#projects-contain-workspaces}

侧边栏按项目组织工作区。项目是注册在 daemon 主机上的 Git 仓库或目录。

```text
my-app
├── main
├── fix-login-flow
└── redesign-settings
```

项目中的每个工作区都是独立的工作场所。你可以保留一个工作区用于主检出，再创建一个用于新功能，并用第三个打开一个 PR。

## 工作区包含会话 {#workspaces-contain-sessions}

Agent 会话在工作区中运行，每个会话以一个标签页打开。同一个工作区可以同时包含多个 Agent 会话、终端、文件预览、diff 和桌面端浏览器标签页，它们共享同一个工作目录。

例如，你可以让一个 Agent 会话实现功能，打开终端运行测试或开发服务器，在同一个工作区启动第二个 Agent 会话审查 diff（不修改文件），并在分栏浏览器中检查正在运行的应用。

## 跨设备排序 {#ordering-across-devices}

选择 **手动** 排序以拖动普通工作区，或拖动已置顶的工作区或标签页，即可将其顺序发布到已连接的 daemon。**创建时间** 和 **最后提示词** 保持自动排序，每台设备各自保留自己的排序偏好。同一主体下连接到该 daemon 的其他客户端会应用共享顺序，并在重连后恢复。离线移动操作会保留为待定状态，待当前运行中的客户端重连后合并到最新顺序中；若发生冲突，也会保留待定移动以便重试。已置顶工作区同样共享顺序。应用与 daemon 均需支持共享排序，请升级较旧的安装版本以使用该功能。

首次拖动会建立共享顺序。每台设备保留各自打开的标签页、分栏和焦点。共享标签页在每个分栏内保持相同的相对顺序；排序不会在另一台设备上打开或关闭标签页。文件和浏览器目标也参与同一套共享排序。daemon 会在设备离线期间保留每台设备已打开的目标清单，仅当最后一台持有该目标的设备将其释放后才从已保存顺序中移除。排序隶属于单个 daemon，因此来自不同主机的条目之间的相对位置仍保留在本地。

## 选择隔离方式 {#choose-the-isolation}

创建工作区时，**隔离** 选项决定它操作哪个目录：

- **项目目录**：使用项目自身的目录，例如你的主检出。当会话需要共享磁盘上已有的文件时选择此项。
- **新建 worktree**：创建专用的 Git worktree，拥有独立的目录和分支。当任务需要隔离的文件副本时选择此项。
- **已有 worktree**：打开磁盘上已有的 Git worktree，沿用其当前检出的分支。列表会显示该仓库的所有 Git worktree，包括在 Paseo 之外创建的 worktree。

多个工作区可以共享同一个 worktree。对于 Paseo 创建的 worktree，只有在最后一个引用它的工作区被归档后，Paseo 才会删除该 worktree。Paseo 不会删除不是由它创建的 worktree。

## 创建工作区 {#create-a-workspace}

在应用的 **新建工作区** 界面中创建工作区，或使用 [CLI 工作区命令](/docs/reference/cli#paseo-workspace)：

```bash
paseo workspace create --isolation local --path ~/dev/my-app --title main
paseo workspace create --isolation worktree --path ~/dev/my-app --base origin/main
```

你可以先创建工作区而不立即启动 Agent 会话。工作目录会立即就绪，你可以先打开终端、启动服务或浏览文件，稍后再添加 Agent 会话。

创建工作区和启动 Agent 会话是两个独立的操作。[CLI](/docs/cli#context-and-targets) 说明了 `paseo run` 如何根据参数和调用者上下文选择或创建工作区。

## 并行运行任务 {#run-parallel-tasks}

准备好[桌面应用](/docs/installation)、本地 Git 仓库以及至少一个已配置的 [Provider](/docs/providers) 后，你可以在同一个窗口中通过多个 worktree 并行运行独立任务。以下示例使用包含 `origin/main` 分支的仓库。

### 启动两个任务 {#start-two-tasks}

1. 打开 **新建工作区** 并选择你的项目。
2. 将 **隔离** 设为 **新建 worktree**，并选择 `origin/main` 作为起始引用。
3. 选择 Provider 和模型，然后发送第一条提示词，例如：“为项目列表添加筛选功能，并运行相关测试。”
4. 从 `origin/main` 再次使用 **新建 worktree** 创建第二个工作区，并发送另一条提示词：“为设置页面添加键盘导航，并运行相关测试。”

两个 Agent 会话会在不同分支上同时运行。在侧边栏中切换工作区即可查看进度或发送后续提示词。两个任务可以使用同一个 Provider，也可以分别指定不同的 Provider 和模型。

如果想比较同一问题的两种实现方案，可以给两个工作区发送相同的提示词，比较各自的 diff 后再决定保留哪一个分支。

### 审查 diff 并提出修改意见 {#review-diffs-and-comment}

选中某个工作区，从 Command Center 打开 **变更** 查看 diff，或打开 **文件** 直接浏览和编辑源码。使用分栏可以将代码放在 Agent 对话旁边查看。

直接向该工作区的 Agent 会话发送修改要求。如果想获得独立审查意见，可以在同一个工作区中使用 **新建智能体**，让第二个会话在不修改文件的前提下审查 diff。两个会话共享同一个工作目录。

### 使用终端和浏览器测试 {#test-with-terminals-and-browser}

在工作区中，从 Command Center 打开 **新建终端** 来安装依赖、运行测试或启动本地开发服务器。

由于不同 worktree 中的进程仍共享本机网络端口，请为每个运行中的服务器指定不同端口。要为每个 worktree 自动运行初始化命令并分配独立服务端口，请配置 [`paseo.json`](/docs/worktrees#paseojson)。

对于网页应用，在桌面应用中打开 **新建浏览器** 并访问该工作区的开发服务器 URL。验证完第一个实现后，切换到另一个工作区测试第二个实现。

你也可以让 Agent 在浏览器标签页中直接检查实时页面。启用[浏览器自动化](/docs/browser#enabling)后，向 Agent 提供 URL 和具体的检查步骤：

> 打开 http://localhost:3001，按名称筛选项目列表，并验证清除筛选后会恢复完整列表。报告任何失败，并截取结果的屏幕截图。

### 选择要合并的内容 {#choose-what-to-merge}

确认 diff 和测试通过后，在工作区终端中或通过 Agent 会话提交代码并创建 PR。

对于相互独立的任务，分别合并各自对应的分支。对于相互竞争的实现方案，保留需要的版本并[归档另一个工作区](/docs/worktrees#manage-the-workspace)；当不再有工作区引用 Paseo 管理的 worktree 时，Paseo 会运行清理脚本并删除该 worktree 目录。

如果想让 Agent 自动创建工作区、启动执行者并收集结果，请使用[编排](/docs/orchestration)。要按仓库自动配置 worktree 初始化钩子、脚本和服务，请配置 [Git worktree](/docs/worktrees)。
