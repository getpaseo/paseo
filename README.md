<p align="center">
  <img src="assets/brand/marks/paseo-green.svg" width="64" height="64" alt="Paseo Video logo">
</p>

<h1 align="center">Paseo Video</h1>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/gongstudent/paseo-video/stargazers">
    <img src="https://img.shields.io/github/stars/gongstudent/paseo-video?style=flat&logo=github" alt="GitHub stars">
  </a>
  <a href="https://github.com/gongstudent/paseo-video/releases">
    <img src="https://img.shields.io/github/v/release/gongstudent/paseo-video?style=flat&logo=github" alt="Latest release">
  </a>
</p>

<p align="center">
  <strong><a href="https://github.com/gongstudent/paseo-video/releases">Windows Desktop downloads</a></strong><br>
  <code>Paseo-Setup-&lt;version&gt;-x64.exe</code> ·
  <code>Paseo-Setup-&lt;version&gt;-arm64.exe</code><br>
  Portable ZIPs: <code>Paseo-Setup-&lt;version&gt;-x64.zip</code> ·
  <code>Paseo-Setup-&lt;version&gt;-arm64.zip</code>
</p>

Paseo Video is a project-focused video production environment built on Paseo. It runs local coding agents and lets a Bot direct specialized workers through scripting, motion design, TTS, rendering, frame checks, and final assembly.

Agents and rendered files stay on your machine. The desktop app starts its local daemon, while the mobile, web, and CLI clients can connect to the same host.

## Features

- **Vertical Bot Sidebar:** Organize agents by `Bot -> Project -> Main Agent -> Subagent`. Launch a focused Bot, switch projects, and follow delegated work in one tree.
- **Bot Builder:** The locked `bot-builder` Bot inspects, creates, updates, and deletes custom vertical Bots with `list_bots`, `create_bot`, `update_bot`, and `delete_bot`. Custom Bots can carry a provider, model, tool groups, bundled skills, SOP, placeholder, and notes.
- **Coordinator and worker rules:** Bots with the `orchestration` tool group can delegate with `create_agent`, `send_agent_prompt`, and `subscribe_agent`. Workers stay within an assigned scope, do not spawn nested subagents, and report verification results.
- **Video Studio:** The built-in `video-studio` Bot combines `video-studio`, `huashu-art-motion`, and `video-talkcraft` playbooks. It handles scene work directly or dispatches independent scenes to Studio workers.
- **Chromium and FFmpeg pipeline:** The `video_*` tools statically check scenes, extract keyframes, render HTML scenes to MP4, and assemble clips with audio and subtitles.
- **Breezeblue TTS:** `video_tts_breezeblue` synthesizes narration with word-level timestamps; `video_tts_list_voices` finds available voices and models. Configure the API key in **Settings → Tools → Breezeblue TTS** or with `BREEZE_API_KEY`.
- **Built-in video player:** The `builtin:video` file panel accepts `.mp4`, `.m4v`, `.webm`, `.mov`, `.mkv`, and `.ogv`. Web and Electron use an HTML5 player with native controls; playable codecs stream inline, while unsupported codecs show a clear status. Video links in chat open the same panel.
- **Parallel workspaces:** Run agents in separate worktrees, edit files, inspect diffs, and use terminals, browser panes, and pull requests in one app.

The built-in player recognizes these containers. The available Chromium codecs still determine whether a particular `.mov` or `.mkv` file can play; the panel reports unsupported playback instead of showing a blank frame.

## Supported Providers

This fork exposes three coding agent providers:

