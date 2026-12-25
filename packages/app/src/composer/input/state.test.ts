import { DEFAULT_DICTATION_WRAP } from "@getpaseo/protocol/speech/rpc-schemas";
import { describe, expect, it, vi } from "vitest";
import {
  applyDictationTranscript,
  computeCanStartDictation,
  type MessageInputEnterContext,
  type MessageInputKeyboardActionKind,
  resolveActiveSendBehavior,
  resolveComposerSubmitBehavior,
  resolveComposerSurfacePresentation,
  resolveComposerSurfaceText,
  resolveGlyphRailOffset,
  resolvePromptResetKey,
  shouldResetPromptInput,
  resolveMessageInputEnterAction,
  resolveRetainedSelection,
  resolveShouldSubmitOnEnter,
  resolveAlternateSendAction,
  runAlternateSendAction,
  runDefaultSendAction,
  runMessageInputKeyboardAction,
  stopRealtimeVoice,
} from "./state";

const connected = { isConnected: true } as never;
const disconnected = { isConnected: false } as never;

function createDictationKeyboard({
  startsRecording,
  emptyResult = false,
}: {
  startsRecording: boolean;
  emptyResult?: boolean;
}) {
  let isRecording = false;
  const actions: string[] = [];

  return {
    actions,
    press: (action: MessageInputKeyboardActionKind) =>
      runMessageInputKeyboardAction(action, {
        discardEmptyResult: emptyResult
          ? () => {
              actions.push("discard");
            }
          : null,
        focusInput: () => undefined,
        isDictationRecording: () => isRecording,
        markTranscriptForSend: () => actions.push("send transcript"),
        startDictation: () => {
          actions.push("start");
          isRecording = startsRecording;
        },
        confirmDictation: () => {
          actions.push("confirm");
          isRecording = false;
        },
        cancelDictation: () => undefined,
        toggleRealtimeVoice: () => {
          actions.push("voice");
        },
        isRealtimeVoiceActive: false,
        toggleRealtimeVoiceMute: () => undefined,
      }),
  };
}

describe("composer surface presentation", () => {
  it("shows only the input when no voice overlay is active", () => {
    expect(resolveComposerSurfacePresentation(false)).toEqual({
      input: { opacity: 1, pointerEvents: "auto" },
      overlay: { opacity: 0, pointerEvents: "none" },
    });
  });

  it("shows only the voice overlay while voice UI is active", () => {
    expect(resolveComposerSurfacePresentation(true)).toEqual({
      input: { opacity: 0, pointerEvents: "none" },
      overlay: { opacity: 1, pointerEvents: "auto" },
    });
  });
});

