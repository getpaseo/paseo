import { describe, expect, test } from "vitest";
import pino from "pino";
import { PiRpcAgentClient } from "../../agent.js";
import { FakePi } from "../../test-utils/fake-pi.js";
import { createPiExtensionHost } from "../index.js";
import { piAskUser } from "./index.js";

describe("pi-ask-user adapter", () => {
  test.each([{}, { allowFreeform: true }, { allowFreeform: true, allowComment: false }])(
    "accepts a custom response without an optional comment: %j",
    (args) => {
      const host = createPiExtensionHost(undefined, [piAskUser]);
      host.onToolStart({
        callId: "custom",
        toolName: "ask_user",
        args,
        status: "running",
        result: null,
      });
      const mapped = host.mapDialog(
        {
          type: "extension_ui_request",
          id: "choice",
          method: "select",
          title: "Pick one",
          options: ["A", "B", "✏️ Type custom response..."],
        },
        "pi",
      );
      if (mapped?.type !== "permission") throw new Error("Expected a question permission");
      expect(mapped.request.input?.questions).toEqual([
        {
          question: "Pick one",
          header: "Response",
          options: [{ label: "A" }, { label: "B" }],
          multiSelect: false,
          allowOther: true,
        },
      ]);
      expect(
        host.respondToPermission(mapped.request, {
          behavior: "allow",
          updatedInput: { answers: { Response: "自定义答案" } },
        }),
      ).toEqual({
        responses: [{ id: "choice", response: { value: "✏️ Type custom response..." } }],
      });
      expect(
        host.mapDialog(
          {
            type: "extension_ui_request",
            id: "text",
            method: "input",
            placeholder: "Type your answer...",
          },
          "pi",
        ),
      ).toEqual({ type: "response", response: { value: "自定义答案" } });
      host.onToolEnd({
        callId: "custom",
        toolName: "ask_user",
        args,
        status: "completed",
        result: null,
      });
      expect(
        host.mapDialog({ type: "extension_ui_request", id: "next", method: "input" }, "pi"),
      ).toBeUndefined();
    },
  );

  test("combines selection and comment, then answers the follow-up dialog", () => {
    const host = createPiExtensionHost();
    host.onToolStart({
      callId: "ask-1",
      toolName: "ask_user",
      args: { allowComment: true, allowFreeform: false },
      status: "running",
      result: null,
    });
    const mapped = host.mapDialog(
      {
        type: "extension_ui_request",
        id: "select-1",
        method: "select",
        title: "Pick one",
        options: ["A", "B"],
      },
      "pi",
    );
    expect(mapped?.type).toBe("permission");
    if (mapped?.type !== "permission") throw new Error("Expected a combined permission");
    expect(mapped.request.input?.questions).toHaveLength(2);
    expect(
      host.respondToPermission(mapped.request, {
        behavior: "allow",
        updatedInput: { answers: { Response: "B", Comment: "Looks good" } },
      }),
    ).toEqual({ responses: [{ id: "select-1", response: { value: "B" } }] });
    expect(
      host.mapDialog(
        {
          type: "extension_ui_request",
          id: "comment-1",
          method: "input",
          placeholder: "Optional comment (press Enter to skip)...",
        },
        "pi",
      ),
    ).toEqual({ type: "response", response: { value: "Looks good" } });
  });

  test("declines unrelated dialogs and cancels denied selection", () => {
    const host = createPiExtensionHost();
    expect(
      host.mapDialog(
        { type: "extension_ui_request", id: "other", method: "select", options: ["A"] },
        "pi",
      ),
    ).toBeUndefined();
    host.onToolStart({
      callId: "ask-2",
      toolName: "ask_user",
      args: { allowComment: true },
      status: "running",
      result: null,
    });
    const mapped = host.mapDialog(
      { type: "extension_ui_request", id: "select-2", method: "select", options: ["A"] },
      "pi",
    );
    if (mapped?.type !== "permission") throw new Error("Expected a combined permission");
    expect(host.respondToPermission(mapped.request, { behavior: "deny" })).toEqual({
      responses: [{ id: "select-2", response: { cancelled: true } }],
    });
  });

  test("honours selectedActionId on an allow and rejects unmatched or bare allow without cancelling", async () => {
    const pi = new FakePi();
    const client = new PiRpcAgentClient({ logger: pino({ level: "silent" }), runtime: pi });
    const session = await client.createSession({
      provider: "pi",
      cwd: "/tmp/paseo-pi-ask-user-test",
    });
    const runtime = pi.latestSession();

    await session.startTurn("ask");
    runtime.emit({
      type: "tool_execution_start",
      toolCallId: "ask-3",
      toolName: "ask_user",
      args: { allowComment: true, allowFreeform: false },
    });
    runtime.emit({
      type: "extension_ui_request",
      id: "select-3",
      method: "select",
      title: "Pick one",
      options: ["Yes", "No"],
    });

    await expect(
      session.respondToPermission("select-3", { behavior: "allow", selectedActionId: "Sure" }),
    ).rejects.toThrow(/"Yes", "No"/);
    await expect(session.respondToPermission("select-3", { behavior: "allow" })).rejects.toThrow(
      /must name the option/,
    );
    expect(runtime.extensionUiResponses).toEqual([]);
    expect(session.getPendingPermissions()).toHaveLength(1);

    await session.respondToPermission("select-3", { behavior: "allow", selectedActionId: "Yes" });
    expect(runtime.extensionUiResponses).toEqual([{ id: "select-3", response: { value: "Yes" } }]);
    expect(session.getPendingPermissions()).toEqual([]);

    runtime.emit({
      type: "extension_ui_request",
      id: "comment-3",
      method: "input",
      placeholder: "Optional comment (press Enter to skip)...",
    });
    expect(runtime.extensionUiResponses).toEqual([
      { id: "select-3", response: { value: "Yes" } },
      { id: "comment-3", response: { value: "" } },
    ]);
    await session.close();
  });
});
