import { describe, expect, test } from "vitest";
import { PiRpcAgentClient } from "../../agent.js";
import { FakePi } from "../../test-utils/fake-pi.js";
import { createPiExtensionHost } from "../index.js";
import { piQuestionnaire, QUESTIONNAIRE_DIALOG_PREFIX } from "./index.js";
import { questionnaireRuntimeBridge } from "./runtime-bridge.js";

const questions = [
  {
    id: "goal",
    label: "Goal",
    prompt: "Same prompt",
    options: [{ label: "A, B" }, { label: "A, B", description: "Second option" }],
    multiSelect: false,
    allowOther: true,
  },
  {
    id: "scope",
    label: "Scope",
    prompt: "Same prompt",
    options: [{ label: "Code" }, { label: "Tests" }],
    multiSelect: true,
    allowOther: true,
  },
];
const dialog = (input: unknown = questions) => ({
  type: "extension_ui_request" as const,
  id: "questionnaire-1",
  method: "select" as const,
  title: QUESTIONNAIRE_DIALOG_PREFIX + JSON.stringify(input),
  options: ["Continue"],
});

function permission(input: unknown = questions) {
  const host = createPiExtensionHost(undefined, [piQuestionnaire]);
  const mapped = host.mapDialog(dialog(input), "pi");
  if (mapped?.type !== "permission") throw new Error("Expected questionnaire permission");
  return { host, request: mapped.request };
}