describe("computeCanStartDictation", () => {
  it("returns false when socket is disconnected", () => {
    expect(
      computeCanStartDictation({
        client: disconnected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when isReadyForDictation is explicitly false", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: false,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns true when connected and ready", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(true);
  });

  it("falls back to socket connected state when isReadyForDictation is undefined", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: undefined,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(true);

    expect(
      computeCanStartDictation({
        client: disconnected,
        isReadyForDictation: undefined,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when the input is disabled", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: true,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when a dictation unavailable message is present", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: "Microphone unavailable",
      }),
    ).toBe(false);
  });

  it("returns false when client is null", () => {
    expect(
      computeCanStartDictation({
        client: null,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });
});

describe("dictation keyboard behavior", () => {
  it("keeps voice and recording shortcuts from replacing an empty result", () => {
    const keyboard = createDictationKeyboard({ startsRecording: true, emptyResult: true });
    expect(keyboard.press("voice-toggle")).toBe(true);
    expect(keyboard.press("dictation-toggle")).toBe(true);
    expect(keyboard.press("dictation-confirm")).toBe(false);
    expect(keyboard.actions).toEqual([]);
    expect(keyboard.press("dictation-cancel")).toBe(true);
    expect(keyboard.actions).toEqual(["discard"]);
  });

  it("starts dictation again after the previous dictation finishes", () => {
    const keyboard = createDictationKeyboard({ startsRecording: true });

    keyboard.press("dictation-toggle");
    keyboard.press("dictation-toggle");
    keyboard.press("dictation-toggle");

    expect(keyboard.actions).toEqual(["start", "send transcript", "confirm", "start"]);
  });

  it("can retry when starting dictation does not enter the recording state", () => {
    const keyboard = createDictationKeyboard({ startsRecording: false });

    keyboard.press("dictation-toggle");
    keyboard.press("dictation-toggle");

    expect(keyboard.actions).toEqual(["start", "start"]);
  });
});

describe("dictation transcript behavior", () => {
  const secondBlock = "```speech-to-text\nsecond\n```";
  const firstBlock = "```speech-to-text\nfirst\n```";

  it.each([false, true])(
    "keeps a blocked transcript in the draft (running: %s)",
    (isAgentRunning) => {
      const actions = dictate("first", {
        value: "typed context",
        autoSend: true,
        isSubmitDisabled: true,
        defaultSendBehavior: "queue",
        isAgentRunning,
        onQueue: () => {
          throw new Error("Cannot queue while blocked");
        },
      });
      expect(actions).toEqual(["replace:typed context\n" + firstBlock + "\n"]);
    },
  );

  function dictate(
    text: string,
    overrides: Partial<Parameters<typeof applyDictationTranscript>[1]> = {},
  ) {
    const actions: string[] = [];
    applyDictationTranscript(text, {
      value: "",
      defaultSendBehavior: "interrupt",
      isAgentRunning: false,
      onQueue: undefined,
      replaceText: (draft) => actions.push(`replace:${draft}`),
      onSubmit: (payload) => actions.push(`submit:${payload.text}`),
      attachments: [],
      cwd: "/repo",
      isSubmitDisabled: false,
      autoSend: false,
      ...overrides,
    });
    return actions;
  }

  it.each(["", "typed context", "typed context\n"])(
    "starts a default block on its own line after %j, even if the daemon omits wrap",
    (value) => {
      const before = value ? "typed context\n" : "";
      expect(dictate("first", { value })).toEqual([`replace:${before}${firstBlock}\n`]);
    },
  );

  it("merges consecutive transcriptions when only whitespace follows the block", () => {
    expect(dictate("second", { value: `typed\n${firstBlock}\n  \t` })).toEqual([
      "replace:typed\n```speech-to-text\nfirst second\n```\n",
    ]);
  });

  it("starts a separate block when merging is disabled", () => {
    expect(
      dictate("second", {
        value: `${firstBlock}\n`,
        wrap: { ...DEFAULT_DICTATION_WRAP, mergeConsecutive: false },
      }),
    ).toEqual([`replace:${firstBlock}\n${secondBlock}\n`]);
  });

  it("starts a separate block after intervening typed text", () => {
    const value = `${firstBlock}\ntyped text\n`;
    expect(dictate("second", { value })).toEqual([`replace:${value}${secondBlock}\n`]);
  });

  it("starts a separate block after an independently typed fence", () => {
    const typedFence = "```js\nconst x = 1\n```";
    const value = `${firstBlock}\n${typedFence}\n`;
    expect(dictate("second", { value })).toEqual([`replace:${value}${secondBlock}\n`]);
  });

  it("uses the same block for auto-send without sending the editing newline", () => {
    expect(dictate("first", { value: "typed context", autoSend: true })).toEqual([
      `replace:typed context\n${firstBlock}\n`,
      `submit:typed context\n${firstBlock}`,
    ]);
  });

  it("queues wrapped text without the editing newline", () => {
    const queued: string[] = [];
    const actions = dictate("first", {
      autoSend: true,
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      onQueue: (payload) => queued.push(payload.text),
    });
    expect(queued).toEqual([firstBlock]);
    expect(actions).toEqual([`replace:${firstBlock}\n`, "replace:"]);
  });

  it("grows backtick fences to accommodate both transcriptions", () => {
    const value = "````speech-to-text\nfirst with ```\n````\n";
    expect(dictate("first with ```")).toEqual([`replace:${value}`]);
    expect(dictate("second with ````", { value })).toEqual([
      "replace:`````speech-to-text\nfirst with ``` second with ````\n`````\n",
    ]);
  });

  it("grows tilde fences for a custom info string", () => {
    const wrap = { ...DEFAULT_DICTATION_WRAP, prefix: "~~~spoken\n", suffix: "\n~~~" };
    expect(dictate("first ~~~~ line", { wrap })).toEqual([
      "replace:~~~~~spoken\nfirst ~~~~ line\n~~~~~\n",
    ]);
  });

  it("inserts and merges literal custom markers with their whitespace", () => {
    const wrap = { ...DEFAULT_DICTATION_WRAP, prefix: "<dictation> ", suffix: " </dictation> " };
    const value = "typed\n<dictation> first </dictation> \n";
    expect(dictate("first", { value: "typed", wrap })).toEqual([`replace:${value}`]);
    expect(dictate("second", { value, wrap })).toEqual([
      "replace:typed\n<dictation> first second </dictation> \n",
    ]);
  });

  it("preserves the plain-text insertion and auto-send behavior when wrapping is off", () => {
    const wrap = { ...DEFAULT_DICTATION_WRAP, enabled: false };
    expect(dictate("first", { value: "typed", wrap, autoSend: true })).toEqual([
      "replace:typed first",
      "submit:typed first",
    ]);
    expect(dictate("first", { value: "typed\n", wrap })).toEqual(["replace:typed\nfirst"]);
  });
});

describe("composer send behavior", () => {
  it("sends immediately when queue mode cannot advance past a permission", () => {
    expect(resolveActiveSendBehavior("queue", true, true)).toBe("interrupt");
    expect(resolveActiveSendBehavior("queue", false, true)).toBe("queue");
    expect(resolveActiveSendBehavior("steer", true, true)).toBe("steer");
  });

  it("steers instead of queueing on a host without a message queue, keeping the turn", () => {
    expect(resolveActiveSendBehavior("queue", false, false)).toBe("steer");
    expect(resolveActiveSendBehavior("queue", true, false)).toBe("interrupt");
    expect(resolveActiveSendBehavior("steer", false, false)).toBe("steer");
    expect(resolveActiveSendBehavior("interrupt", false, false)).toBe("interrupt");
  });

  function actions() {
    const calls: string[] = [];
    return {
      calls,
      handleSendMessage: () => calls.push("send"),
      handleQueueMessage: () => calls.push("queue"),
      onQueue: () => undefined,
    };
  }

  it("uses Enter to interrupt and Mod+Enter to queue when interrupt is selected", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "interrupt",
      isAgentRunning: true,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "interrupt",
      isAgentRunning: true,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["send"]);
    expect(alternateAction.calls).toEqual(["queue"]);
  });

  it("uses Enter to steer and Mod+Enter to queue when steer is selected", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "steer",
      isAgentRunning: true,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "steer",
      isAgentRunning: true,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["send"]);
    expect(alternateAction.calls).toEqual(["queue"]);
  });

  it("uses Enter to queue and Mod+Enter to submit when queue is selected", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["queue"]);
    expect(alternateAction.calls).toEqual(["send"]);
  });

  it("sends with the alternate action while no turn is running", () => {
    for (const defaultSendBehavior of ["steer", "interrupt", "queue"] as const) {
      const alternateAction = actions();
      runAlternateSendAction({
        defaultSendBehavior,
        isAgentRunning: false,
        onQueue: alternateAction.onQueue,
        handleSendMessage: alternateAction.handleSendMessage,
        handleQueueMessage: alternateAction.handleQueueMessage,
      });
      expect(alternateAction.calls).toEqual(["send"]);
    }
  });

  it("offers an alternate action only while a turn runs and the composer can queue", () => {
    const onQueue = () => undefined;
    expect(
      resolveAlternateSendAction({ defaultSendBehavior: "steer", isAgentRunning: true, onQueue }),
    ).toBe("queue");
    expect(
      resolveAlternateSendAction({
        defaultSendBehavior: "interrupt",
        isAgentRunning: true,
        onQueue,
      }),
    ).toBe("queue");
    expect(
      resolveAlternateSendAction({ defaultSendBehavior: "queue", isAgentRunning: true, onQueue }),
    ).toBe("send");
    expect(
      resolveAlternateSendAction({ defaultSendBehavior: "steer", isAgentRunning: false, onQueue }),
    ).toBeNull();
    expect(
      resolveAlternateSendAction({
        defaultSendBehavior: "queue",
        isAgentRunning: true,
        onQueue: undefined,
      }),
    ).toBeNull();
  });
});

