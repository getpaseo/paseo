---
title: Troubleshooting
description: Fix Linux AppImage launch errors, missing providers, environment mismatches, and configuration reload issues.
nav: Troubleshooting
order: 90
category: Community
---

# Troubleshooting

## AppImage does not open on Linux

Make the downloaded AppImage executable and launch it from a terminal so you can read any error output:

```bash
chmod +x Paseo-x86_64.AppImage
./Paseo-x86_64.AppImage
```

If it prints `error loading libfuse.so.2`, run it without FUSE:

```bash
./Paseo-x86_64.AppImage --appimage-extract-and-run
```

You can also install the `.deb` package on Debian or Ubuntu, or the `.rpm` package on Fedora, from the [download page](https://paseo.sh/download).

## Paseo cannot find a provider

A provider you already installed shows as **Not installed**.

Paseo launches the agent CLIs installed on your machine rather than bundling them (see [Providers](/docs/providers)). If your shell only adds a binary's directory to `PATH` under specific conditions, the daemon may not find the command.

### Inspect what Paseo sees

Open **Settings → your host → Providers**, select the provider, and choose **Diagnostic report** from its ⋮ menu. Check these rows:

- **Resolved path**: where Paseo found the binary, or `not found`.
- **Daemon PATH**: the `PATH` the daemon searches. Compare it with `echo $PATH` in a fresh terminal.
- **Version**: whether the binary executes cleanly.

You can request the same report from a terminal or agent:

```bash
paseo provider diagnostic <provider>
paseo --host <host:port> provider diagnostic <provider> --json
```

Pass `--host` when the affected daemon is not the CLI's default local daemon.

A `not found` result combined with a **Daemon PATH** missing the binary's directory means your terminal sees that directory but the daemon does not.

### Check sign-in separately

A provider can show as **Ready** (**available** in `paseo provider ls`) and still fail to authenticate when you send a prompt. Claude Code and Codex check whether Paseo can find their executable. Antigravity also checks the reported `agy` version. The diagnostic report can include extra clues. Claude Code's **Auth** row shows the output of its auth status command, and Antigravity's **SSH session** row tells you which sign-in environment it uses.

If a prompt fails with a sign-in error, check the provider CLI on the daemon host with the same user and provider environment. For Claude Code, run `claude auth status`.

### Fix the path

For a durable fix, add the binary's directory to `PATH` in your login shell configuration and restart Paseo. See [Why the Paseo environment can differ from your terminal](#why-the-paseo-environment-can-differ-from-your-terminal).

To pin a binary path directly instead, set `command` in `~/.paseo/config.json`:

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

`command` takes `[binary, ...args]` and replaces the default launch command for that provider (see [Custom binary](/docs/providers/custom#custom-binary)). Run `which -a claude` to find the binary path. Run `type -a claude` to check whether `claude` is a shell alias or function. Aliases and functions do not work because Paseo runs the binary directly, so point `command` at the underlying executable. After editing `config.json`, reload the configuration (see [Changes to config.json do not take effect](#changes-to-configjson-do-not-take-effect)).

See [Custom providers](/docs/providers/custom) for alternative endpoints, profiles, custom binaries, and ACP agents, and [Providers](/docs/providers) for per-agent install steps.

## Why the Paseo environment can differ from your terminal

When an agent, terminal, or workspace script reports `command not found` for a tool that works in your terminal, the cause is usually a `PATH` mismatch.

On macOS and Linux, launching the **desktop app** from the Dock or an application launcher gives it a minimal OS environment without your terminal's `PATH`. At startup, Paseo runs your login shell once (`$SHELL -i -l -c`), captures its environment, and passes it to the daemon and every process the daemon spawns. If a brand-new terminal can run the command, Paseo should find it too. Open a fresh terminal to test.

When you start the daemon manually from a terminal with `paseo`, there is no login-shell capture step. The daemon inherits that terminal's environment directly.

Fix missing tools in your shell initialization files (`.zshrc`, `.zprofile`, `.bash_profile`, or equivalent), not inside Paseo. Version managers such as `asdf`, `mise`, and `nvm` are the most common source of mismatches, so make sure they initialize in a fresh login shell.

On Windows, Paseo uses the environment it was launched with and does not run a login-shell capture step.

## Reading the logs

Check two log files when diagnosing startup, provider, or environment problems:

- **Desktop app**: records login-shell resolution. Search for `[login-shell-env]`. An `applied` entry logs the `PATH` before and after loading your shell. A `failed; keeping inherited env` entry means Paseo fell back to the minimal environment and includes a `reason` (such as a timeout, a non-zero exit from your shell startup script, or empty output). A slow or failing `.zshrc` or `.zprofile` is the most common cause.
- **Daemon**: `~/.paseo/daemon.log`, or `$PASEO_HOME/daemon.log` when you set a custom `PASEO_HOME`.

Desktop app log locations:

| Platform | Path                            |
| -------- | ------------------------------- |
| macOS    | `~/Library/Logs/Paseo/main.log` |
| Linux    | `~/.config/Paseo/logs/main.log` |
| Windows  | `%APPDATA%\Paseo\logs\main.log` |

## Changes to config.json do not take effect

Reload the configuration after editing `~/.paseo/config.json`:

```bash
paseo reload
```

`paseo reload` applies runtime-safe settings immediately and lists any changed keys that require a daemon restart (see [Apply configuration changes](/docs/configuration#apply-changes)). If the file contains invalid JSON or fails schema validation, Paseo applies nothing and prints the error so you can fix it and run `paseo reload` again. If a launch environment variable or CLI flag overrides a setting, reload reports that separately.

Restart the daemon only when `paseo reload` asks for it. Run `paseo daemon restart`, or open **Settings → Host → Daemon** in the app and select **Restart daemon**. Running agent sessions keep running and clients reconnect automatically.

## Further help

- [Configuration](/docs/configuration): `config.json`, environment variables, and reload behavior.
- [Custom providers](/docs/providers/custom): endpoints, aliases, custom binaries, and ACP agents.
- [Remote access](/docs/server/remote-access): connecting devices directly or through the relay.
- [How Paseo resolves your login shell](https://github.com/getpaseo/paseo/blob/main/packages/desktop/src/login-shell-env.ts): source code for the desktop startup environment loader.
- [Report an issue](https://github.com/getpaseo/paseo/issues) on GitHub.
