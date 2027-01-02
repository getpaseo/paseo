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

[`create_agent`](/docs/reference/mcp#create_agent) has no `profile` parameter. Pass the selected profile's values using this mapping:

| `list_profiles` field | `create_agent` input               |
| --------------------- | ---------------------------------- |
| `provider` + `model`  | `provider` as `<provider>/<model>` |
| `modeId`              | `settings.modeId`                  |
| `thinkingOptionId`    | `settings.thinkingOptionId`        |
| `systemPrompt`        | `settings.systemPrompt`            |
| `options`             | `settings.features`                |

Omit unset settings. If the profile has no `model`, choose one before calling `create_agent`.

When host usage reporting is enabled, `usageReportIds` on matching profiles point to reports in the top-level `usage` map returned by `list_profiles`.

The bundled [Paseo skill](/docs/skills#paseo-paseo-reference) instructs agents to check saved profiles and read their notes before delegating. If no profile fits, it directs the agent to inspect configured [providers](/docs/providers) and models and tell you which fallback it used.

## Use a custom mode

Profiles apply to the whole host. Paseo loads modes for the profile editor from the daemon user's home directory, so a mode defined only in a project won't appear in the editor.

1. Follow the [OpenCode guide](/docs/providers/opencode#add-a-global-coordinator) to create a global `coordinator` mode.
2. [Create a profile](#create-an-agent-profile) and select **OpenCode** and the `coordinator` mode.
3. In **System prompt**, enter “List findings by severity and include a file path and line number for each.”
4. In **When to use**, enter “Choose this profile to coordinate reviews. Use another profile for direct edits.”

**When you launch the profile yourself**, leave **Auto Accept** off to review shell commands.

**When delegating**, tell the orchestrator to set `settings.features.auto_accept` explicitly to `false` in `create_agent`. An untouched toggle can leave this option out of the saved profile. If an unattended orchestrator omits it, Paseo automatically approves shell commands.