describe("resolveMessageInputEnterAction", () => {
  function enterContext(
    overrides: Partial<MessageInputEnterContext> = {},
  ): MessageInputEnterContext {
    return {
      submitOnEnter: true,
      sendShortcut: "enter",
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      isAgentRunning: false,
      onQueue: () => undefined,
      ...overrides,
    };
  }

  it("returns null for plain, Shift, and modifier Enter when submit on enter is disabled", () => {
    expect(resolveMessageInputEnterAction(enterContext({ submitOnEnter: false }))).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ submitOnEnter: false, shiftKey: true })),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ submitOnEnter: false, metaKey: true })),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ submitOnEnter: false, ctrlKey: true })),
    ).toBeNull();
  });

  it("still returns null when modifier Enter sends and submit on enter is disabled", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", submitOnEnter: false, metaKey: true }),
      ),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", submitOnEnter: false }),
      ),
    ).toBeNull();
  });

  it("sends on plain Enter when Enter sends", () => {
    expect(resolveMessageInputEnterAction(enterContext())).toBe("default-send");
  });

  it("returns null for Shift+Enter when Enter sends", () => {
    expect(resolveMessageInputEnterAction(enterContext({ shiftKey: true }))).toBeNull();
  });

  it("returns null for Shift+Cmd+Enter and Shift+Ctrl+Enter so Shift keeps its newline", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ shiftKey: true, metaKey: true, isAgentRunning: true }),
      ),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(
        enterContext({ shiftKey: true, ctrlKey: true, isAgentRunning: true }),
      ),
    ).toBeNull();
  });

  it("sends on Cmd+Enter and Ctrl+Enter while idle even with a queue handler", () => {
    expect(resolveMessageInputEnterAction(enterContext({ metaKey: true }))).toBe("default-send");
    expect(resolveMessageInputEnterAction(enterContext({ ctrlKey: true }))).toBe("default-send");
  });

  it("queues on Cmd+Enter and Ctrl+Enter while the agent is running with a queue handler", () => {
    expect(
      resolveMessageInputEnterAction(enterContext({ metaKey: true, isAgentRunning: true })),
    ).toBe("alternate-send");
    expect(
      resolveMessageInputEnterAction(enterContext({ ctrlKey: true, isAgentRunning: true })),
    ).toBe("alternate-send");
  });

  it("sends on Cmd+Enter and Ctrl+Enter while running when no queue handler exists", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ metaKey: true, isAgentRunning: true, onQueue: undefined }),
      ),
    ).toBe("default-send");
    expect(
      resolveMessageInputEnterAction(
        enterContext({ ctrlKey: true, isAgentRunning: true, onQueue: undefined }),
      ),
    ).toBe("default-send");
  });

  it("returns null for plain and Shift+Enter when modifier Enter sends", () => {
    expect(resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter" }))).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter", shiftKey: true })),
    ).toBeNull();
  });

  it("returns null for Shift+Cmd+Enter and Shift+Ctrl+Enter when modifier Enter sends", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", shiftKey: true, metaKey: true }),
      ),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", shiftKey: true, ctrlKey: true }),
      ),
    ).toBeNull();
  });

  it("sends on Cmd+Enter and Ctrl+Enter while idle when modifier Enter sends", () => {
    expect(
      resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter", metaKey: true })),
    ).toBe("default-send");
    expect(
      resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter", ctrlKey: true })),
    ).toBe("default-send");
  });

  it("uses the default action on modifier Enter while running when modifier Enter sends", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", metaKey: true, isAgentRunning: true }),
      ),
    ).toBe("default-send");
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", ctrlKey: true, isAgentRunning: true }),
      ),
    ).toBe("default-send");
  });

  describe("composed with the send actions", () => {
    function actions() {
      const calls: string[] = [];
      return {
        calls,
        handleSendMessage: () => calls.push("send"),
        handleQueueMessage: () => calls.push("queue"),
        onQueue: () => undefined,
      };
    }

    function resolveCommandEnterToSendModifierEnter() {
      return resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", metaKey: true, isAgentRunning: true }),
      );
    }

    it("queues through the default send action when queue behavior is selected and the agent is running", () => {
      const sendAction = actions();

      expect(resolveCommandEnterToSendModifierEnter()).toBe("default-send");

      runDefaultSendAction({
        defaultSendBehavior: "queue",
        isAgentRunning: true,
        onQueue: sendAction.onQueue,
        handleSendMessage: sendAction.handleSendMessage,
        handleQueueMessage: sendAction.handleQueueMessage,
      });

      expect(sendAction.calls).toEqual(["queue"]);
    });

    it("sends through the default send action when queue behavior is selected and the agent is idle", () => {
      const sendAction = actions();

      expect(
        resolveMessageInputEnterAction(
          enterContext({ sendShortcut: "mod-enter", metaKey: true, isAgentRunning: false }),
        ),
      ).toBe("default-send");

      runDefaultSendAction({
        defaultSendBehavior: "queue",
        isAgentRunning: false,
        onQueue: sendAction.onQueue,
        handleSendMessage: sendAction.handleSendMessage,
        handleQueueMessage: sendAction.handleQueueMessage,
      });

      expect(sendAction.calls).toEqual(["send"]);
    });

    it.each([{ defaultSendBehavior: "steer" }, { defaultSendBehavior: "interrupt" }] as const)(
      "sends through the default send action when $defaultSendBehavior behavior is selected and the agent is running",
      ({ defaultSendBehavior }) => {
        const sendAction = actions();

        expect(resolveCommandEnterToSendModifierEnter()).toBe("default-send");

        runDefaultSendAction({
          defaultSendBehavior,
          isAgentRunning: true,
          onQueue: sendAction.onQueue,
          handleSendMessage: sendAction.handleSendMessage,
          handleQueueMessage: sendAction.handleQueueMessage,
        });

        expect(sendAction.calls).toEqual(["send"]);
      },
    );
  });
});

