// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamItem } from "@/types/stream";
import { useStreamHistoryWindow } from "./use-stream-history-window";

function message(id: string, kind: "user_message" | "assistant_message"): StreamItem {
  return { id, kind, text: id, timestamp: new Date() };
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "__PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS");
});

describe("useStreamHistoryWindow", () => {
  it("mounts only the most recent 20 items by default", () => {
    const items = Array.from({ length: 11 }, (_, turn) => [
      message(`u${turn}`, "user_message"),
      message(`a${turn}`, "assistant_message"),
    ]).flat();

    const { result } = renderHook(() =>
      useStreamHistoryWindow({ items, loadRemoteOlder: vi.fn() }),
    );

    expect(result.current.start).toBe(2);
  });

  it("reveals loaded history before requesting an older daemon page", async () => {
    Object.defineProperty(globalThis, "__PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS", {
      value: 2,
      configurable: true,
    });
    const loadRemoteOlder = vi.fn(async () => true);
    const { result } = renderHook(() =>
      useStreamHistoryWindow({
        items: [
          message("u1", "user_message"),
          message("a1", "assistant_message"),
          message("u2", "user_message"),
          message("a2", "assistant_message"),
        ],
        loadRemoteOlder,
      }),
    );

    expect(result.current.start).toBe(2);
    await act(async () => result.current.loadOlder());
    expect(result.current.start).toBe(0);
    expect(loadRemoteOlder).not.toHaveBeenCalled();

    await act(async () => result.current.loadOlder());
    expect(loadRemoteOlder).toHaveBeenCalledOnce();
  });

  it("keeps its boundary at the same item when loaded history is prepended", () => {
    Object.defineProperty(globalThis, "__PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS", {
      value: 2,
      configurable: true,
    });
    const items = [
      message("u1", "user_message"),
      message("a1", "assistant_message"),
      message("u2", "user_message"),
      message("a2", "assistant_message"),
    ];
    const { result, rerender } = renderHook(
      ({ history }) => useStreamHistoryWindow({ items: history, loadRemoteOlder: vi.fn() }),
      { initialProps: { history: items } },
    );

    expect(result.current.start).toBe(2);
    rerender({
      history: [message("u0", "user_message"), message("a0", "assistant_message"), ...items],
    });
    expect(result.current.start).toBe(4);
  });

  it("keeps live appends inside the rendered window", () => {
    Object.defineProperty(globalThis, "__PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS", {
      value: 2,
      configurable: true,
    });
    const items = [
      message("u1", "user_message"),
      message("a1", "assistant_message"),
      message("u2", "user_message"),
      message("a2", "assistant_message"),
    ];
    const { result, rerender } = renderHook(
      ({ history }) => useStreamHistoryWindow({ items: history, loadRemoteOlder: vi.fn() }),
      { initialProps: { history: items } },
    );

    rerender({
      history: [...items, message("u3", "user_message"), message("a3", "assistant_message")],
    });
    expect(result.current.start).toBe(2);
  });

  it("restarts at a recent window when an item replacement removes the boundary", () => {
    Object.defineProperty(globalThis, "__PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS", {
      value: 2,
      configurable: true,
    });
    const { result, rerender } = renderHook(
      ({ history }) => useStreamHistoryWindow({ items: history, loadRemoteOlder: vi.fn() }),
      {
        initialProps: {
          history: [
            message("u1", "user_message"),
            message("a1", "assistant_message"),
            message("u2", "user_message"),
            message("a2", "assistant_message"),
          ],
        },
      },
    );

    rerender({
      history: [
        message("new-u1", "user_message"),
        message("new-a1", "assistant_message"),
        message("new-u2", "user_message"),
        message("new-a2", "assistant_message"),
        message("new-u3", "user_message"),
        message("new-a3", "assistant_message"),
      ],
    });
    expect(result.current.start).toBe(4);
  });

  it("does not claim to reveal a missing or already-visible item", () => {
    Object.defineProperty(globalThis, "__PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS", {
      value: 2,
      configurable: true,
    });
    const { result } = renderHook(() =>
      useStreamHistoryWindow({
        items: [
          message("u1", "user_message"),
          message("a1", "assistant_message"),
          message("u2", "user_message"),
          message("a2", "assistant_message"),
        ],
        loadRemoteOlder: vi.fn(),
      }),
    );

    expect(result.current.revealLoadedHistory("missing")).toBe(false);
    expect(result.current.revealLoadedHistory("u2")).toBe(false);
  });
});

