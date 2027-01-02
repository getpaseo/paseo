import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import type { AcpRequestContext } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderConfigState,
  ProviderPermissionRequest,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import contribute from "../index.server.js";
import { configureCursorOption, discoverCursorModels, toCursorConfigState } from "./models.js";
import { approveCursorPlan } from "./plan.js";
import { createCursorProvider, cursorTransformer } from "./provider.js";
import { askCursorQuestions } from "./questions.js";
import { checkCursorStatus, createCursorInstallation, isUnifiedGrokVersion } from "./status.js";

function makeRequestContext(
  promptPermission: (
    request: Omit<ProviderPermissionRequest, "id">,
  ) => Promise<ProviderPermissionResponse>,
) {
  const emitted: unknown[] = [];
  const context: AcpRequestContext = {
    sessionId: "sess-1",
    promptPermission,
    emit(update) {
      emitted.push(update);
    },
    config: {
      read: async () => ({}),
      set: async () => {},
    },
    request: async () => ({}),
  };
  return { context, emitted };
}

const booleanThinking = {
  id: "thinking",
  name: "Thinking",
  category: "thought_level",
  type: "select" as const,
  currentValue: "true",
  options: [
    { value: "false", name: "Off" },
    { value: "true", name: "On" },
  ],
};

const effortThinking = {
  id: "effort",
  name: "Effort",
  category: "thought_level",
  type: "select" as const,
  currentValue: "xhigh",
  options: [
    { value: "low", name: "Low" },
    { value: "medium", name: "Medium" },
    { value: "high", name: "High" },
    { value: "xhigh", name: "Extra High" },
  ],
};

describe("cursor-provider registration", () => {
  it("registers as an opt-in bundled ACP provider", () => {
    let registered: ReturnType<typeof createCursorProvider> | undefined;
    contribute({
      registerProvider(provider) {
        registered = provider;
      },
    } as Parameters<typeof contribute>[0]);

    expect(registered).toBeDefined();
    expect(registered?.id).toBe("cursor");
    expect(registered?.requiresConfiguration).toBe(true);
    expect(registered?.command).toEqual(["cursor-agent", "acp"]);
  });
});