describe("stopRealtimeVoice", () => {
  it("keeps voice mode active when the running agent refuses cancellation", async () => {
    const cancellationError = new Error("active run cancellation was not acknowledged");
    const cancelAgent = vi.fn().mockRejectedValue(cancellationError);
    const stopVoice = vi.fn().mockResolvedValue(undefined);

    await expect(
      stopRealtimeVoice({
        voice: { stopVoice },
        isRealtimeVoiceForCurrentAgent: true,
        isAgentRunning: true,
        client: { cancelAgent },
        voiceAgentId: "agent-1",
      }),
    ).rejects.toBe(cancellationError);

    expect(stopVoice).not.toHaveBeenCalled();
  });

  it("stops voice mode after the running agent acknowledges cancellation", async () => {
    const calls: string[] = [];

    await stopRealtimeVoice({
      voice: {
        stopVoice: async () => {
          calls.push("stop voice");
        },
      },
      isRealtimeVoiceForCurrentAgent: true,
      isAgentRunning: true,
      client: {
        cancelAgent: async () => {
          calls.push("cancel agent");
        },
      },
      voiceAgentId: "agent-1",
    });

    expect(calls).toEqual(["cancel agent", "stop voice"]);
  });
});

describe("composer surface text", () => {
  it("measures a new nonempty replacement before it reaches the editing handle", () => {
    const replacement = {
      kind: "replace" as const,
      key: "draft:2",
      documentKey: "draft",
      text: "First\nSecond\nThird",
    };
    expect(resolveComposerSurfaceText("Short draft", replacement, "draft:1")).toBe(
      replacement.text,
    );
  });

  it("keeps live typing once the replacement is applied", () => {
    const replacement = {
      kind: "replace" as const,
      key: "draft:2",
      documentKey: "draft",
      text: "First\nSecond\nThird",
    };
    expect(resolveComposerSurfaceText("Edited live draft", replacement, "draft:2")).toBe(
      "Edited live draft",
    );
  });

  it("keeps the live buffer when the initial publication is already applied", () => {
    const replacement = {
      kind: "initial" as const,
      key: "draft:0",
      documentKey: "draft",
      text: "Stale publication",
    };
    expect(resolveComposerSurfaceText("Live edited draft", replacement, "draft:0")).toBe(
      "Live edited draft",
    );
  });
});

