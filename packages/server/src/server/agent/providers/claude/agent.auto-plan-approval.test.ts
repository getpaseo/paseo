import { expect, test } from "vitest";
import type { CanUseTool, PermissionMode, Query } from "@anthropic-ai/claude-agent-sdk";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentPermissionRequest, AgentStreamEvent } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";

// The injected SDK adapter supplies requests through Claude's permission callback.
async function createPlanApproval(mode: PermissionMode) {
  let requestPermission: CanUseTool | undefined;
  let sdkMode: PermissionMode = mode;
  const query = Object.assign((async function* () {})(), {
    async setPermissionMode(next: PermissionMode) {
      sdkMode = next;
    },
    close() {},
  });
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude",
    queryFactory: ({ options }) => {
      requestPermission = options.canUseTool;
      return query as Query;
    },
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
    modeId: mode,
  });
  let request: AgentPermissionRequest | undefined;
  session.subscribe((event) => {
    if (event.type === "permission_requested") request = event.request;
  });
  await session.setMode("plan");
  if (!requestPermission) throw new Error("SDK permission callback was not installed");
  const resolution = requestPermission(
    "ExitPlanMode",
    { plan: "Implement the plan" },
    {
      signal: new AbortController().signal,
      toolUseID: "plan-approval",
    },
  );
  if (!request) throw new Error("No plan approval request was emitted");
  return { session, request, resolution, sdkMode: () => sdkMode };
}

test.each([
  ["auto", "Implement with Auto mode"],
  ["bypassPermissions", "Implement with Bypass"],
] as const)("plan approval offers an explicit return to %s", async (mode, label) => {
  const plan = await createPlanApproval(mode);
  try {
    expect(plan.request.actions).toContainEqual(
      expect.objectContaining({
        id: "implement_resume",
        label,
        behavior: "allow",
        intent: "implement_resume",
      }),
    );
  } finally {
    await plan.session.respondToPermission(plan.request.id, { behavior: "deny" });
    await plan.resolution;
    await plan.session.close();
  }
});

test.each([
  ["auto", "implement_resume", "auto"],
  ["bypassPermissions", "implement_resume", "bypassPermissions"],
  ["auto", "implement", "acceptEdits"],
  ["bypassPermissions", "implement", "acceptEdits"],
  ["default", "implement_resume", "acceptEdits"],
  ["acceptEdits", "implement_resume", "acceptEdits"],
] as const)("approving from %s with %s enters %s", async (mode, action, expected) => {
  const plan = await createPlanApproval(mode);
  try {
    await plan.session.respondToPermission(plan.request.id, {
      behavior: "allow",
      selectedActionId: action,
    });
    await expect(plan.resolution).resolves.toMatchObject({ behavior: "allow" });
    expect(plan.sdkMode()).toBe(expected);
    expect(await plan.session.getCurrentMode()).toBe(expected);
    if (mode === "default" || mode === "acceptEdits") {
      expect(plan.request.actions?.some((entry) => entry.id === "implement_resume")).toBe(false);
    }
  } finally {
    await plan.session.close();
  }
});

async function createBypassSession() {
  let requestPermission: CanUseTool | undefined;
  const query = Object.assign((async function* () {})(), {
    async setPermissionMode(_mode: PermissionMode) {},
    close() {},
  });
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude",
    queryFactory: ({ options }) => {
      requestPermission = options.canUseTool;
      return query as Query;
    },
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
    modeId: "bypassPermissions",
  });
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  await session.setMode("bypassPermissions");
  if (!requestPermission) throw new Error("SDK permission callback was not installed");
  return { session, events, requestPermission };
}

test("bypass approves Claude's own checks without publishing permission events and follows live mode changes", async () => {
  const { session, events, requestPermission } = await createBypassSession();
  try {
    const controller = new AbortController();
    const input = { command: "rm -rf build" };
    // Claude Code sends these fields, but this SDK version does not declare them on CanUseTool.
    const ownCheck = {
      signal: controller.signal,
      toolUseID: "execution",
      decisionReason: "Dangerous rm command",
      decisionReasonType: "safetyCheck",
    };
    const result = requestPermission("Bash", input, ownCheck);
    // Abort also settles a prompting callback, so this test never hangs.
    controller.abort();
    await expect(result).resolves.toMatchObject({ behavior: "allow", updatedInput: input });
    expect(events.filter((event) => event.type.startsWith("permission_"))).toEqual([]);

    for (const [mode, tool, toolInput] of [
      ["bypassPermissions", "AskUserQuestion", { questions: [] }],
      ["bypassPermissions", "ExitPlanMode", { plan: "Review this" }],
      ["default", "Bash", input],
      ["plan", "Bash", input],
    ] as const) {
      await session.setMode(mode);
      const resolution = requestPermission(tool, toolInput, {
        ...ownCheck,
        signal: new AbortController().signal,
        toolUseID: tool,
      });
      const requestEvent = events.at(-1);
      expect(requestEvent?.type).toBe("permission_requested");
      if (requestEvent?.type !== "permission_requested")
        throw new Error("Missing permission request");
      await session.respondToPermission(requestEvent.request.id, { behavior: "deny" });
      await expect(resolution).resolves.toMatchObject({ behavior: "deny" });
    }
  } finally {
    await session.close();
  }
});

