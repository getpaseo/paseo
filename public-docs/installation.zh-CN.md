---
title: 安装
description: 在桌面端、移动端、无界面服务器或 Docker 上安装 Paseo，并管理稳定版与 Nightly 发布通道。
nav: 安装
---

# 安装 {#installation}

根据你运行开发环境的方式选择合适的安装方法。大多数用户从内置本地 daemon 的桌面应用开始；无界面服务器和容器则使用 CLI 或 Docker 镜像。

## 桌面应用 {#desktop-app}

从 [paseo.sh/download](https://paseo.sh/download) 或 [GitHub releases 页面](https://github.com/getpaseo/paseo/releases)下载适用于 macOS、Windows 或 Linux 的桌面应用。

桌面应用自带 Paseo daemon 并会自动启动，无需单独安装 daemon。首次启动时，应用会显示简短的启动画面以完成 daemon 初始化。

要将手机或其他设备连接到桌面端 daemon，请在桌面应用中打开 **设置 → 你的主机 → 配对设备**，或按[远程访问](/docs/server/remote-access)配置直接 TCP、SSH、Tailscale 或中继连接。

### 原生桌面端预览（GPUI） {#native-desktop-preview-gpui}

Paseo 还提供实验性的原生桌面应用，使用 GPUI 而不是 Electron 构建。可在 [paseo.sh/download#native](https://paseo.sh/download#native) 的 **原生桌面端（实验性）** 区域下载。

- **macOS**：Apple Silicon `.dmg`（需要 macOS 15 或更新版本）。
- **Linux**：x64 `.tar.gz`（需要 Vulkan）。

原生 GPUI 构建跟随 Nightly 发布周期，且需要手动更新。请保持现有 Paseo 桌面应用或 daemon 处于运行状态，因为原生 GPUI 应用会直接连接到它，本身不自带 daemon。

## 移动应用 {#mobile-app}

从 [paseo.sh/download](https://paseo.sh/download) 安装原生 iOS 或 Android 应用。稳定版通过 Apple App Store、Google Play、[F-Droid](https://f-droid.org/packages/sh.paseo/) 和 GitHub releases APK 分发。

由于 App Store、Google Play 和 F-Droid 版本需要经过商店审核或独立源码构建，移动端发布时间可能会晚于桌面端和 CLI。

F-Droid 会从源码构建 APK 并使用 F-Droid 自己的密钥签名。由于 Android 不支持跨不同签名密钥就地升级，从 Google Play 或 GitHub APK 切换到 F-Droid（或反向切换）前，请先卸载已安装的应用。卸载会清除本地保存的主机连接和已保存的登录状态，切换前请准备好配对链接或 daemon 凭据。

移动应用可以连接任何正在运行的 Paseo daemon，无论它位于笔记本电脑、开发机还是服务器上。通过 **设置 → 你的主机 → 配对设备** 完成配对，或通过 Tailscale 等私有网络手动输入 daemon 地址。

## 服务器与 CLI {#server-and-cli}

在无界面机器、远程开发机或任何无需桌面界面的环境中使用 npm 软件包：

```bash
npm install -g @getpaseo/cli
paseo
```

运行 `paseo` 会在本地启动 daemon，并询问是否启用端到端加密中继以及打印配对二维码。后台服务和生命周期命令请参考[运行 daemon](/docs/server/running-the-daemon)。你也可以通过[远程访问](/docs/server/remote-access)暴露 daemon，或直接由 daemon 提供[自托管 Web UI](/docs/server/web-ui)。

## Docker {#docker}

在服务器、开发机、NAS 设备或家庭实验室主机上运行官方容器镜像：

```bash
docker run -d --name paseo \
  -p 6767:6767 \
  -e PASEO_PASSWORD=change-me \
  -v "$PWD/paseo-home:/home/paseo" \
  -v "$PWD:/workspace" \
  ghcr.io/getpaseo/paseo:latest
```

在浏览器中打开 `http://localhost:6767`。

该镜像运行 daemon 并提供内置网页界面。由于不包含编程 Agent CLI，请参考 [Docker 指南](/docs/server/docker)中的 Compose、反向代理和 Agent 安装示例，按需扩展镜像。

## 前置条件 {#prerequisites}

Paseo 管理你自己安装的编程 Agent，本身并不附带 Agent。开始会话之前，请先在 daemon 主机上安装并认证至少一个 [Provider](/docs/providers) 中支持的 CLI。

如果需要使用感知 PR 的 worktree 或与 GitHub 相关的编排功能，请在 daemon 主机上安装并认证 [GitHub CLI](https://cli.github.com/)（`gh`）。

## 更新与发布通道 {#updates-and-release-channels}

Paseo 通过两个发布通道分发：**稳定版**（默认）和 **Nightly**。两者均遵循[语义化版本](https://semver.org)。稳定版版本号格式为 `v0.21.3`；Nightly 版本号采用下一个稳定版补丁号、UTC 构建日期和当天构建序号，例如 `0.21.4-nightly.20261214.1`。

桌面端稳定版会在 18 小时内分批推送，避免异常问题同时影响所有用户。更新完成后，桌面应用会等待 24 小时再接收下一个常规版本，以免频繁发版导致频繁重启。紧急修复不受此等待限制；在 **设置 → 关于** 中点击 **检查** 可跳过分批推送与等待并立即安装。

`main` 有更改的日子会发布新的 Nightly 构建。Nightly 跳过分批推送和 24 小时等待，且可能存在不稳定问题。如果你的日常工作依赖 Paseo，请选择稳定版。

| 平台    | 获取 Nightly 的方式                                                                                                                                                                                                                                                                    |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面端  | 打开 **设置 → 关于**，在 **发布通道** 下选择 **Nightly** 并确认。                                                                                                                                                                                                                      |
| CLI     | 运行 `npm install -g @getpaseo/cli@nightly`。直接运行 `npm install -g @getpaseo/cli` 会保持在稳定版。                                                                                                                                                                                  |
| Android | 从 [paseo.sh/download?channel=nightly](https://paseo.sh/download?channel=nightly) 下载 Nightly APK。它会作为 **Paseo Nightly**（`sh.paseo.nightly`）与稳定版 **Paseo**（`sh.paseo`）并行安装。                                                                                         |
| iOS     | 加入 [Paseo Beta TestFlight 群组](https://testflight.apple.com/join/Y5HpSQjJ)。TestFlight 构建会直接覆盖 App Store 版 Paseo，并以 `0.999.0` 版本号加每日构建号（例如 `2026121501`）显示。可在 **设置 → 关于** 或 TestFlight 的 **测试内容**（What to Test）中查看确切的 Nightly 版本。 |

App Store、Google Play 和 F-Droid 仅提供稳定版构建。TestFlight 群组会同时接收 Nightly 构建和稳定版。

你的 **自动更新** 设置在两个通道上均生效：

| 设置   | 新版本发布时的行为                           |
| ------ | -------------------------------------------- |
| 自动   | 桌面应用在后台下载更新，并在你重启时安装。   |
| 仅通知 | 桌面应用提示有可用更新，仅在你选择后才下载。 |
| 关闭   | 在你点击 **检查** 之前不会执行任何操作。     |

在应用中更新远程 daemon 时，Nightly CLI 会继续跟踪 `nightly` 标签，稳定版 CLI 会继续跟踪 `latest` 标签。

如果某个构建出现故障，请通过 **设置 → 关于 → 报告问题** 或侧边栏的 **帮助 → 创建 GitHub Issue** 反馈。Paseo 会自动填入当前运行的版本，包括 Nightly 构建标识。

### 切换回稳定版 {#going-back-to-stable}

- **桌面端**：在 **设置 → 关于** 的 **发布通道** 下选择 **稳定版**。此后不再接收 Nightly 构建。自动更新不会降级，因此当前 Nightly 会保留到有更新的稳定版发布为止。如需立即切换，请从 [paseo.sh/download](https://paseo.sh/download) 安装稳定版。
- **CLI**：运行 `npm install -g @getpaseo/cli@latest`。即使稳定版版本号低于当前 Nightly，npm 也会安装稳定版。
- **Android**：由于两个应用分开安装，你可以随时继续使用稳定版 **Paseo** 或卸载 **Paseo Nightly**。
- **iOS**：从 App Store 重新安装 **Paseo**，即可立即将 TestFlight 构建替换为稳定版。