describe("prompt reset key", () => {
  it("reloads the editor, dropping its undo history, when a draft loads", () => {
    const hydrated = {
      kind: "hydrated" as const,
      key: "agent:1",
      documentKey: "agent",
      text: "Saved draft",
    };
    expect(resolvePromptResetKey("agent:0", hydrated)).toBe("agent:1");
  });

  it("keeps undo history when the composer rewrites the text being edited", () => {
    const replaced = {
      kind: "replace" as const,
      key: "agent:2",
      documentKey: "agent",
      text: "Rewritten",
    };
    expect(resolvePromptResetKey("agent:1", replaced)).toBe("agent:1");
  });
});

describe("retained selection", () => {
  it("keeps a caret that fits and clamps one that no longer does", () => {
    expect(resolveRetainedSelection({ start: 4, end: 17 }, 40)).toEqual({ start: 4, end: 17 });
    expect(resolveRetainedSelection({ start: 4, end: 17 }, 10)).toEqual({ start: 4, end: 10 });
    expect(resolveRetainedSelection({ start: 12, end: 17 }, 10)).toEqual({ start: 10, end: 10 });
    expect(resolveRetainedSelection({ start: -1, end: 3 }, 10)).toEqual({ start: 0, end: 3 });
  });
});

describe("fullscreen glyph rail", () => {
  it.each([
    { controlSize: 28, glyphIconSize: 16 },
    { controlSize: 44, glyphIconSize: 20 },
  ])("puts the visible fullscreen edge on the text rail ($controlSize)", (geometry) => {
    const offset = resolveGlyphRailOffset(geometry);
    // Maximize2 and Minimize2 reach x21 in a 24-unit viewBox, with a 2-unit stroke.
    const inkInset =
      (geometry.controlSize - geometry.glyphIconSize) / 2 + (geometry.glyphIconSize * 2) / 24;
    expect(offset + inkInset).toBeCloseTo(0);
  });
});

