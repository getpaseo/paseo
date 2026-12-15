---
title: 更新
description: Paseo 如何发布版本、稳定版与 Nightly 的区别，以及如何在两者之间切换。
nav: 更新
---

# 更新 {#updates}

Paseo 通过两个通道发布：**Stable**（稳定版）和 **Nightly**。

稳定版是默认选项。`main` 有更改的日子会构建新的 Nightly，让你在这些更改进入稳定版之前先行试用。

## 版本号 {#version-numbers}

Paseo 遵循[语义化版本](https://semver.org)。

稳定版看起来是这样：

```
v0.21.3
```

Nightly 使用下一个稳定版补丁号，加上 UTC 构建日期和当天的构建序号：

```
0.21.4-nightly.20261214.1
```

Nightly 排在它所跟随的稳定版（`0.21.3`）之后、下一个稳定版（`0.21.4`）之前。

## 稳定版 {#stable}

稳定版是默认选项。桌面端稳定版会在 **18 小时**内逐步推送：先推送给一小部分用户，再在随后的几小时内推送给所有人。这样即使有意外问题漏网，也不会同时影响所有人。

桌面应用更新后，会等待 **24 小时**再接收下一个常规版本，因此频繁发版不会带来频繁重启。紧急修复不受这段等待限制。在应用中点击 **检查** 会跳过分批推送和等待，立即安装。

大多数用户应该使用稳定版。

## Nightly {#nightly}

当 `main` 有新更改时，每晚发布一个新的 Nightly。它可能会出问题。如果你日常工作依赖 Paseo，请选择稳定版。

| 平台    | 获取 Nightly 的方式                                                                                                                                                 |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面端  | 打开 **设置 → 关于**，在 **发布通道** 下选择 **Nightly** 并确认。                                                                                                   |
| CLI     | 运行 `npm install -g @getpaseo/cli@nightly`。直接运行 `npm install -g @getpaseo/cli` 仍使用稳定版。                                                                 |
| Android | 从[下载页面](https://paseo.sh/download?channel=nightly)下载 Nightly APK。它会作为 **Paseo Nightly**（`sh.paseo.nightly`）与稳定版 **Paseo**（`sh.paseo`）并行安装。 |
| iOS     | 加入 [Paseo Beta TestFlight 群组](https://testflight.apple.com/join/Y5HpSQjJ)。TestFlight 构建会直接覆盖 App Store 版 Paseo。                                       |

你也可以在[下载页面](https://paseo.sh/download?channel=nightly)下载各平台最新的 Nightly。

在 TestFlight 中，iOS Nightly 的版本号显示为 `0.999.0`，并带有每日构建号（例如 `2026121501`）。你可以在应用的 **设置 → 关于** 或 TestFlight 的 **测试内容**（What to Test）中查看确切的 Nightly 版本号。

选择 Nightly 只改变更新的来源，不改变安装方式。你的 **自动更新** 设置仍然生效：

| 设置   | 发布新的 Nightly 时                    |
| ------ | -------------------------------------- |
| 自动   | 应用在后台下载，并在你重启时安装。     |
| 仅通知 | 应用提示有可用更新，只在你选择时下载。 |
| 关闭   | 在你点击 **检查** 之前不会有任何操作。 |

Nightly 不经过稳定版的分批推送和 24 小时等待。选择 **自动** 时，`main` 有更改的任何一天你都可能收到新构建。

在应用中更新守护进程时，Nightly CLI 会继续使用 `nightly`，稳定版 CLI 会继续使用 `latest`。

### 切换回稳定版 {#going-back-to-stable}

在桌面端，在 **发布通道** 下选择 **Stable**。之后不会再收到 Nightly。更新从不安装更旧的版本，所以当前的 Nightly 会保留，直到更新的稳定版发布。如果想立即使用稳定版，请从[下载页面](https://paseo.sh/download)安装。

对于 CLI，运行 `npm install -g @getpaseo/cli@latest`。即使稳定版比你的 Nightly 旧，npm 也会安装稳定版。

在 Android 上，**Paseo Nightly** 与稳定版 **Paseo** 分开安装，你可以随时继续使用稳定版或卸载 Paseo Nightly。

在 iOS 上，从 App Store 重新安装 **Paseo** 即可立即替换 TestFlight 构建并切回稳定版。

### 从测试版迁移 {#coming-from-beta}

在桌面端、CLI 和 iOS 上，Nightly 取代了 Beta 通道。

- **桌面端**：原来的 Beta 设置现在按稳定版处理。选择 **Nightly** 可以继续提前获取构建。
- **CLI**：npm 上的 `beta` 标签不再更新。请用 `@latest` 或 `@nightly` 重新安装。
- **iOS**：现有的 **Paseo Beta** TestFlight 群组现在会自动接收 Nightly 构建和稳定版，无需新的邀请链接。

## 应用商店 {#app-stores}

桌面端版本和 CLI 通常最先提供。App Store 和 Play Store 的版本需要经过审核，可能会滞后。

App Store 和 Play Store 的商店页面只提供稳定版构建。[Paseo Beta TestFlight 群组](https://testflight.apple.com/join/Y5HpSQjJ)会同时接收 Nightly 构建和稳定版。

## 出现问题怎么办 {#what-to-do-if-something-breaks}

通过 **设置 → 关于 → 报告问题**，或侧边栏中的 **帮助 → 创建 GitHub Issue** 报告问题。报告会自动填入你正在使用的版本，包括 Nightly 构建号。

要停止接收 Nightly，请[切换回稳定版](#going-back-to-stable)。
