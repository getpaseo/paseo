---
title: Agent profiles
description: Save reusable agent launch settings on a host and add routing notes that guide delegation across providers.
nav: Agent profiles
order: 13
category: Features
---

# Agent profiles

Save the settings you use together as a named agent profile. Choose **UI work**, **Planning**, or **Review** when starting an agent session instead of selecting a provider, model, thinking level, and mode each time.

- **For you:** one selection applies the saved provider, model, mode, thinking level, feature options, and optional system prompt.
- **For an orchestrating agent:** **When to use** notes explain when to pick those settings for delegated subagents.

## Create an agent profile

1. Open **Settings → Host → Agent profiles**.
2. Select **New profile** and give it a name, such as **UI work**.
3. Choose a [provider](/docs/providers), model, mode, thinking level, and any available feature options.
4. Optionally add a **System prompt** to guide new agent sessions launched from this profile.
5. Fill in **When to use** with the kind of work this profile should handle.
6. Select **Save**.

Agent profiles are stored on that host under `daemon.agentProfiles`. Available settings depend on the provider and model you choose.

## Apply settings in one click

When creating an agent session, open the model picker and select a saved entry under **Profiles**. Paseo copies all of the profile's values into the agent controls so you can still adjust any setting before sending your prompt.

The **System prompt** applies to new agent sessions only. Paseo ignores it when you apply an agent profile to a session that is already running.

Applying an agent profile writes its values and does not bind the session to that profile. Editing a saved agent profile affects future selections only and does not change running agent sessions.

## Guide delegation with notes {#guide-delegation-with-notes}

The **When to use** field stores the profile's routing notes. Paseo exposes saved agent profiles and their notes through the [`list_profiles`](/docs/reference/mcp#list_profiles) tool so an orchestrating agent can inspect them before launching a subagent.

Give each agent profile a clear specialty:

| Agent profile | Example notes                                                                                |
| ------------- | -------------------------------------------------------------------------------------------- |
| UI work       | Use for components, layout, styling, and visual polish.                                      |
| Planning      | Use for architecture, investigating root causes, and comparing implementation approaches.    |
| Review        | Use for independent review of diffs, correctness, missing tests, and unnecessary complexity. |

Each profile can target a different provider and model, or different settings for the same model.

After [enabling Paseo tools](/docs/orchestration#get-started), ask an agent to delegate with your profiles:

> Check my Paseo agent profiles and their notes. Choose one for the settings-page UI change, then use a review profile for an independent review of the diff.

The orchestrator calls [`list_profiles`](/docs/reference/mcp#list_profiles), picks matching settings for each task, and launches the subagents. Notes guide which settings to choose; put the subagent's actual assignment in its task prompt.

The bundled [Paseo skill](/docs/skills#paseo-paseo-reference) instructs agents to check saved profiles and read their notes before delegating. If no profile fits, it directs the agent to inspect configured [providers](/docs/providers) and models and tell you which fallback it used.

## Pair custom modes with role instructions and permissions

Combine a custom provider mode with an agent profile when a role needs its own tool rules and defaults.

Because profiles are host-wide, Paseo loads profile choices from the daemon's home scope rather than a project workspace. Define a custom mode globally in the provider's config when you want it selectable in profiles and across workspaces. Project-local modes appear only inside that workspace.

If a custom mode has no built-in permission tier (such as a custom OpenCode agent), Paseo treats it as unclassified for MCP callers: a constrained caller cannot launch or switch to it, though a caller already running in that mode on the same provider can stay in it.

Keep each setting in the layer that owns it:

| Layer                    | Scope                         | Purpose                                                                      |
| ------------------------ | ----------------------------- | ---------------------------------------------------------------------------- |
| Provider mode definition | Global or workspace           | Role defaults and tool rules enforced inside and outside Paseo.              |
| Profile `systemPrompt`   | New Paseo sessions only       | Extra role instructions applied when starting a session.                     |
| Profile `notes`          | Host-wide via `list_profiles` | Routing guidance for orchestrators. Put the task itself in the agent prompt. |
| Profile `options`        | Per profile                   | Provider options such as OpenCode `auto_accept`.                             |

### OpenCode example

This example defines a global coordinator mode in OpenCode v2 (Paseo requires v2.0.10 or newer; verified on v2.5.1) and pairs it with a Paseo profile. It denies direct edit tools and native subagents, prompts on most shell commands, and avoids claiming strict read-only isolation.

1. Create `~/.config/opencode/agents/coordinator.md`:

   ```markdown
   ---
   description: Coordinator (edits and subagents denied; shell prompts except selected git inspection commands)
   mode: primary
   permissions:
     - action: edit
       resource: "*"
       effect: deny
     - action: subagent
       resource: "*"
       effect: deny
     - action: shell
       resource: "*"
       effect: ask
     - action: shell
       resource: "git status"
       effect: allow
     - action: shell
       resource: "git status *"
       effect: allow
     - action: shell
       resource: "git diff *"
       effect: allow
     - action: shell
       resource: "git log *"
       effect: allow
   ---

   Summarize findings and delegate edits instead of modifying files directly.
   ```

   Configuration pitfalls:
   - OpenCode evaluates rules last-match-wins, so put `shell: "*"` (`ask`) before the specific `allow` rules.
   - Denying `subagent` keeps delegation on Paseo tools instead of OpenCode's native subagents.
   - Permission rules are not an OS sandbox or strict read-only boundary. Approving a prompted shell command can still write files, wildcard patterns such as `git diff *` do not inspect flags (such as `--output`), and connected MCP tools keep their own permissions.
   - OpenCode v2 agent Markdown uses `permissions` with `{ action, resource, effect }` and the names `shell` and `subagent`. OpenCode v1 (and Paseo's [`options.permission`](/docs/reference/sdk#opencode)) uses `bash` and `task`, which Paseo translates when talking to v2.

2. Add a matching entry under `daemon.agentProfiles` in `$PASEO_HOME/config.json` (add `model` to pin one):

   ```json
   {
     "daemon": {
       "agentProfiles": [
         {
           "id": "coordinator",
           "name": "Coordinator",
           "provider": "opencode",
           "modeId": "coordinator",
           "options": {
             "auto_accept": false
           },
           "systemPrompt": "Coordinate work and report concise decisions. Do not edit files directly.",
           "notes": "Coordination and review routing (edits denied; most shell commands prompt). Do not select for repository edits."
         }
       ]
     }
   }
   ```

   `auto_accept: false` keeps `ask` prompts waiting for approval without overriding `deny`. Setting `auto_accept: true` approves tool permission prompts automatically; question forms still prompt.

3. Check the compiled mode and reload Paseo:

   ```bash
   opencode debug agents --standalone
   paseo reload
   ```

   Run `opencode debug agents --standalone` from a neutral directory to verify global discovery and rule order (run `opencode reload` if a background OpenCode service is active). `paseo reload` applies `daemon.agentProfiles` live; see [reloadable settings](/docs/reference/configuration#reloadable-settings). If a new global mode is missing from cached provider snapshots, refresh providers in Paseo or restart the daemon when idle.
