import { createContext, Script } from "node:vm";
import { describe, expect, test } from "vitest";

import type { CdpCommandSender } from "./cdp-session-queue.js";
import { bindFrameOwners, locateFrames, type FrameHost } from "./frame-sessions.js";
import {
  FRAME_OWNER_FUNCTIONS,
  FRAME_OWNERS_KEY,
  type ChildFrame,
  type FrameDebugSession,
  type FrameExecutionContext,
} from "./frames.js";

/** A frame's main world: the nonces scripts add to it and remove from it. */
class FakeWorld {
  public readonly nonces = new Set<string>();
  public rejectsScripts = false;

  public async executeJavaScript(code: string): Promise<unknown> {
    if (this.rejectsScripts) {
      throw new Error("frame is gone");
    }
    const match = code.match(/nonces\.(add|delete)\("([^"]+)"\)/);
    if (!match) {
      throw new Error(`unexpected script: ${code}`);
    }
    if (match[1] === "add") this.nonces.add(match[2]);
    else this.nonces.delete(match[2]);
    return true;
  }
}

class FakeChildFrame extends FakeWorld implements ChildFrame {
  public constructor(
    public readonly id: number,
    public readonly parentId: number | null,
    public readonly isOutOfProcess = false,
  ) {
    super();
  }
}

/**
 * A CDP session: each listed context is the main world of one fake frame. `owners` maps a CDP
 * frame id to the backend node id of its <iframe> in this session's documents.
 */
class FakeSession implements FrameDebugSession {
  public readonly commands: Array<[string, Record<string, unknown> | undefined]> = [];
  public readonly destroyedContexts = new Set<number>();
  public readonly unknownFrames = new Set<string>();
  public readonly send: CdpCommandSender;
  public readonly contexts: FrameExecutionContext[];

  public constructor(
    private readonly worlds: Array<{ id: number; frameId: string; world: FakeWorld }>,
    private readonly owners: Record<string, number> = {},
  ) {
    this.contexts = worlds.map(({ id, frameId }) => ({ id, frameId }));
    this.send = async (command, params) => {
      this.commands.push([command, params]);
      return this.answer(command, params ?? {});
    };
  }

  private answer(command: string, params: Record<string, unknown>): unknown {
    if (command === "Runtime.evaluate") {
      if (this.destroyedContexts.has(Number(params.contextId))) {
        throw new Error("Cannot find context with specified id");
      }
      const world = this.worlds.find((entry) => entry.id === params.contextId)?.world;
      return { result: { value: [...(world?.nonces ?? [])] } };
    }
    if (command === "DOM.getFrameOwner") {
      const frameId = String(params.frameId);
      if (this.unknownFrames.has(frameId) || !(frameId in this.owners)) {
        throw new Error("Frame with the given id does not belong to the target.");
      }
      return { backendNodeId: this.owners[frameId] };
    }
    if (command === "DOM.resolveNode") {
      return { object: { objectId: `node-${String(params.backendNodeId)}` } };
    }
    return {};
  }

  public sent(command: string): Array<Record<string, unknown> | undefined> {
    return this.commands.filter(([name]) => name === command).map(([, params]) => params);
  }
}

function hostOf(page: FakeWorld, children: FakeChildFrame[], sessions: FakeSession[]): FrameHost {
  return {
    executeJavaScript: (code) => page.executeJavaScript(code),
    getChildFrames: () => children,
    withFrameDebugSessions: (task) => task(sessions),
  };
}

describe("locateFrames", () => {
  test("pairs each frame with the session and context that hold its nonce, then removes it", async () => {
    const page = new FakeWorld();
    const sameProcess = new FakeChildFrame(7, null);
    const outOfProcess = new FakeChildFrame(8, null, true);
    const pageSession = new FakeSession([
      { id: 1, frameId: "MAIN", world: page },
      { id: 2, frameId: "SAME", world: sameProcess },
    ]);
    const frameSession = new FakeSession([{ id: 1, frameId: "OOPIF", world: outOfProcess }]);

    const located = await locateFrames(
      [pageSession, frameSession],
      [
        { key: null, frame: page },
        { key: 7, frame: sameProcess },
        { key: 8, frame: outOfProcess },
      ],
    );

    expect(located.get(null)).toMatchObject({ contextId: 1, cdpFrameId: "MAIN" });
    expect(located.get(7)).toMatchObject({ contextId: 2, cdpFrameId: "SAME" });
    expect(located.get(8)).toMatchObject({ contextId: 1, cdpFrameId: "OOPIF" });
    expect(located.get(8)?.send).toBe(frameSession.send);
    expect([page, sameProcess, outOfProcess].map((world) => world.nonces.size)).toEqual([0, 0, 0]);
  });

  test("leaves out a frame whose context was destroyed or whose document is gone", async () => {
    const navigated = new FakeChildFrame(7, null);
    const closed = new FakeChildFrame(8, null);
    const live = new FakeChildFrame(9, null);
    closed.rejectsScripts = true;
    const session = new FakeSession([
      { id: 2, frameId: "NAVIGATED", world: navigated },
      { id: 3, frameId: "CLOSED", world: closed },
      { id: 4, frameId: "LIVE", world: live },
    ]);
    session.destroyedContexts.add(2);

    const located = await locateFrames(
      [session],
      [navigated, closed, live].map((frame) => ({ key: frame.id, frame })),
    );

    expect([...located.keys()]).toEqual([9]);
    expect(navigated.nonces.size).toBe(0);
  });
});

