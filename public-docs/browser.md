---
title: Browser
description: Give agents access to real browser tabs inside the Paseo desktop app to navigate, interact, inspect logs, and verify web changes.
nav: Browser
order: 15
category: Features
---

# Browser

Agents in Paseo can drive real browser tabs inside the Paseo desktop app. An agent can open your local dev server, read the page, click through a flow, fill forms, inspect console and network logs, and take screenshots while you watch and step in at any point.

Typical uses:

- **Verify UI changes:** after editing a component, the agent opens the dev server, snapshots the page, and confirms the new text or layout appears.
- **Reproduce and diagnose bugs:** replay the exact click sequence from a bug report and inspect console messages and network timing.
- **Exercise multi-step flows:** test forms, wizards, hover menus, drag and drop, and file uploads.
- **Work inside logged-in sessions:** log in once yourself, and the agent can verify pages behind authentication using the same tab session.

## Enabling {#enabling}

Browser tools allow agents to read and control Paseo browser tabs, including logged-in session state. Enable them only for agents you trust.

Browser tools are off by default and configured per host:

- **In the app:** open **Settings → Host → Tools & prompts**, turn on **Enable tools**, expand it, and turn on **Browser**.
- **In `config.json`** (`~/.paseo/config.json`):

```json
{
  "daemon": {
    "tools": {
      "enabled": true,
      "groups": {
        "browser": true
      }
    }
  }
}
```

Run `paseo reload` after editing `config.json` directly. Start a new agent session or reload an existing session so it picks up the enabled tools.

## Desktop-only architecture

Browser tabs run inside the Paseo desktop app's embedded webview. When an agent invokes a browser tool over MCP, the daemon brokers that call to a connected desktop app and forwards it to the target webview. The daemon does not run a browser itself and returns an error when no desktop browser host is connected. The wire contract is host-neutral so other hosts can support the same tools later.

Key runtime behavior:

- **Workspace-scoped tabs:** an agent sees and controls only tabs in its own workspace. New tabs open in the background without stealing focus.
- **Tab-to-host routing:** the daemon tracks which desktop host owns each tab and routes tab-scoped commands there. `browser_list_tabs` aggregates tabs across all connected hosts.
- **Trusted input:** clicks, keys, hovers, and drags dispatch real browser input events so CSS `:hover` triggers and pages receive standard user events. Every action waits for its target to be visible, enabled, and stable.
- **Non-blocking dialogs:** `alert` dialogs are accepted automatically, and `confirm`, `prompt`, and `beforeunload` dialogs are dismissed. Every handled dialog is reported in the tool result.

## How an agent inspects and drives a page

The primary inspection tool is `browser_snapshot`, which returns the page as an accessibility tree with headings, text, form state, and hierarchy rather than raw HTML:

```yaml
- document "Settings"
  - heading "Workspace" [level=1]
  - text: "Connected as Maya"
  - textbox "Display name" [ref=@e2]
  - button "Save changes" [ref=@e3]
```

Interactive elements carry refs such as `@e2` and `@e3`. The agent passes those refs to `browser_click`, `browser_fill`, and other interaction tools. Refs belong to the latest snapshot of that tab and expire when the page changes, so a stale ref returns an error instead of acting on the wrong element.

For visual details that the accessibility tree does not capture, agents use `browser_screenshot`. For runtime diagnostics, `browser_logs` returns console messages and network timing. All 23 `browser_*` tools, parameters, and error codes are documented in the [MCP browser tools reference](/docs/reference/mcp#browser-tools).

## Security boundaries

- **Allowed URLs:** navigation accepts `http://` and `https://` URLs, as well as scheme-less host URLs (such as `localhost:3000`, `example.com/path`, or `[::1]:5173`), which normalize to `http://`. Non-HTTP schemes such as `file://` are rejected.
- **Workspace-scoped uploads:** file uploads can reference only files inside the agent's workspace.
- **Shared Paseo browser profile:** tabs share the browser profile you use in Paseo, including cookies and logins. This enables testing behind authentication and is why browser tools are opt-in per host.

## Native Desktop DevTools API {#native-desktop-devtools-api}

Browser plugins can detect `paseoDesktop.browser.nativeBridgeVersion` (currently `1`)
and use `sendNativeCommand`, `readNativeEvents`, and `captureNativeFrame`.
Requests name the browser tab and workspace. Desktop checks that the tab belongs
to the calling window and workspace. Use the regular browser tab API for creating,
closing, and moving tabs.

Enable a CDP domain before reading its events, and drain the event buffer regularly.
It reports how many events it dropped. You can inspect or resume paused execution
while another command waits for JavaScript. Still captures refresh quiet tabs
when the screencast has no fresh frame.

## When to use the Paseo browser {#when-to-use-the-paseo-browser}

Use Paseo's built-in browser when:

- **You want to watch a local or remote agent work:** you see the live tab inside the Paseo desktop app instead of a hidden headless browser on another machine.
- **You want the browser inside your workspace:** the browser stays a tab beside your agent session, terminal, and diffs.
- **You want zero extra setup:** browser tools are built into Paseo with no separate MCP server or CLI to install.

Choose standalone tools such as Playwright or `agent-browser` when browser work runs on its own, such as headless CI runs, an existing automated test suite, or browser automation not tied to a desktop Paseo session.