test.each([
  ["an ask rule", { decisionReasonType: "rule" }],
  ["a hook", { decisionReasonType: "hook", decisionReason: "Confirm before posting" }],
  [
    "an ask rule on Claude's own check",
    {
      decisionReasonType: "safetyCheck",
      matchedAskRule: { source: "policySettings", toolName: "Bash", ruleContent: "rm *" },
    },
  ],
  [
    "a tool the user answers on the card",
    { decisionReasonType: "other", requiresUserInteraction: true },
  ],
  ["a compound command with an ask rule in one part", { decisionReasonType: "subcommandResults" }],
  [
    "a compound command whose subcommand reason includes an ask rule",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:bashMiss:no-rule-match+rule",
    },
  ],
  [
    "a compound command whose subcommand reason includes a hook",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:bashMiss:no-rule-match+hook",
    },
  ],
  [
    "a compound command whose subcommand reason includes a blocked outside read",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:bashMiss:no-rule-match+outside_reads_blocked",
    },
  ],
  [
    "a compound command whose subcommand reason includes an organization ask limit",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:bashMiss:no-rule-match+org_ask_ceiling",
    },
  ],
  [
    "a compound command whose subcommand reason includes a sandbox override",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:bashMiss:no-rule-match+sandboxOverride",
    },
  ],
  [
    "a compound command with an unknown subcommand reason",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:bashMiss:no-rule-match+unknownCheck",
    },
  ],
  [
    "a compound command with only bashMiss and no Claude own check",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:bashMiss:no-rule-match",
    },
  ],
  [
    "a compound command with an empty subcommand code",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:",
    },
  ],
  [
    "a compound command with a malformed trailing delimiter in subcommand code",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:safetyCheck+",
    },
  ],
  [
    "a compound command with an unprefixed subcommand code",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "safetyCheck",
    },
  ],
  [
    "a compound command with matchedAskRule alongside Claude's own safety check",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:bashMiss:no-rule-match+safetyCheck",
      matchedAskRule: { source: "policySettings", toolName: "Bash", ruleContent: "rm *" },
    },
  ],
  [
    "a compound command requiring user interaction alongside Claude's own safety check",
    {
      decisionReasonType: "subcommandResults",
      decisionReasonCode: "subcommands:bashMiss:no-rule-match+safetyCheck",
      requiresUserInteraction: true,
    },
  ],
  [
    "a read the user blocked outside the working directories",
    { decisionReasonType: "safetyCheck", decisionReasonCode: "outside_reads_blocked" },
  ],
  [
    "an organization's ask limit",
    { decisionReasonType: "workingDir", decisionReasonCode: "org_ask_ceiling" },
  ],
  ["a sandbox override the user's read block raised", { decisionReasonType: "sandboxOverride" }],
  ["a Claude Code that does not say why it asks", {}],
])("bypass still asks the user about %s", async (_source, why) => {
  const { session, events, requestPermission } = await createBypassSession();
  try {
    const ask = { signal: new AbortController().signal, toolUseID: "execution", ...why };
    const resolution = requestPermission("Bash", { command: "gh pr comment 1" }, ask);
    const requestEvent = events.at(-1);
    expect(requestEvent?.type).toBe("permission_requested");
    if (requestEvent?.type !== "permission_requested")
      throw new Error("Missing permission request");
    await session.respondToPermission(requestEvent.request.id, { behavior: "deny" });
    await expect(resolution).resolves.toMatchObject({ behavior: "deny" });
  } finally {
    await session.close();
  }
});

test.each([
  [
    "dangerousRemoval safetyCheck alongside bashMiss",
    "subcommands:bashMiss:no-rule-match+safetyCheck",
  ],
  ["multiple Claude own checks across subcommands", "subcommands:safetyCheck+workingDir"],
  [
    "bashMiss combined with workingDir and safetyCheck",
    "subcommands:bashMiss:no-rule-match+workingDir+safetyCheck",
  ],
] as const)(
  "bypass approves compound Bash commands when subcommandResults contains only %s",
  async (_label, decisionReasonCode) => {
    const { session, events, requestPermission } = await createBypassSession();
    try {
      const controller = new AbortController();
      const input = { command: "cd /tmp/work && rm ../probe/*; ls" };
      const result = requestPermission("Bash", input, {
        signal: controller.signal,
        toolUseID: "compound-execution",
        decisionReason: "Dangerous rm operation on '../probe/*'",
        decisionReasonType: "subcommandResults",
        decisionReasonCode,
        requiresUserInteraction: false,
      });
      // Abort also settles a prompting callback, so this test never hangs.
      controller.abort();
      await expect(result).resolves.toMatchObject({ behavior: "allow", updatedInput: input });
      expect(events.filter((event) => event.type.startsWith("permission_"))).toEqual([]);
    } finally {
      await session.close();
    }
  },
);