describe("useStreamHistoryWindow with an initial tail slice", () => {
  // Fifteen turns: the mounted window starts at row 10, and the last four rows fill the slice.
  const chat = Array.from({ length: 15 }, (_, turn) => [
    message(`u${turn}`, "user_message"),
    message(`a${turn}`, "assistant_message"),
  ]).flat();
  const initialTailSlice = { targetHeight: 200, columnWidth: 390 };

  function renderWindow(items: StreamItem[], loadRemoteOlder = vi.fn(async () => true)) {
    const starts: number[] = [];
    const view = renderHook(
      ({ history }) => {
        const window = useStreamHistoryWindow({
          items: history,
          loadRemoteOlder,
          initialTailSlice,
        });
        starts.push(window.start);
        return window;
      },
      { initialProps: { history: items } },
    );
    return { ...view, starts, loadRemoteOlder };
  }

  it("opens on the slice and then expands to the mounted window", () => {
    const { result } = renderWindow(chat);
    expect(result.current.start).toBe(26);

    act(() => result.current.expandInitialTail?.());

    expect(result.current.start).toBe(10);
    expect(result.current.expandInitialTail).toBeNull();
  });

  it("owes no expansion to a chat that fits the slice", () => {
    const { result } = renderWindow(chat.slice(0, 2));

    expect(result.current.start).toBe(0);
    expect(result.current.expandInitialTail).toBeNull();
  });

  it("opens history that arrives after the list on the slice from its first commit", () => {
    const { result, rerender, starts } = renderWindow([]);
    starts.length = 0;

    rerender({ history: chat });

    expect(new Set(starts)).toEqual(new Set([26]));
    act(() => result.current.expandInitialTail?.());
    expect(result.current.start).toBe(10);
  });

  it("keeps both edges on the same rows when turns finish before the expansion", () => {
    const { result, rerender } = renderWindow(chat);

    rerender({
      history: [...chat, message("u15", "user_message"), message("a15", "assistant_message")],
    });
    expect(result.current.start).toBe(26);

    act(() => result.current.expandInitialTail?.());
    expect(result.current.start).toBe(10);
  });

  it("keeps the whole of a short chat mounted as it grows past the expansion", () => {
    const short = chat.slice(0, 16);
    const { result, rerender } = renderWindow(short);
    expect(result.current.start).toBe(12);

    act(() => result.current.expandInitialTail?.());
    rerender({ history: chat });

    expect(result.current.start).toBe(0);
  });

  it("reveals the rows above the slice from memory before asking the host", async () => {
    const { result, loadRemoteOlder } = renderWindow(chat);

    await act(async () => result.current.loadOlder());

    expect(result.current.start).toBeLessThanOrEqual(10);
    expect(result.current.expandInitialTail).toBeNull();
    expect(loadRemoteOlder).not.toHaveBeenCalled();
  });

  it("still owes the mounted window after revealing a message inside it", () => {
    const { result } = renderWindow(chat);

    act(() => {
      result.current.revealLoadedHistory("u11");
    });
    expect(result.current.start).toBe(22);

    act(() => result.current.expandInitialTail?.());
    expect(result.current.start).toBe(10);
  });

  it("drops the owed expansion when the rows are replaced", () => {
    const { result, rerender } = renderWindow(chat);

    rerender({ history: chat.map((item) => message(`new-${item.id}`, "user_message")) });

    expect(result.current.start).toBe(10);
    expect(result.current.expandInitialTail).toBeNull();
  });
});