describe("Pi native questionnaire", () => {
  test("exposes all questions in one native form without conflating duplicate prompts or labels", () => {
    const { request } = permission();
    expect(request).toMatchObject({
      id: "questionnaire-1",
      provider: "pi",
      kind: "question",
      name: "Pi questionnaire",
      input: {
        questions: [
          {
            header: "Goal",
            question: "1. Same prompt",
            options: questions[0].options,
            multiSelect: false,
            allowOther: true,
          },
          {
            header: "Scope",
            question: "2. Same prompt",
            options: questions[1].options,
            multiSelect: true,
            allowOther: true,
          },
        ],
      },
    });
  });

  test("returns a single lossless submission using indices and separate custom text", () => {
    const { host, request } = permission();
    expect(
      host.respondToPermission(request, {
        behavior: "allow",
        updatedInput: {
          questionResponses: [
            { selectedOptions: [1], otherText: "" },
            { selectedOptions: [1, 0], otherText: "custom, with commas" },
          ],
        },
      }),
    ).toEqual({
      responses: [
        {
          id: "questionnaire-1",
          response: {
            value: JSON.stringify({
              status: "submitted",
              responses: [
                { selectedOptions: [1], otherText: "" },
                { selectedOptions: [0, 1], otherText: "custom, with commas" },
              ],
            }),
          },
        },
      ],
    });
  });

  test("dismiss cancels the entire questionnaire", () => {
    const { host, request } = permission();
    expect(host.respondToPermission(request, { behavior: "deny" })).toEqual({
      responses: [{ id: "questionnaire-1", response: { cancelled: true } }],
    });
  });

  test("older apps explicitly fall back instead of splitting ambiguous display strings", () => {
    const { host, request } = permission();
    expect(
      host.respondToPermission(request, {
        behavior: "allow",
        updatedInput: {
          answers: { "1. Same prompt": "A, B", "2. Same prompt": "Code, custom, text" },
        },
      }),
    ).toEqual({
      responses: [
        { id: "questionnaire-1", response: { value: JSON.stringify({ status: "unsupported" }) } },
      ],
    });
  });

  test("bare approval is not an answer", () => {
    const { host, request } = permission();
    expect(() => host.respondToPermission(request, { behavior: "allow" })).toThrow(/answers/);
    expect(() =>
      host.respondToPermission(request, { behavior: "allow", updatedInput: { answers: {} } }),
    ).toThrow(/answers/);
  });

  test.each(
    [
      [],
      [
        { selectedOptions: [2], otherText: "" },
        { selectedOptions: [0], otherText: "" },
      ],
      [
        { selectedOptions: [-1], otherText: "" },
        { selectedOptions: [0], otherText: "" },
      ],
      [
        { selectedOptions: [0.5], otherText: "" },
        { selectedOptions: [0], otherText: "" },
      ],
      [
        { selectedOptions: [0, 0], otherText: "" },
        { selectedOptions: [0], otherText: "" },
      ],
      [
        { selectedOptions: [0, 1], otherText: "" },
        { selectedOptions: [0], otherText: "" },
      ],
      [
        { selectedOptions: [0], otherText: "also custom" },
        { selectedOptions: [0], otherText: "" },
      ],
      [
        { selectedOptions: [], otherText: "   " },
        { selectedOptions: [0], otherText: "" },
      ],
    ].map((responses) => ({ responses })),
  )(
    "rejects invalid or incomplete submissions without consuming the request: $responses",
    ({ responses }) => {
      const { host, request } = permission();
      expect(() =>
        host.respondToPermission(request, {
          behavior: "allow",
          updatedInput: { questionResponses: responses },
        }),
      ).toThrow(/questionnaire/i);
    },
  );

  test("does not accept custom text when Other was disabled", () => {
    const { host, request } = permission([{ ...questions[0], allowOther: false }]);
    expect(() =>
      host.respondToPermission(request, {
        behavior: "allow",
        updatedInput: {
          questionResponses: [{ selectedOptions: [], otherText: "not allowed" }],
        },
      }),
    ).toThrow(/questionnaire/i);
  });

  test("leaves unrelated dialogs and permissions alone", () => {
    const host = createPiExtensionHost(undefined, [piQuestionnaire]);
    expect(host.mapDialog({ ...dialog(), title: "Pick one" }, "pi")).toBeUndefined();
    expect(
      host.respondToPermission(
        { id: "other", provider: "pi", name: "Other", kind: "question" },
        { behavior: "deny" },
      ),
    ).toBeUndefined();
  });

  test.each(
    [
      [],
      [{ ...questions[0], id: "" }],
      [questions[0], questions[0]],
      [{ ...questions[0], options: [], allowOther: false }],
    ].map((input) => ({ input })),
  )("rejects invalid native requests: $input", ({ input }) => {
    const host = createPiExtensionHost(undefined, [piQuestionnaire]);
    expect(host.mapDialog(dialog(input), "pi")).toEqual({
      type: "response",
      response: { cancelled: true },
    });
  });

  test("invalid answers stay pending in the real provider permission path, then a valid submission resolves once", async () => {
    const pi = new FakePi();
    const client = new PiRpcAgentClient({ runtime: pi });
    const session = await client.createSession({
      provider: "pi",
      cwd: "/tmp/paseo-native-questionnaire-test",
    });
    try {
      await session.startTurn("ask");
      const runtime = pi.latestSession();
      runtime.emit(dialog());
      expect(session.getPendingPermissions()).toHaveLength(1);
      await expect(
        session.respondToPermission("questionnaire-1", {
          behavior: "allow",
          updatedInput: { questionResponses: [] },
        }),
      ).rejects.toThrow(/questionnaire/i);
      expect(session.getPendingPermissions()).toHaveLength(1);
      expect(runtime.extensionUiResponses).toEqual([]);
      await session.respondToPermission("questionnaire-1", {
        behavior: "allow",
        updatedInput: {
          questionResponses: [
            { selectedOptions: [1], otherText: "" },
            { selectedOptions: [0, 1], otherText: "Docs" },
          ],
        },
      });
      expect(session.getPendingPermissions()).toEqual([]);
      expect(runtime.extensionUiResponses).toHaveLength(1);
    } finally {
      await session.close();
    }
  });
});

describe("Pi questionnaire runtime bridge", () => {
  test("advertises a versioned native collector only during its session", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const key = Symbol.for("@getpaseo/pi-questionnaire:v1");
    const globals = globalThis as unknown as Record<
      symbol,
      { version: number; collect: (...args: unknown[]) => Promise<unknown> }
    >;
    new Function("pi", questionnaireRuntimeBridge)({
      on: (name: string, handler: (...args: unknown[]) => void) => handlers.set(name, handler),
    });
    const controller = new AbortController();
    const calls: unknown[][] = [];
    try {
      handlers.get("session_start")?.();
      expect(globals[key].version).toBe(1);
      const response = await globals[key].collect(
        {
          ui: {
            select: async (...args: unknown[]) => {
              calls.push(args);
              return "result";
            },
          },
        },
        questions,
        controller.signal,
      );
      expect(response).toBe("result");
      expect(calls).toEqual([
        [
          QUESTIONNAIRE_DIALOG_PREFIX + JSON.stringify(questions),
          ["Continue"],
          { signal: controller.signal },
        ],
      ]);
      handlers.get("session_shutdown")?.();
      expect(Object.hasOwn(globals, key)).toBe(false);
    } finally {
      delete globals[key];
    }
  });
});
