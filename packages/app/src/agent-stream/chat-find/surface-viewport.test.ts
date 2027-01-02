import { describe, expect, it } from "vitest";
import type { StreamItem } from "@/types/stream";
import type { StreamViewportHandle } from "../strategy";
import { ChatFindModel } from "./model";
import { createSurfaceViewport } from "./surface-viewport";
import { MessageFindSurfaces, type FindSurface } from "./surface/message-surfaces";
import { searchText } from "./surface/text";

/** A message as the chat draws it: each string is one surface, 100 points below the last. */
interface Message {
  seq: number;
  surfaces: string[];
  folded?: boolean;
}

interface Drawn {
  text: string;
  surface: FindSurface;
  detach(): void;
  reported: string;
}

/**
 * The model and the surface viewport over a chat that renders one frame at a time: rows mount for
 * the selected message, and surfaces report what changed, as the native renderer does.
 */
function chat(messages: Message[]) {
  const id = (message: Message) => `row-${message.seq}`;
  const surfaces = new MessageFindSurfaces();
  const visible = new Set(messages.filter((message) => !message.folded).map(id));
  const jumps: Array<{ messageId: string; region: unknown }> = [];
  let mounted: { id: string; drawn: Drawn[]; unmountRow(): void } | null = null;

  const unmount = () => {
    mounted?.unmountRow();
    mounted?.drawn.forEach((drawn) => drawn.detach());
    mounted = null;
  };
  const mount = (messageId: string) => {
    const message = messages.find((candidate) => id(candidate) === messageId)!;
    const drawn = message.surfaces.map((text, index) => {
      const surface = surfaces.createSurface({
        messageId,
        rowId: messageId,
        offset: () => index * 100,
      });
      return { text, surface, detach: surface.attach(), reported: "" };
    });
    mounted = { id: messageId, drawn, unmountRow: surfaces.mountRow(messageId) };
  };
  const paint = () => {
    const selected = model.getSnapshot().selectedItemId;
    if (mounted && mounted.id !== selected) unmount();
    if (!mounted && selected && visible.has(selected)) mount(selected);
    for (const drawn of mounted?.drawn ?? []) {
      const { findQuery, findActiveIndex = -1, onFindResult } = drawn.surface.getProps();
      if (findQuery === undefined) continue;
      const lines = [{ text: drawn.text, y: 2, height: 20 }];
      const report = searchText(drawn.text, findQuery, findActiveIndex, lines).report!;
      const payload = JSON.stringify(report);
      if (payload === drawn.reported) continue;
      drawn.reported = payload;
      onFindResult?.(report);
    }
  };

  const items: StreamItem[] = messages.map((message) => ({
    id: id(message),
    kind: "assistant_message",
    text: message.surfaces.join("\n"),
    timestamp: new Date(0),
    timelineCursor: { epoch: "epoch", seq: message.seq, anchorSeq: message.seq },
  }));
  const handle: StreamViewportHandle = {
    scrollToBottom() {},
    prepareForViewportChange() {},
    holdRow() {},
    collapseRow() {},
    scrollToMessage(messageId, options) {
      jumps.push({ messageId, region: options?.region?.() ?? null });
    },
  };
  const viewportRef = { current: handle };
  const model = new ChatFindModel({
    async search() {
      return {
        agentId: "agent",
        requestId: "request",
        epoch: "epoch",
        locations: messages.map((message) => ({ seq: message.seq, role: "assistant" as const })),
        nextCursor: null,
        error: null,
      };
    },
    async load() {},
    ...createSurfaceViewport({
      getBindings: () => ({
        viewportRef,
        visibleMessageIds: visible,
        revealLoadedMessage(messageId) {
          visible.add(messageId);
          return true;
        },
      }),
      surfaces,
      nextFrame: (callback) => {
        setImmediate(() => {
          paint();
          callback();
        });
      },
      now: () => performance.now(),
    }),
  });
  model.updateHistory("epoch", items, null);

  /** Runs an action and waits for the model to land on its result. */
  const settle = (action: () => void) =>
    new Promise<void>((resolve) => {
      const unsubscribe = model.subscribe(() => {
        if (model.getSnapshot().phase !== "ready") return;
        unsubscribe();
        resolve();
      });
      action();
    });
  const at = () => {
    const { selectedItemId, occurrence, count } = model.getSnapshot();
    const jump = jumps.at(-1)!;
    expect(jump.messageId).toBe(selectedItemId);
    return { selectedItemId, occurrence, count, region: jump.region };
  };
  const highlights = () =>
    (mounted?.drawn ?? []).map((drawn) => drawn.surface.getProps().findActiveIndex);
  return { model, settle, at, highlights, paint, visible, jumps };
}

const region = (rowId: string, top: number) => ({ rowId, top, height: 20 });

describe("chat find over message surfaces", () => {
  const messages: Message[] = [
    { seq: 1, surfaces: ["a target", "target and target"] },
    { seq: 2, surfaces: ["only the host's copy matched"] },
    { seq: 3, surfaces: ["the last target"], folded: true },
  ];

  it("steps through split surfaces and folded messages, wrapping both ways", async () => {
    const { model, settle, at, highlights, paint, visible } = chat(messages);
    model.open();
    await settle(() => model.setQuery("target"));
    paint();
    // Messages not yet drawn count as the host estimated them.
    expect(at()).toEqual({
      selectedItemId: "row-1",
      occurrence: 0,
      count: 5,
      region: region("row-1", 2),
    });
    expect(highlights()).toEqual([0, -1]);

    await settle(model.next);
    paint();
    expect(at()).toMatchObject({ occurrence: 1, region: region("row-1", 102) });
    expect(highlights()).toEqual([-1, 0]);
    await settle(model.next);
    paint();
    expect(highlights()).toEqual([-1, 1]);

    // The message with nothing rendered to match is dropped, and the folded one is opened.
    await settle(model.next);
    expect(at()).toEqual({
      selectedItemId: "row-3",
      occurrence: 3,
      count: 4,
      region: region("row-3", 2),
    });
    expect(visible.has("row-3")).toBe(true);

    await settle(model.next);
    expect(at()).toMatchObject({ selectedItemId: "row-1", occurrence: 0 });
    await settle(model.previous);
    expect(at()).toMatchObject({ selectedItemId: "row-3", occurrence: 3 });
    await settle(model.previous);
    expect(at()).toEqual({
      selectedItemId: "row-1",
      occurrence: 2,
      count: 4,
      region: region("row-1", 102),
    });
    model.close();
  });

  it("jumps again to the only occurrence when stepping wraps onto it", async () => {
    const { model, settle, at, highlights, paint, jumps } = chat([
      { seq: 1, surfaces: ["one target"] },
    ]);
    model.open();
    await settle(() => model.setQuery("target"));
    paint();
    expect(jumps).toHaveLength(1);
    await settle(model.next);
    expect(jumps).toHaveLength(2);
    expect(at()).toMatchObject({ occurrence: 0, count: 1, region: region("row-1", 2) });
    expect(highlights()).toEqual([0]);
    model.close();
  });

  it("reports no matches when no message draws one", async () => {
    const { model, settle } = chat([{ seq: 1, surfaces: ["nothing here"] }, messages[1]!]);
    model.open();
    await settle(() => model.setQuery("target"));
    expect(model.getSnapshot()).toMatchObject({ selectedItemId: null, count: 0 });
    model.close();
  });
});
