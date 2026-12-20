---
title: Workspaces
description: Group working directories, agent sessions, terminals, diffs, and browser tabs into workspaces, and run parallel tasks in isolated worktrees.
nav: Workspaces
order: 10
category: Features
---

# Workspaces

A workspace is the unit of work in Paseo. It points to one working directory on a daemon host and holds all the agent sessions, terminals, file editors, diffs, and browser tabs for that task.

## Projects contain workspaces

The sidebar organizes workspaces under projects. A project is a registered git repository or directory on a daemon host.

```text
my-app
├── main
├── fix-login-flow
└── redesign-settings
```

Each workspace inside a project is a separate place to work. You can keep one workspace on your main checkout, create another for a new feature, and open a pull request in a third.

## Workspaces contain sessions

Agent sessions run inside a workspace, and each session opens as a tab. One workspace can hold several agent sessions, terminals, file previews, diffs, and desktop browser tabs at the same time, all sharing the same working directory.

For example, you can ask one agent session to implement a feature, open a terminal to run tests or a dev server, start a second agent session to review the diff without editing files, and inspect the running app in a split browser pane.

## Ordering across devices

Select **Manual** sorting to drag ordinary workspaces, or drag a pinned workspace or tab,
to publish its order to the connected daemon. **Created** and **Last prompt** keep their
automatic ordering; each device keeps its own sort preference. Other clients
connected to that daemon under the same principal apply the shared order and restore
it after reconnecting. Offline moves stay pending and merge into the latest order
when this running client reconnects. Conflicts retain pending moves for retry.
Pinned workspaces share their order too. Both the app and daemon must support shared
ordering; update older installations to use it.

The first drag establishes the shared order. Each device keeps its open tabs, split
panes, and focus. Shared tabs keep the same relative order within each pane; ordering
does not open or close tabs on another device. File and browser targets participate
in the same shared ordering. The daemon retains each device's open-target inventory
while it is offline and removes a saved target only after its last device releases it. Orders belong to one daemon, so the
relative placement of items from different hosts remains local.

## Choose the isolation

When you create a workspace, **Isolation** selects the directory it operates in:

- **Project directory**: uses the project's own directory, such as your main checkout. Choose this when sessions should share the files already on disk.
- **New worktree**: creates a dedicated git worktree with its own directory and branch. Choose this when a task needs isolated files.
- **Existing worktree**: opens a git worktree already on disk, using whatever branch it has checked out. The picker lists every git worktree of the repository, including worktrees created outside Paseo.

Multiple workspaces can share the same worktree. Paseo removes a worktree that it created only after the last workspace referencing it is archived. Paseo never removes a worktree that it did not create.

## Create a workspace

Create a workspace from the **New workspace** screen in the app, or with the [CLI workspace commands](/docs/reference/cli#paseo-workspace):

```bash
paseo workspace create --isolation local --path ~/dev/my-app --title main
paseo workspace create --isolation worktree --path ~/dev/my-app --base origin/main
```

You can create a workspace without starting an agent session right away. Its directory is ready immediately, so you can open terminals, start services, or browse files first and add an agent session later.

Creating a workspace and starting an agent session are separate operations. [The CLI](/docs/cli#context-and-targets) covers how `paseo run` picks or creates a workspace based on flags and caller context.

## Run parallel tasks

With the [desktop app](/docs/installation), a local git repository, and at least one configured [provider](/docs/providers), you can run independent tasks in parallel worktrees from one window. The steps below use a repository with an `origin/main` branch.

### Start two tasks

1. Open **New workspace** and select your project.
2. Set **Isolation** to **New worktree** and pick `origin/main` as the starting ref.
3. Choose a provider and model, then send the first prompt, for example: "Add filtering to the project list. Run the relevant tests."
4. Create a second workspace with **New worktree** from `origin/main` and send another prompt: "Add keyboard navigation to the settings page. Run the relevant tests."

Both agent sessions run concurrently on separate branches. Select either workspace in the sidebar to check progress or send follow-up prompts. You can use the same provider for both tasks or assign a different provider and model to each.

To compare two approaches to the same problem, give both workspaces the same prompt and compare their diffs before deciding which branch to keep.

### Review diffs and comment

Select a workspace and open **Changes** from the Command Center to inspect its diff, or open **Files** to browse and edit source files directly. Use split panes to view the code beside the agent conversation.

Send follow-up corrections to that workspace's agent session. For an independent review, open **New agent** in the same workspace and ask the second session to review the diff without editing files. Both sessions see the same working directory.

### Test with terminals and browser

In the workspace, open **New terminal** from the Command Center to install dependencies, run tests, or start a local development server.

Because processes across worktrees share the machine's network ports, give each running server its own port. To automate setup commands and allocate distinct service ports automatically for every worktree, configure [`paseo.json`](/docs/worktrees#paseojson).

For a web app, open **New browser** in the desktop app and navigate to that workspace's dev server URL. Verify the first implementation, then switch workspaces to test the second one.

You can also have the agent verify the live page in a browser tab. Enable [browser automation](/docs/browser#enabling), then give the agent the URL and exact steps to check:

> Open http://localhost:3001, filter the project list by name, and verify that clearing the filter restores the full list. Report any failures and take a screenshot of the result.

### Choose what to merge

Once the diff and tests pass, commit and open a pull request from the workspace terminal or through the agent session.

For independent tasks, merge each branch separately. For competing implementations, keep the version you want and [archive the other workspace](/docs/worktrees#manage-the-workspace) to run teardown and remove a Paseo-managed worktree once no workspace references it.

To have an agent create workspaces, launch workers, and collect results automatically, use [orchestration](/docs/orchestration). To automate worktree setup hooks, scripts, and services per repository, configure [Git worktrees](/docs/worktrees).
