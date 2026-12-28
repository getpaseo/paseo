---
title: Agent skills
description: Install and use Paseo's built-in orchestration skills for delegation, task handoffs, committee planning, and second opinions.
nav: Agent skills
order: 32
category: Automate
---

# Agent skills

Agent skills give your coding agents reusable instructions for delegation, task handoffs, and independent reviews. You can also ask for these [orchestration workflows](/docs/orchestration) directly in plain language without installing skills.

| Skill              | Use it to                                                            |
| ------------------ | -------------------------------------------------------------------- |
| `/paseo`           | Look up how to manage agents, workspaces, schedules, and heartbeats. |
| `/paseo-handoff`   | Transfer a task and its context to another agent.                    |
| `/paseo-committee` | Get two independent analyses of a difficult problem.                 |
| `/paseo-advisor`   | Get a second opinion on your current work.                           |

Built-in skills pair with Paseo's [built-in tools](/docs/mcp#built-in-paseo-tools) and [agent profiles](/docs/agent-profiles#guide-delegation-with-notes).

## Installation

Install skills on the host where your agents run using either method:

- **In Paseo:** open **Settings → Host → Tools & prompts → Paseo skills** and choose which skills to install on that host.
- **From the terminal:** run `npx skills add getpaseo/paseo` on the machine where your agents run.

Use the same **Paseo skills** settings card to update or uninstall skills. The host automatically refreshes selected installed Paseo skills each time the daemon starts.

## `/paseo`, Paseo Reference

The foundational reference used by the other skills. It instructs agents to check your [agent profiles and their notes](/docs/agent-profiles#guide-delegation-with-notes) before delegating, then apply the selected launch settings through [built-in Paseo tools](/docs/mcp). If no profile fits, it directs the agent to inspect available providers and models and tell you which fallback it chose.

> /paseo show me how to create an agent in a workspace with worktree isolation

## `/paseo-handoff`, Task Handoff

Transfer the current task with a structured briefing that includes relevant files, progress, decisions, constraints, and acceptance criteria. The skill checks your agent profiles before selecting the receiving agent, or uses the profile you name.

> /paseo-handoff hand off the auth fix to an implementation agent in its own worktree

The receiving agent receives the context required to continue. Ask for a separate worktree when the receiving agent should edit files independently.

## `/paseo-committee`, Committee Planning

Ask two agents to analyze a difficult problem independently. The skill checks your profile notes for planning and analysis and prefers different provider families when available.

> /paseo-committee why are the websocket connections dropping under load?

Committee members return analyses without editing files. Your main agent synthesizes their plans, implements the fix, and sends the diff back for review.

## `/paseo-advisor`, Advisor

Get another agent's judgment on a design, diff, or question. The skill picks a profile whose notes fit the task, or uses the profile you name.

> /paseo-advisor did I miss anything in this migration plan?

The advisor returns a second opinion without editing files.