| Provider    | Local setup                                                                                                                                                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | Sign in with the Claude Code CLI and set `CLAUDE_CONFIG_DIR` if needed. Paseo forwards the string values in `$CLAUDE_CONFIG_DIR/settings.json`'s `env` block, including `ccswitch` provider settings such as `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. |
| Codex       | Install and sign in with the [Codex CLI](https://github.com/openai/codex).                                                                                                                                                                                    |
| Antigravity | Install the Antigravity CLI, `agy`, and complete its sign-in. Paseo connects over `agy acp` and requires CLI `1.5.1` or later.                                                                                                                                |

OpenCode, Pi, GitHub Copilot, Muse Code, and other upstream Paseo providers are not claimed as supported in Paseo Video.

## Quick Start

### Windows Desktop

1. Open [GitHub Releases](https://github.com/gongstudent/paseo-video/releases).
2. Download `Paseo-Setup-<version>-x64.exe` for an Intel or AMD Windows PC, or `Paseo-Setup-<version>-arm64.exe` for Windows on Arm.
3. If you prefer not to install, download the matching `Paseo-Setup-<version>-x64.zip` or `Paseo-Setup-<version>-arm64.zip` and extract it.
4. Install at least one supported agent CLI and sign in. Then open Paseo Video and choose a Bot.

The desktop app starts a local daemon automatically. Use **Settings → Tools → Breezeblue TTS** to add the voice key when you want narration. The video tools find Chrome, Chromium, or Edge, or use `PASEO_VIDEO_CHROMIUM`. FFmpeg and ffprobe must be on `PATH` or set with `PASEO_FFMPEG` and `PASEO_FFPROBE`.

To connect a phone to the desktop host, open **Settings → your host → Pair Device** and scan the code.

### From Source

Paseo Video requires Node.js `22.16.0` or later.

```bash
npm ci
npm run dev
```

`npm run dev` starts the local daemon on `127.0.0.1:6788` with checkout-local state in `.dev/paseo-home`. In another terminal, run:

```bash
npm run dev:app
```

For Electron development, run `npm run dev:desktop` in a separate terminal.

## CLI

The in-repo CLI uses the same development home as the server scripts:

```bash
npm run cli -- ls
npm run cli -- run --provider claude "Plan a three-scene product video"
npm run cli -- logs <agent-id>
```

Run `npm run cli -- --help` for the command and daemon options in this checkout.

## Built-in Bots

### Video Studio

`video-studio` is seeded as an editable Bot when no Bot profiles exist. It starts with the three Studio playbooks and only the `video` and `orchestration` tool groups. The Director can:

- Write the treatment, script, and shot plan.
- Use `video-studio` for scene direction and QA, `huashu-art-motion` for visual motion, and `video-talkcraft` for narration and Remotion work.
- Create workers through `studio_dispatch_work_order`, track them through `subscribe_agent`, request rework, and accept a scene only after `video_check_scene` passes.
- Join scenes and audio with `video_assemble`, or hand the finished file to the player.

### Bot Builder

`bot-builder` is a locked Bot for designing reusable workflow Bots. It discovers existing IDs, providers, models, and tools before changing anything. Its Bot management group is closed to every other Bot, and its locked definition cannot be edited or deleted.

Start with a recurring job rather than a broad role. For example: "Create a Bot that reviews a video cut against a shot list, flags timing problems, and returns a prioritized QA report."

## Monorepo

- `packages/server`: daemon, agent lifecycle, Bot runtime, WebSocket API, MCP server, video tools
- `packages/app`: Expo client for desktop, web, iOS, and Android
- `packages/cli`: `paseo` command for daemon and agent workflows
- `packages/desktop`: Electron desktop wrapper
- `packages/relay`: relay transport and encryption
- `packages/protocol`: shared protocol schemas
- `packages/client`: TypeScript client and SDK
- `packages/plugin`: plugin SDK and host
- `plugins/`: bundled Antigravity, Studio, and worktree plugins

## Development Commands

```bash
npm run dev            # start the checkout dev daemon
npm run dev:app        # start Expo against the dev daemon
npm run dev:desktop    # start Electron desktop development
npm run build:server   # build daemon and CLI dependencies
npm run typecheck      # typecheck all workspaces
npm run lint           # lint the repository
npm run format         # format with Biome
```

For clean CI installs, use `npm ci`; it reads `package-lock.json`. Use `npm install` when you need to regenerate that lockfile without installing packages.

## License

Apache-2.0