describe("discoverCursorModels", () => {
  const baseCatalog: ProviderCatalog = {
    defaultModel: "default",
    models: [{ id: "default", label: "Auto", isDefault: true }],
    modes: [],
  };

  it("preserves Auto ('default') and per-model thought_level options without switching models", async () => {
    const request = vi.fn(async (method: string, params: unknown) => {
      expect(method).toBe("cursor/list_available_models");
      expect(params).toEqual({});
      return {
        models: [
          { value: "default", name: "Auto", configOptions: [] },
          { value: "claude-haiku-4-5", name: "Haiku 4.5", configOptions: [booleanThinking] },
          {
            value: "grok-4.6",
            name: "Grok 4.6",
            configOptions: [booleanThinking, effortThinking],
          },
        ],
      };
    });

    const result = await discoverCursorModels(baseCatalog, request);

    expect(result.models).toEqual([
      { id: "default", label: "Auto", isDefault: true },
      {
        id: "claude-haiku-4-5",
        label: "Haiku 4.5",
        isDefault: false,
        thinkingOptions: [
          { id: "false", label: "Off", isDefault: false },
          { id: "true", label: "On", isDefault: true },
        ],
        defaultThinkingOptionId: "true",
      },
      {
        id: "grok-4.6",
        label: "Grok 4.6",
        isDefault: false,
        thinkingOptions: [
          { id: "low", label: "Low", isDefault: false },
          { id: "medium", label: "Medium", isDefault: false },
          { id: "high", label: "High", isDefault: false },
          { id: "xhigh", label: "Extra High", isDefault: true },
        ],
        defaultThinkingOptionId: "xhigh",
      },
    ]);
  });

  it("throws a clear upgrade error when cursor/list_available_models returns -32601", async () => {
    const request = vi.fn(async () => {
      throw Object.assign(new Error("Method not found"), { code: -32601 });
    });

    await expect(discoverCursorModels(baseCatalog, request)).rejects.toThrow("Update Cursor CLI");
  });

  it("keeps an empty extension catalog empty", async () => {
    const result = await discoverCursorModels(baseCatalog, async () => ({ models: [] }));
    expect(result.models).toEqual([]);
  });

  it.each([
    {},
    { models: [{ value: "grok-4.6", name: "Grok 4.6" }] },
    {
      models: [
        {
          value: "grok-4.6",
          name: "Grok 4.6",
          configOptions: [{ ...effortThinking, currentValue: 1 }],
        },
      ],
    },
  ])("rejects malformed extension responses: %j", async (payload) => {
    await expect(discoverCursorModels(baseCatalog, async () => payload)).rejects.toBeInstanceOf(
      ZodError,
    );
  });

  it("propagates extension failures", async () => {
    const error = new Error("Connection closed");
    await expect(
      discoverCursorModels(baseCatalog, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });
});

describe("Cursor controls and options", () => {
  it("exposes Cursor fast mode via controls and providerOptions", () => {
    const state: ProviderConfigState = {
      model: "composer-2.5",
      models: [{ id: "composer-2.5", label: "Composer 2.5" }],
      modes: [],
      thinkingOptions: [],
      settings: [
        {
          type: "select",
          id: "fast",
          label: "Fast",
          value: "false",
          options: [
            { value: "false", label: "Off" },
            { value: "true", label: "Fast" },
          ],
        },
      ],
    };

    expect(toCursorConfigState(state)).toEqual({
      model: "composer-2.5",
      models: [{ id: "composer-2.5", label: "Composer 2.5" }],
      modes: [],
      thinkingOptions: [],
      controls: [
        {
          type: "select",
          key: "fast",
          label: "Fast",
          description: "Cursor fast mode",
          icon: "zap",
          choices: [
            { value: "false", label: "Off" },
            { value: "true", label: "Fast" },
          ],
        },
      ],
      providerOptions: { fast: "false" },
    });
  });

  it("routes saved boolean thinking values to the thinking selector when effort is also present", async () => {
    const set = vi.fn(async () => {});
    const outcome = await configureCursorOption(
      { target: "thinking", value: "false" },
      {
        sessionId: "sess-1",
        config: {
          read: async () => ({ thinking: "true", effort: "high" }),
          set,
        },
        request: async () => ({}),
        catalog: () => ({ models: [], modes: [] }),
        apply: async () => {},
      },
    );

    expect(outcome).toBe("handled");
    expect(set).toHaveBeenCalledWith("thinking", "false");
  });

  it("passes non-dual thinking changes through to default ACP handling", async () => {
    const set = vi.fn(async () => {});
    const outcome = await configureCursorOption(
      { target: "thinking", value: "high" },
      {
        sessionId: "sess-1",
        config: {
          read: async () => ({ thinking: "true", effort: "low" }),
          set,
        },
        request: async () => ({}),
        catalog: () => ({ models: [], modes: [] }),
        apply: async () => {},
      },
    );

    expect(outcome).toBe("pass");
    expect(set).not.toHaveBeenCalled();
  });
});

describe("cursor/ask_question", () => {
  it("maps single and comma-safe multi-select answers back to option IDs", async () => {
    let capturedRequest: Omit<ProviderPermissionRequest, "id"> | undefined;
    const { context } = makeRequestContext(async (request) => {
      capturedRequest = request;
      return {
        behavior: "allow",
        updatedInput: {
          answers: {
            "Question 1": "Use API",
            "Question 2": "Red,green, Blue",
          },
        },
      };
    });

    const reply = await askCursorQuestions(
      {
        title: "Setup",
        questions: [
          {
            id: "q-single",
            prompt: "How should we fetch?",
            allowMultiple: false,
            options: [
              { id: "opt-api", label: "Use API" },
              { id: "opt-cli", label: "Use CLI" },
            ],
          },
          {
            id: "q-multi",
            prompt: "Pick palettes",
            allowMultiple: true,
            options: [
              { id: "opt-rg", label: "Red, green" },
              { id: "opt-b", label: "Blue" },
              { id: "opt-y", label: "Yellow" },
            ],
          },
        ],
      },
      context,
    );

    expect(capturedRequest).toEqual({
      name: "AskQuestion",
      kind: "question",
      input: {
        questions: [
          {
            question: "How should we fetch?",
            header: "Question 1",
            options: [{ label: "Use API" }, { label: "Use CLI" }],
            multiSelect: false,
            allowOther: false,
          },
          {
            question: "Pick palettes",
            header: "Question 2",
            options: [{ label: "Red,green" }, { label: "Blue" }, { label: "Yellow" }],
            multiSelect: true,
            allowOther: false,
          },
        ],
      },
    });
    expect(reply).toEqual({
      outcome: {
        outcome: "answered",
        answers: [
          { questionId: "q-single", selectedOptionIds: ["opt-api"] },
          { questionId: "q-multi", selectedOptionIds: ["opt-rg", "opt-b"] },
        ],
      },
    });
  });

  it("returns cancelled outcome when denied or answered with no matching selections", async () => {
    const denied = makeRequestContext(async () => ({ behavior: "deny" }));
    await expect(
      askCursorQuestions(
        {
          questions: [{ id: "q1", prompt: "Continue?", options: [{ id: "yes", label: "Yes" }] }],
        },
        denied.context,
      ),
    ).resolves.toEqual({ outcome: { outcome: "cancelled" } });

    const empty = makeRequestContext(async () => ({
      behavior: "allow",
      updatedInput: { answers: {} },
    }));
    await expect(
      askCursorQuestions(
        {
          questions: [{ id: "q1", prompt: "Continue?", options: [{ id: "yes", label: "Yes" }] }],
        },
        empty.context,
      ),
    ).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("cursor/create_plan", () => {
  it("prompts plan approval, emits a resolved plan_approval row, and replies accepted", async () => {
    let capturedRequest: Omit<ProviderPermissionRequest, "id"> | undefined;
    const { context, emitted } = makeRequestContext(async (request) => {
      capturedRequest = request;
      return { behavior: "allow" };
    });

    const reply = await approveCursorPlan(
      {
        toolCallId: "plan-call-1",
        name: "Refactor auth",
        overview: "Short overview",
        plan: "# Refactor auth\n\n1. Split token validation",
      },
      context,
    );

    expect(capturedRequest).toMatchObject({
      name: "plan_approval",
      kind: "plan",
      title: "Refactor auth",
      input: { plan: "# Refactor auth\n\n1. Split token validation" },
      metadata: { planText: "# Refactor auth\n\n1. Split token validation" },
    });
    expect(reply).toEqual({ outcome: { outcome: "accepted" } });
    expect(emitted).toEqual([
      {
        type: "timeline",
        item: {
          type: "tool_call",
          id: "plan:plan-call-1",
          callId: "plan:plan-call-1",
          name: "plan_approval",
          status: "completed",
          detail: { type: "plan", text: "# Refactor auth\n\n1. Split token validation" },
          metadata: { approved: true },
          error: null,
        },
      },
    ]);
  });

  it("falls back to overview and replies nested cancelled outcome on dismiss or withdrawal", async () => {
    const dismissed = makeRequestContext(async () => ({
      behavior: "deny",
      selectedActionId: "dismiss",
    }));
    await expect(
      approveCursorPlan({ toolCallId: "p2", overview: "Overview text" }, dismissed.context),
    ).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(dismissed.emitted).toEqual([
      {
        type: "timeline",
        item: expect.objectContaining({
          id: "plan:p2",
          name: "plan_approval",
          status: "completed",
          metadata: { approved: false },
          detail: { type: "plan", text: "Overview text" },
        }),
      },
    ]);

    const withdrawn = makeRequestContext(async () => ({ behavior: "deny" }));
    await expect(
      approveCursorPlan({ toolCallId: "p3", plan: "Draft plan" }, withdrawn.context),
    ).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(withdrawn.emitted).toEqual([
      {
        type: "timeline",
        item: expect.objectContaining({
          id: "plan:p3",
          name: "plan_approval",
          status: "canceled",
        }),
      },
    ]);
  });
});

describe("informational Cursor extension requests", () => {
  it.each(["cursor/update_todos", "cursor/task", "cursor/generate_image"])(
    "acknowledges %s with an empty object instead of -32601",
    async (method) => {
      const { context } = makeRequestContext(async () => ({ behavior: "deny" }));
      await expect(
        cursorTransformer.request?.({ method, params: { any: "payload" } }, context),
      ).resolves.toEqual({ handled: true, result: {} });
    },
  );

  it("leaves unknown extension requests unhandled", async () => {
    const { context } = makeRequestContext(async () => ({ behavior: "deny" }));
    await expect(
      cursorTransformer.request?.({ method: "cursor/unknown", params: {} }, context),
    ).resolves.toEqual({ handled: false });
  });
});

describe("Cursor status and installation", () => {
  it("detects unified Grok Build CLI version banners", () => {
    expect(isUnifiedGrokVersion("grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]")).toBe(true);
    expect(isUnifiedGrokVersion("2026.10.01-e373342")).toBe(false);
  });

  it("mentions both legacy Cursor CLI and grok when unavailable", async () => {
    const status = await checkCursorStatus({ launch: undefined });
    expect(status.available).toBe(false);
    expect(status.diagnostic).toContain("Legacy Cursor CLI");
    expect(status.diagnostic).toContain("grok");

    const installation = await createCursorInstallation().inspect({
      launch: undefined,
      signal: AbortSignal.timeout(5_000),
    });
    expect(installation).toEqual({ status: "not_installed" });
  });

  it("reports legacy and unified Grok Build CLI binaries cleanly", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-cursor-status-"));
    try {
      const script = path.join(dir, "fake-cursor.cjs");
      await writeFile(script, "console.log(process.env.FAKE_VERSION);\n", "utf8");

      const legacy = await checkCursorStatus({
        launch: {
          command: process.execPath,
          args: [script, "acp"],
          env: { ...process.env, FAKE_VERSION: "2026.10.01-e373342" },
          resolved: true,
        },
      });
      expect(legacy).toEqual({ available: true, diagnostic: "Cursor CLI 2026.10.01-e373342" });

      const unified = await checkCursorStatus({
        launch: {
          command: process.execPath,
          args: [script, "acp"],
          env: {
            ...process.env,
            FAKE_VERSION: "grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]",
          },
          resolved: true,
        },
      });
      expect(unified.available).toBe(true);
      expect(unified.diagnostic).toContain("Grok Build CLI");

      const inspected = await createCursorInstallation().inspect({
        launch: {
          command: process.execPath,
          args: [script, "acp"],
          env: { ...process.env, FAKE_VERSION: "2026.10.01-e373342" },
          resolved: true,
        },
        signal: AbortSignal.timeout(5_000),
      });
      expect(inspected).toEqual({ status: "installed", version: "2026.10.01-e373342" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
