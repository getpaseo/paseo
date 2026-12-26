---
title: 故障排查
description: 修复 Linux AppImage 启动错误、找不到 Provider、环境不一致以及配置重载问题。
nav: 故障排查
---

# 故障排查 {#troubleshooting}

## Linux 上 AppImage 无法打开 {#appimage-does-not-open-on-linux}

先为下载的 AppImage 添加可执行权限，然后在终端中启动以查看错误输出：

```bash
chmod +x Paseo-x86_64.AppImage
./Paseo-x86_64.AppImage
```

如果输出 `error loading libfuse.so.2`，请不使用 FUSE 运行：

```bash
./Paseo-x86_64.AppImage --appimage-extract-and-run
```

你也可以从[下载页面](https://paseo.sh/download)安装适用于 Debian 或 Ubuntu 的 `.deb` 软件包，或适用于 Fedora 的 `.rpm` 软件包。

## Paseo 找不到 Provider {#paseo-cannot-find-a-provider}

你已经安装的 Provider 显示为 **未安装**。

Paseo 启动的是你机器上已安装的 Agent CLI，本身不附带这些 CLI（参见 [Provider](/docs/providers)）。如果你的 shell 只在特定条件下才把某个二进制文件的目录加入 `PATH`，daemon 就可能找不到该命令。

### 查看 Paseo 看到的内容 {#inspect-what-paseo-sees}

打开 **设置 → 你的主机 → Providers**，选择该 Provider，然后在它的 ⋮ 菜单中选择 **诊断报告**。重点检查以下几项：

- **Resolved path**：Paseo 找到二进制文件的位置，或 `not found`。
- **Daemon PATH**：daemon 搜索的 `PATH`。将它与全新终端中 `echo $PATH` 的输出进行对比。
- **Version**：该二进制文件能否正常执行。

你也可以在终端或 Agent 中请求同一份诊断报告：

```bash
paseo provider diagnostic <provider>
paseo --host <host:port> provider diagnostic <provider> --json
```

当受影响的 daemon 不是 CLI 默认的本地 daemon 时，传入 `--host`。

如果结果显示 `not found` 且 **Daemon PATH** 缺少二进制文件所在目录，说明你的终端能看到该目录，但 daemon 看不到。

### 单独检查登录状态 {#check-sign-in-separately}

Provider 即使显示为 **Ready**（`paseo provider ls` 中显示为 **available**），也可能在发送提示词时认证失败。Claude Code 和 Codex 会检查 Paseo 能否找到各自的可执行文件。Antigravity 还会检查 `agy` 报告的版本。诊断报告可以提供更多线索。Claude Code 的 **Auth** 行显示其认证状态命令的输出，Antigravity 的 **SSH session** 行则显示它使用的登录环境。

如果发送提示词时遇到登录错误，请在 daemon 主机上以相同的用户和 Provider 环境检查对应的 CLI。对于 Claude Code，运行 `claude auth status`。

### 修复路径 {#fix-the-path}

持久的修复方式是在登录 shell 的配置文件中将该二进制目录加入 `PATH`，然后重启 Paseo。参见 [Paseo 的环境为何可能与终端不同](#why-the-paseo-environment-can-differ-from-your-terminal)。

如果想直接固定二进制路径，可以在 `~/.paseo/config.json` 中设置 `command`：

```json
{
  "agents": {
    "providers": {
      "claude": {
        "command": ["/absolute/path/to/claude"]
      }
    }
  }
}
```

`command` 接受 `[binary, ...args]`，并替换该 Provider 的默认启动命令（参见[自定义二进制文件](/docs/providers/custom#custom-binary)）。运行 `which -a claude` 查找二进制路径；运行 `type -a claude` 检查 `claude` 是否只是 shell 别名或函数。别名和函数无法生效，因为 Paseo 直接运行二进制文件，所以需要将 `command` 指向实际的可执行文件。修改 `config.json` 后，请重新加载配置（参见[修改 config.json 后未生效](#changes-to-configjson-do-not-take-effect)）。

更多关于自定义端点、别名、自定义二进制文件和 ACP Agent 的说明见[自定义 Provider](/docs/providers/custom)，各 Agent 的安装步骤见 [Provider](/docs/providers)。

## Paseo 的环境为何可能与终端不同 {#why-the-paseo-environment-can-differ-from-your-terminal}

当 Agent、终端或工作区脚本对你日常可用的命令报 `command not found` 时，通常是因为 `PATH` 不一致。

在 macOS 和 Linux 上，从 Dock 或应用启动器打开**桌面应用**时，操作系统提供的是精简环境，不包含你终端中的 `PATH`。为了弥补这一点，Paseo 会在启动时运行一次登录 shell（`$SHELL -i -l -c`），捕获其环境并传给 daemon 及其启动的所有进程。只要全新打开的终端能运行该命令，Paseo 也应该能找到它。你可以新开一个终端来验证。

当你自己在终端中运行 `paseo` 启动 daemon 时，不会执行登录 shell 捕获步骤，daemon 会直接继承该终端的环境。

缺少工具的问题应在 shell 初始化文件（如 `.zshrc`、`.zprofile`、`.bash_profile` 等）中修复，而不是在 Paseo 中修复。`asdf`、`mise` 和 `nvm` 等版本管理器是最常见的诱因，请确保它们在干净的登录 shell 中也会完成初始化。

在 Windows 上，Paseo 直接使用启动时的环境，不执行登录 shell 捕获步骤。

## 查看日志 {#reading-the-logs}

排查启动、Provider 或环境问题时，可检查以下两份日志：

- **桌面应用**：记录登录 shell 的解析过程。搜索 `[login-shell-env]`：`applied` 表示加载成功，并会记录加载前后的 `PATH`；`failed; keeping inherited env` 表示退回到了精简环境，并附带 `reason`（例如超时、shell 启动脚本返回非零状态或无输出）。最常见的原因是 `.zshrc` 或 `.zprofile` 执行过慢或出错。
- **daemon**：`~/.paseo/daemon.log`；若设置了自定义 `PASEO_HOME`，则为 `$PASEO_HOME/daemon.log`。

桌面应用日志位置：

| 平台    | 路径                            |
| ------- | ------------------------------- |
| macOS   | `~/Library/Logs/Paseo/main.log` |
| Linux   | `~/.config/Paseo/logs/main.log` |
| Windows | `%APPDATA%\Paseo\logs\main.log` |

## 修改 config.json 后未生效 {#changes-to-configjson-do-not-take-effect}

编辑 `~/.paseo/config.json` 后，请重新加载配置：

```bash
paseo reload
```

`paseo reload` 会立即应用运行时安全的设置，并列出需要重启 daemon 的更改项（参见[应用配置更改](/docs/configuration#apply-changes)）。如果文件包含无效 JSON 或未通过 schema 校验，Paseo 不会应用任何更改并会输出错误信息，修复后再次运行 `paseo reload` 即可。如果某个设置被启动环境变量或 CLI 参数覆盖，重载输出也会单独说明。

仅在 `paseo reload` 提示需要重启时才重启 daemon。运行 `paseo daemon restart`，或在应用中打开 **设置 → 主机 → 守护进程** 并选择 **重启守护进程**。正在运行的 Agent 会话会继续运行，客户端会自动重新连接。

## 更多帮助 {#further-help}

- [配置](/docs/configuration)：`config.json`、环境变量和重载行为。
- [自定义 Provider](/docs/providers/custom)：端点、别名、自定义二进制文件和 ACP Agent。
- [远程访问](/docs/server/remote-access)：直接连接设备或通过中继连接。
- [Paseo 如何解析登录 shell](https://github.com/getpaseo/paseo/blob/main/packages/desktop/src/login-shell-env.ts)：桌面应用启动环境加载器的源代码。
- 在 GitHub 上[报告问题](https://github.com/getpaseo/paseo/issues)。
