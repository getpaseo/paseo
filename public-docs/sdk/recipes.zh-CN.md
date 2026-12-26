---
title: 示例
description: 涵盖 issue 集成、并行审查、常驻 Agent 以及安全清理临时 Agent 的 TypeScript SDK 完整模式。
nav: 示例
---

# 示例 {#recipes}

每个示例都假定已通过 `@getpaseo/client` 的 `createPaseoClient()` 建立了已连接的 `client`。连接方式见 [TypeScript SDK](/docs/sdk)，完整签名见 [TypeScript SDK API](/docs/reference/sdk)。

## 把 issue 变成可见的工作 {#turn-an-issue-into-visible-work}

打开仓库对应的工作区，并启动一个带有追踪系统元数据的 Agent：

```ts
type Issue = {
  id: string;
  title: string;
  description: string;
  repositoryPath: string;
};

async function startIssue(issue: Issue) {
  const workspace = await client.workspaces.open(issue.repositoryPath);
  const agent = await workspace.agents.create({
    config: {
      provider: "codex/gpt-5.5",
    },
    title: issue.title,
    labels: {
      "issue-provider": "my-tracker",
      "issue-id": issue.id,
    },
    prompt: [
      `Implement issue ${issue.id}: ${issue.title}`,
      "",
      issue.description,
      "",
      "Run focused tests and summarize the result.",
    ].join("\n"),
  });

  return { workspaceId: workspace.id, agentId: agent.id };
}
```

在你的集成中保存返回的 ID。在下一次 webhook 或页面加载时，用 `workspaces.ref()` 和 `agents.ref()` 找回句柄，而不是重复创建。工作区复用与 worktree 隔离见 [Agent 与工作区](/docs/sdk/agents-and-workspaces)。

## 运行并行审查者 {#run-parallel-reviewers}

跨 Provider 启动多个 Agent，并等待所有审查完成：

```ts
const prompts = [
  "Review the diff for correctness and missed edge cases.",
  "Review the diff for security and unsafe input handling.",
  "Review the diff for unnecessary complexity.",
];

const reviewers = await Promise.all(
  prompts.map((prompt, index) =>
    client.agents.create({
      config: {
        provider: index === 1 ? "claude/claude-sonnet-5" : "codex/gpt-5.5",
      },
      cwd: process.cwd(),
      title: `Review ${index + 1}`,
      prompt,
    }),
  ),
);

const results = await Promise.all(reviewers.map((reviewer) => reviewer.waitForFinish()));

for (const result of results) {
  console.log(result.status, result.lastMessage);
}
```

如果需要流式查看每个审查者的进度而不是等待最终回复，请按照 [Provider 与事件](/docs/sdk/providers-and-events) 中的方式订阅它们的时间线。

## 在进程重启之间保留常驻角色 {#keep-a-resident-role-across-process-restarts}

在创建新 Agent 之前，先用标签查找已有 Agent：

```ts
async function getPlanner() {
  const listed = await client.agents.list({
    filter: { includeArchived: false },
    page: { limit: 100 },
  });

  const existing = listed.entries.find(({ agent }) => agent.labels["my-app-role"] === "planner");

  if (existing) return client.agents.ref(existing.agent);

  return client.agents.create({
    config: {
      provider: "claude/claude-sonnet-5",
    },
    cwd: process.cwd(),
    title: "Planner",
    labels: { "my-app-role": "planner" },
  });
}

const planner = await getPlanner();
const plan = await planner.run("Plan the next small, shippable improvement.");
```

标签是由应用自己管理的元数据。当多个工具可能在同一个 daemon 上管理 Agent 时，请为键加上命名空间。

## 清理临时 Agent {#clean-up-temporary-agents}

追踪短期 Agent，并在 `finally` 中归档它们：

```ts
const temporaryAgents = [];

try {
  const agent = await client.agents.create({
    config: {
      provider: "codex/gpt-5.5",
    },
    cwd: process.cwd(),
    title: "Temporary smoke test",
  });
  temporaryAgents.push(agent);

  const result = await agent.run("Reply with READY and nothing else.", {
    timeoutMs: 2 * 60_000,
  });

  if (result.status !== "idle") {
    throw new Error(result.error ?? result.status);
  }
} finally {
  await Promise.allSettled(temporaryAgents.map((agent) => agent.archive()));
}
```

不要归档不是由你的集成创建的 Agent。
