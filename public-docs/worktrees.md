---
title: Git worktrees
description: Run agents in isolated git worktrees with .worktreeinclude, setup and teardown hooks, scripts, long-running services, and terminals.
nav: Git worktrees
order: 11
category: Features
---

# Git worktrees

A git worktree backs a [workspace](/docs/workspaces) with its own working directory and branch, so parallel agent sessions edit code without interfering with each other.

This page covers where worktrees live, how branches and pull requests are checked out, how `.worktreeinclude` copies gitignored files, and how `paseo.json` configures setup hooks, scripts, services, and terminals.

## Layout and workflow

By default, Paseo creates worktrees under `$PASEO_HOME/worktrees/`, grouped by a hash of the source checkout path. You can override the base directory with `worktrees.root` in `config.json`. Each worktree receives a slug and a branch when its workspace is created.

```text
~/.paseo/worktrees/
└── 1vnnm9k3/               # hash of source checkout path
    ├── tidy-fox/           # worktree slug
    └── bold-owl/
```

With a custom root, Paseo keeps the same hashed directory layout underneath it:

```json
{
  "worktrees": {
    "root": "/mnt/fast/paseo-worktrees"
  }
}
```

Plugins can place worktrees anywhere on disk with [`worktree.create.before`](/docs/reference/plugins#worktreecreatebefore). The [worktree-placement example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/worktree-placement) places worktrees beside the source checkout. Paseo validates the path, refuses an existing destination, and manages listing, archiving, and removal at that path. Recovery uses the recorded path without running creation hooks.

Typical worktree lifecycle:

1. Create a workspace with **New worktree** isolation. Paseo creates the worktree, copies files matched by `.worktreeinclude`, and runs your setup hook.
2. Launch one or more agent sessions, terminals, or services in that workspace.
3. Review the diff against the base branch and merge or open a pull request.
4. Archive the workspace. See [what archiving removes](#what-archiving-removes).

Scheduled runs archive their workspaces when they finish by default. Turn off **Archive on finish** to [keep run workspaces](/docs/schedules#keep-run-workspaces) and their worktrees until you archive them manually.

## Create a worktree-backed workspace

In the app, set **Isolation** to **New worktree**, then pick a branch or pull request. Beside the list, choose what the new worktree does with your selection:

- **Branch off** starts a new branch from it. Branches use this by default.
- **Check out** works directly on the selected branch. Pull requests use this by default.

When you branch off a pull request, the new branch starts at the pull request's latest commit with no upstream, so pushing does not overwrite the pull request branch. The workspace's base branch is the pull request branch (or the target branch for a pull request from a fork).

Git allows a branch to be checked out in only one worktree at a time. If you select **Check out** for a branch that another worktree already holds, Paseo selects that worktree under **Existing worktree** instead of creating a duplicate.

The CLI examples below use the current directory as the source checkout. Pass `--path ~/dev/my-app` to target another checkout (see [CLI workspace commands](/docs/reference/cli#paseo-workspace)).

Branch off from a base branch:

```bash
paseo workspace create \
  --isolation worktree \
  --mode branch-off \
  --new-branch feature/auth \
  --worktree-slug feature-auth \
  --base origin/main
```

Use `origin/main` to start from the remote tracking branch explicitly. Paseo resolves unqualified branch names such as `main` against remote tracking refs before `refs/heads/main`, so `--base main` can omit unpushed local commits when your local branch is ahead. Pass `refs/heads/main` when you want to branch from your local commits.

Check out an existing branch:

```bash
paseo workspace create \
  --isolation worktree \
  --mode checkout-branch \
  --branch feature/existing \
  --worktree-slug existing-copy
```

Open a pull request in its own workspace:

```bash
paseo workspace create \
  --isolation worktree \
  --mode checkout-pr \
  --pr-number 2186
```

Add `--forge <name>` when Paseo cannot infer the git forge from the source checkout.

## Work in an existing worktree

To work in a git worktree that already exists on disk, set **Isolation** to **Existing worktree** and pick it. The list includes every git worktree of the repository, including worktrees created with `git worktree add`. The workspace uses the branch already checked out in that worktree, and Paseo does not create a branch or run setup.

From the CLI, create a local workspace pointing at the worktree directory:

```bash
paseo workspace create --isolation local --path ~/dev/my-app-feature
```

## Copy local files with .worktreeinclude

Add a `.worktreeinclude` file at the root of your source checkout to copy selected gitignored files, such as `.env` or local configuration files, into new worktrees. Paseo copies matching files before setup hooks, terminals, and the first agent session start.

For a project whose `.gitignore` ignores `.env` and `config/*.local.json`, create `.worktreeinclude`:

```gitignore
.env
config/*.local.json
```

When Paseo creates a worktree, an existing `.env` and matching files such as `config/dev.local.json` are copied to the same relative paths in the new worktree while remaining untracked by Git. Commit `.worktreeinclude` to share patterns with your team. Each teammate supplies their own ignored files locally.

### Pattern syntax

`.worktreeinclude` uses gitignore syntax with one pattern per line. Comments start with `#`, and `!` excludes a previous match:

```gitignore
# Local environment and configuration
.env
config/*.local.json
!config/production.local.json
```

A pattern selects only files that Git already ignores. Listing a path in `.worktreeinclude` does not ignore it, so keep `.gitignore` configured as usual. Tracked files and untracked files that Git does not ignore are never copied.

Paseo does not descend into directories that Git ignores as a whole, such as `node_modules/`, unless a pattern explicitly names that directory or a path inside it. A bare name like `.env` matches `.env` and `apps/web/.env`, but not `node_modules/pkg/.env`. To copy from inside an ignored directory, name the directory directly, such as `node_modules/pkg/.env` or `.secrets/`. Patterns with a wildcard in the first path segment, such as `**/.env` or `*/.env`, scan every ignored directory including `node_modules/`, so name specific directories instead in large repositories.

### When files are copied

The built-in `worktree-include` plugin reads `.worktreeinclude` from the source checkout (which can itself be another worktree). Keep the plugin enabled for copying to run.

- If `.worktreeinclude` is absent, nothing is copied.
- Matching files must exist in the source checkout and remain gitignored and untracked in the new worktree.
- Untrusted cross-repository checkouts, such as fork pull requests, skip copying.
- Existing destination files are skipped so their contents are preserved.
- Files are copied once during worktree creation, with no ongoing synchronization afterward.
- A copy error or a symlink in a destination path aborts creation and removes the new worktree. Avoid including symlinked directories or nested repositories, which cannot be copied as files.

Use `.worktreeinclude` for files that already exist locally. Use a [setup hook](#setup-and-teardown) to install dependencies, generate files, or fetch secrets. Copied files are already on disk when setup runs.

## paseo.json

Place a `paseo.json` file in your repository root to configure worktree hooks, scripts, services, and automatic terminals. When a new worktree checkout already contains a committed `paseo.json`, Paseo keeps and reads that file; if the checkout does not have one, Paseo copies `paseo.json` from the source working directory (including uncommitted changes). See the full schema in [Configuration reference](/docs/reference/configuration#paseojson).

Paseo reads launches from the source checkout, so each workspace uses the launch definitions you edit in Project Settings.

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

## Setup and teardown

Plugins can use [`worktree.create.after`](/docs/reference/plugins#worktreecreateafter) to write files before setup, terminals, and the first agent session start.

`setup` runs once after the worktree is created and `.worktreeinclude` files are copied. Use it to install dependencies or initialize the project. `teardown` runs during workspace archive, before the worktree directory is removed.

```json
{
  "worktree": {
    "setup": "npm ci\nnpm run db:migrate",
    "teardown": "npm run db:drop || true"
  }
}
```

Both fields accept either a multiline shell script or an array of commands. Commands run sequentially either way.

Commands run with the worktree directory as `cwd`. Use `$PASEO_SOURCE_CHECKOUT_PATH` to reach files in the original checkout, such as untracked configuration or local caches.

Teardown commands share a one-minute timeout by default. Set `teardownTimeoutMs` to override it in milliseconds:

```json
{
  "worktree": {
    "teardown": "docker compose down",
    "teardownTimeoutMs": 300000
  }
}
```

When the timeout expires, Paseo stops the command and its child processes and stops waiting for output. If teardown fails or times out, the workspace still archives and the worktree stays on disk. `teardownTimeoutMs` accepts whole numbers from `1` to `2147483647`. Other values fall back to the default.

## Scripts and services

`scripts` defines named commands that you can run inside a worktree on demand. Mark a script with `"type": "service"` and Paseo supervises it as a long-running process, assigns it a local port (`http://localhost:<port>`), and monitors its health. Because the daemon does not proxy workspace services, open a [public tunnel](#public-tunnels) when you need to reach a service from another device.

Run scripts from the **Scripts** menu in the app, or manage them from automation with [`paseo script`](/docs/reference/cli#paseo-script) and the [MCP workspace-script tools](/docs/reference/mcp).

### Plain scripts

```json
{
  "scripts": {
    "test": { "command": "npm test" },
    "lint": { "command": "npm run lint" },
    "generate": { "command": "npm run codegen" }
  }
}
```

### Services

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

Omit `port` to let Paseo allocate one automatically. Bind your server to `$PASEO_PORT` instead of hard-coding a port so each worktree runs its own copy without port collisions.

`paseo.json` has no `healthcheck` field. Paseo automatically monitors every running `service` script by TCP-probing its allocated port every 3 seconds and reports whether the service is healthy or unhealthy in the workspace row and **Scripts** menu.

### Dynamic port allocation

By default, Paseo requests an available ephemeral port from the operating system. You can configure an inclusive port range globally in `~/.paseo/config.json` or per project in `paseo.json`:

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

A project `servicePorts` block replaces the global block. An explicit `port` on a service overrides either setting.

Set `blockSize` to opt configured scripts and services into a contiguous workspace-wide port
block. Launches also receive a block; when no size is configured, they use `100` ports. This lets
an existing Compose wrapper or host dev script choose its own ports without defining every process
as a Paseo service.

```json
{
  "worktree": {
    "servicePorts": { "range": "20000-50000", "blockSize": 100 }
  }
}
```

Without `blockSize`, scripts and services keep their legacy per-service allocation, and Paseo does
not invoke `portScript` with `@workspace`. When a block is configured, its lease lasts for the
daemon lifetime and is reused by every opted-in command in the same workspace. Paseo keeps existing
`$PASEO_PORT` allocation for individually declared services. Declared explicit service ports stay
outside the workspace block.

For an external allocator, configure `portScript` instead:

```json
{
  "worktree": {
    "servicePorts": { "portScript": "/usr/bin/portmake" }
  }
}
```

Paseo executes `portScript` directly without a shell in the workspace directory, passing four positional arguments: service name, workspace ID, branch name (empty string if detached), and worktree path. The same values are set in `PASEO_SCRIPTNAME`, `PASEO_WORKSPACE_ID`, `PASEO_BRANCH_NAME`, and `PASEO_WORKTREE_PATH`. Because no shell is invoked, `portScript` must point to a real executable (a compiled binary or a script with a shebang such as `#!/bin/bash`), not an inline shell command or pipeline.

The executable must print one valid TCP port to stdout. Within the same block, `portScript` takes precedence over `range`. Paseo trusts the returned port even if it is already in use, such as by an existing service you want to attach to.

For a workspace block, Paseo invokes the same allocator once with the service name `@workspace`
and sets `PASEO_PORT_COUNT` to the requested block size. Print the block's first port. This happens
when `blockSize` is set for scripts and services, or when a launch starts.

### Workspace launches

Use `launches` for an existing command that starts a whole development configuration, such as a
Docker Compose wrapper plus host processes. Scripts, services, and launches are named commands
in the same **Run** menu. Choose the behavior that matches the command:

| Kind    | Use it for                                                                        |
| ------- | --------------------------------------------------------------------------------- |
| Script  | An on-demand command, such as tests or migrations.                                |
| Service | One long-running service with one assigned HTTP port.                             |
| Launch  | Your existing dev entrypoint, with terminal output and multiple discovered ports. |

A launch reuses your project’s orchestration:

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

The command runs with the selected workspace as its working directory. Do not model this command
as a `scripts` service: services receive one `$PASEO_PORT`, while launches receive the shared
`$PASEO_PORT_BASE` through `$PASEO_PORT_END` block. A project launch takes precedence over a
same-named worktree script; Paseo hides the legacy script and stops it before starting the launch.

Only one launch runs per workspace. **Switch** stops the current launch and starts the selected
one. **Output** opens its terminal tab, including stdout and stderr. The row shows running,
stopped, or the last exit code; running does not imply every child service is ready.

Paseo probes the leased block for live TCP listeners. Discovery shows HTTP and raw TCP listeners without publishing either one. This works for
host listeners and Docker-published ports.

Your command owns Docker, dependencies, and restart policy. Launch commands use Bash on Unix
and PowerShell on Windows, independent of your interactive shell. The launch stops when that
command exits. Keep it in the foreground so Paseo can stop it; a bare `docker compose up -d` exits
immediately and is not a useful launch command.

```bash
paseo launch ls
paseo launch start dev
paseo launch stop dev
```

To try switching in a scratch project with Node.js, set `launches` in `paseo.json` to:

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

Start `dev` from **Run** and open its discovered HTTP link. Switch to `full` and open its link.
The response changes from `dev` to `full` while the port block stays the same.
On desktop, opening an HTTP endpoint on a supported remote host previews it in the workspace's
Paseo browser tab through that host's network.

### Public tunnels

Every running service listens on its assigned `http://localhost:<port>`. To expose a running service over HTTPS, open the workspace **Scripts** menu, select **Tunnel**, and pick a registered tunnel provider such as Cloudflare Tunnel or Tailscale Funnel. Paseo tears down the tunnel when you stop or restart the service, when the process exits, or when you archive the workspace.

### Service-to-service

Services started in the same workspace receive each other's local ports and URLs in environment variables. With the `web` and `api` services above, each process receives:

```text
PASEO_PORT=3000                         # this service's port
PASEO_URL=http://localhost:3000         # this service's local URL
PASEO_SERVICE_API_PORT=51732
PASEO_SERVICE_API_URL=http://localhost:51732
PASEO_SERVICE_WEB_PORT=3000
PASEO_SERVICE_WEB_URL=http://localhost:3000
```

Script names are upper-cased and non-alphanumeric characters become `_`. Point your frontend at `$PASEO_SERVICE_API_URL` instead of hard-coding a port.

## Terminals

Configure `worktree.terminals` to open terminals automatically when a worktree is created, such as for tailing logs or keeping a shell ready:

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

## Environment variables

Setup hooks, teardown hooks, plain scripts, and services all receive:

- `$PASEO_SOURCE_CHECKOUT_PATH`: the original repository root.
- `$PASEO_WORKTREE_PATH`: the worktree directory.
- `$PASEO_BRANCH_NAME`: the worktree's branch.
- `$PASEO_WORKTREE_PORT`: legacy per-worktree port (prefer `$PASEO_PORT` inside services).

Launches, and scripts or services with `servicePorts.blockSize`, additionally see one shared
workspace runtime environment:

- `$PASEO_WORKSPACE_ID`
- `$PASEO_PORT_BASE`, `$PASEO_PORT_END` (inclusive), and `$PASEO_PORT_COUNT`
- `$PASEO_COMPOSE_PROJECT_NAME` and `$COMPOSE_PROJECT_NAME`, a stable name derived from the
  workspace ID

Launches also receive `$PASEO_LAUNCH_NAME`.

Services additionally get:

- `$PASEO_PORT`: this service's assigned port.
- `$PASEO_URL`: this service's local URL (`http://localhost:<port>`). Use a [public tunnel](#public-tunnels) to reach the service from another machine.
- `$PASEO_SERVICE_<NAME>_PORT` and `$PASEO_SERVICE_<NAME>_URL`: peer service ports and URLs.
- `$HOST`: `127.0.0.1` for local-only daemons, or `0.0.0.0` when the daemon binds all interfaces.

## Manage the workspace

List, run agents in, rename, and archive workspaces with the CLI ([CLI workspace commands](/docs/reference/cli#paseo-workspace)):

```bash
paseo workspace ls
paseo run --workspace <workspace-id> "implement auth"
paseo workspace rename <workspace-id> "Auth rework"
```

Archiving can delete ignored files even without `--force`. Before running this command, check [what archiving removes](#what-archiving-removes).

```bash
paseo workspace archive <workspace-id>
```

To create a worktree-backed workspace and start its first agent session in one command:

```bash
paseo run \
  --new-workspace worktree \
  --worktree-mode branch-off \
  --new-branch feature/auth \
  --base origin/main \
  "implement auth"
```

### What archiving removes

Paseo removes a worktree directory only if it can verify that it owns the worktree and no active workspace still uses it. Archiving a local workspace or a workspace using a manually created worktree keeps the checkout on disk.

If an owned worktree is due for removal, staged or unstaged changes and untracked files that Git does not ignore block the archive by default. Gitignored files, including files copied by `.worktreeinclude`, can be deleted with the directory even without `--force`.

Use `--force` (`force: true` in the API) to skip archive safety checks and allow deletion of uncommitted changes and untracked files. Ownership and active workspace checks still apply. If teardown or removal fails, the workspace can still be archived. The CLI reports **RETAINED PATH** and **REASON** when it has a reason to report. In JSON output, `removedDirectory` reports whether removal succeeded, and `directoryLeftBehind`, when present, gives the retained path and reason.