describe("resolveComposerSubmitBehavior", () => {
  it("sets submitBehavior to submit only on non-web desktop when Enter sends", () => {
    expect(resolveComposerSubmitBehavior(true, "enter", false)).toBe("submit");
    expect(resolveComposerSubmitBehavior(true, "enter", true)).toBeUndefined();
    expect(resolveComposerSubmitBehavior(true, "mod-enter", false)).toBeUndefined();
    expect(resolveComposerSubmitBehavior(false, "enter", false)).toBeUndefined();
  });
});

describe("resolveShouldSubmitOnEnter", () => {
  it("enables Enter-to-send for desktop web and GPUI when a hardware keyboard is present", () => {
    expect(
      resolveShouldSubmitOnEnter({
        supportsConfigurableComposerSendKeys: true,
        hasHardwareKeyboard: true,
        isElectron: false,
      }),
    ).toBe(true);
  });

  it("enables Enter-to-send for Electron even when pointer/hardware presence reports false", () => {
    expect(
      resolveShouldSubmitOnEnter({
        supportsConfigurableComposerSendKeys: true,
        hasHardwareKeyboard: false,
        isElectron: true,
      }),
    ).toBe(true);
  });

  it("keeps Enter as newline on touch-only web without a hardware keyboard", () => {
    expect(
      resolveShouldSubmitOnEnter({
        supportsConfigurableComposerSendKeys: true,
        hasHardwareKeyboard: false,
        isElectron: false,
      }),
    ).toBe(false);
  });

  it("disables configurable Enter-to-send on native iOS/Android regardless of width or keyboard", () => {
    expect(
      resolveShouldSubmitOnEnter({
        supportsConfigurableComposerSendKeys: false,
        hasHardwareKeyboard: true,
        isElectron: false,
      }),
    ).toBe(false);
    expect(
      resolveShouldSubmitOnEnter({
        supportsConfigurableComposerSendKeys: false,
        hasHardwareKeyboard: false,
        isElectron: false,
      }),
    ).toBe(false);
  });
});

describe("resetting the prompt input", () => {
  const empty = { kind: "hydrated", text: "", key: "a:1", documentKey: "a" } as const;

  it("keeps the freshly mounted empty native input when hydration confirms it", () => {
    expect(shouldResetPromptInput("", empty, true)).toBe(false);
    expect(shouldResetPromptInput("", empty, false)).toBe(true);
  });

  it("resets prior sizing when hydration clears text or the user explicitly clears", () => {
    expect(shouldResetPromptInput("two\nlines", empty, true)).toBe(true);
    expect(shouldResetPromptInput("", { ...empty, kind: "replace" }, true)).toBe(true);
    expect(shouldResetPromptInput("old", { ...empty, kind: "initial" }, true)).toBe(false);
    expect(shouldResetPromptInput("old", { ...empty, text: "loaded" }, true)).toBe(false);
  });
});