describe("bindFrameOwners", () => {
  test("binds each child to the <iframe> the browser names as its owner, in the parent's session", async () => {
    const page = new FakeWorld();
    const checkout = new FakeChildFrame(7, null, true);
    const verify = new FakeChildFrame(8, 7, true);
    const pageSession = new FakeSession([{ id: 1, frameId: "MAIN", world: page }], {
      CHECKOUT: 41,
    });
    const checkoutSession = new FakeSession([{ id: 5, frameId: "CHECKOUT", world: checkout }], {
      VERIFY: 42,
    });
    const verifySession = new FakeSession([{ id: 6, frameId: "VERIFY", world: verify }]);

    await bindFrameOwners(
      hostOf(page, [checkout, verify], [pageSession, checkoutSession, verifySession]),
    );

    expect(pageSession.sent("DOM.getFrameOwner")).toEqual([{ frameId: "CHECKOUT" }]);
    expect(pageSession.sent("DOM.resolveNode")).toEqual([
      { backendNodeId: 41, executionContextId: 1, objectGroup: "paseo-browser-automation" },
    ]);
    expect(pageSession.sent("Runtime.callFunctionOn")).toEqual([
      expect.objectContaining({
        objectId: "node-41",
        arguments: [{ value: 7 }, { value: [7, 8] }],
      }),
    ]);
    expect(pageSession.sent("Runtime.releaseObject")).toEqual([{ objectId: "node-41" }]);
    expect(checkoutSession.sent("DOM.getFrameOwner")).toEqual([{ frameId: "VERIFY" }]);
    expect(checkoutSession.sent("DOM.resolveNode")).toEqual([
      expect.objectContaining({ backendNodeId: 42, executionContextId: 5 }),
    ]);
    expect(checkoutSession.sent("Runtime.callFunctionOn")).toEqual([
      expect.objectContaining({
        objectId: "node-42",
        arguments: [{ value: 8 }, { value: [7, 8] }],
      }),
    ]);
    expect(verifySession.sent("DOM.getFrameOwner")).toEqual([]);
  });

  test("skips a frame the browser no longer knows and still binds its siblings", async () => {
    const page = new FakeWorld();
    const removed = new FakeChildFrame(7, null);
    const kept = new FakeChildFrame(8, null);
    const pageSession = new FakeSession(
      [
        { id: 1, frameId: "MAIN", world: page },
        { id: 2, frameId: "REMOVED", world: removed },
        { id: 3, frameId: "KEPT", world: kept },
      ],
      { REMOVED: 40, KEPT: 41 },
    );
    pageSession.unknownFrames.add("REMOVED");

    await bindFrameOwners(hostOf(page, [removed, kept], [pageSession]));

    expect(pageSession.sent("Runtime.callFunctionOn")).toEqual([
      expect.objectContaining({
        objectId: "node-41",
        arguments: [{ value: 8 }, { value: [7, 8] }],
      }),
    ]);
  });

  test("an <iframe> removed and inserted again names only its new frame", async () => {
    // The parent document's main world, where the binding function and the lookups run.
    const iframe = { isConnected: true, contentWindow: {} };
    const sibling = { isConnected: true, contentWindow: {} };
    const pageWindow: Record<string, unknown> = {};
    const context = createContext({ window: pageWindow });
    const bindIn = async (frameId: number, element: object, liveFrameIds: number[]) => {
      const page = new FakeWorld();
      const child = new FakeChildFrame(frameId, null);
      const session = new FakeSession(
        [
          { id: 1, frameId: "MAIN", world: page },
          { id: 2, frameId: `F${frameId}`, world: child },
        ],
        { [`F${frameId}`]: 40 },
      );
      const others = liveFrameIds
        .filter((id) => id !== frameId)
        .map((id) => new FakeChildFrame(id, null));
      await bindFrameOwners(hostOf(page, [child, ...others], [session]));
      const [call] = session.sent("Runtime.callFunctionOn");
      if (!call) throw new Error("expected the owner to be bound");
      const bind = new Script(`(${String(call.functionDeclaration)})`).runInContext(context) as (
        this: object,
        ...args: unknown[]
      ) => boolean;
      const args = (call.arguments as Array<{ value: unknown }>).map((arg) => arg.value);
      bind.apply(element, args);
    };
    const frameIdOf = (element: object) =>
      new Script(`${FRAME_OWNER_FUNCTIONS}\nframeIdOf`).runInContext(context)(element);

    await bindIn(24, iframe, [24, 25]);
    await bindIn(25, sibling, [24, 25]);
    // Reinserted, the same element hosts frame 32; frame 24 no longer exists.
    await bindIn(32, iframe, [25, 32]);

    expect(frameIdOf(iframe)).toBe(32);
    expect(frameIdOf(sibling)).toBe(25);
    expect([...(pageWindow[FRAME_OWNERS_KEY] as Map<number, object>).keys()].sort()).toEqual([
      25, 32,
    ]);
  });

  test("does nothing for a tab without child frames", async () => {
    const page = new FakeWorld();
    const pageSession = new FakeSession([{ id: 1, frameId: "MAIN", world: page }]);

    await bindFrameOwners(hostOf(page, [], [pageSession]));

    expect(pageSession.commands).toEqual([]);
  });
});
