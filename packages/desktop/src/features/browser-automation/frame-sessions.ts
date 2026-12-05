import { randomUUID } from "node:crypto";

import type { CdpCommandSender } from "./cdp-session-queue.js";
import {
  FRAME_OWNERS_KEY,
  type ChildFrame,
  type FrameDebugSession,
  type FrameExecutionContext,
  type ScriptFrame,
} from "./frames.js";

// A tab as the frame helpers see it: its main frame, its child frames, and CDP sessions for the
// page and each out-of-process frame.
export interface FrameHost extends ScriptFrame {
  getChildFrames(): ChildFrame[];
  // Runs the task with CDP sessions for the page (first) and every out-of-process frame. Calls on
  // one tab run one at a time.
  withFrameDebugSessions?<T>(task: (sessions: FrameDebugSession[]) => Promise<T>): Promise<T>;
  // bindFrameOwners for this tab.
  bindFrameOwners?(): Promise<void>;
}

// Where a frame's current document lives in CDP: the session of the target that renders it, its
// main-world context there, and its CDP frame id.
export interface LocatedFrame {
  send: CdpCommandSender;
  contextId: number;
  cdpFrameId: string;
}

const NONCES_KEY = "__PASEO_BROWSER_FRAME_NONCES__";
const OBJECT_GROUP = "paseo-browser-automation";

// Pairs frames with their CDP contexts. Electron's frame objects carry no CDP frame id, so each
// frame's main world gets a one-time nonce and each listed context reports the nonces it holds.
// A frame that navigates in between holds no nonce and is left out. Nonces live in a per-window
// set and are removed before this returns, so overlapping calls do not see each other's.
export async function locateFrames<K>(
  sessions: FrameDebugSession[],
  frames: ReadonlyArray<{ key: K; frame: ScriptFrame }>,
): Promise<Map<K, LocatedFrame>> {
  const nonces = frames.map(() => randomUUID());
  const marked = await Promise.all(
    frames.map(({ frame }, index) =>
      frame.executeJavaScript(nonceScript("add", nonces[index])).then(
        (value) => value === true,
        () => false,
      ),
    ),
  );
  const keysByNonce = new Map<string, K>(nonces.map((nonce, index) => [nonce, frames[index].key]));
  const located = new Map<K, LocatedFrame>();
  try {
    for (const session of sessions) {
      for (const context of session.contexts) {
        await locateInContext(session, context, keysByNonce, located);
        if (located.size === frames.length) {
          return located;
        }
      }
    }
    return located;
  } finally {
    await Promise.all(
      frames.map(({ frame }, index) =>
        marked[index]
          ? frame.executeJavaScript(nonceScript("delete", nonces[index])).catch(() => undefined)
          : undefined,
      ),
    );
  }
}

async function locateInContext<K>(
  session: FrameDebugSession,
  context: FrameExecutionContext,
  keysByNonce: ReadonlyMap<string, K>,
  located: Map<K, LocatedFrame>,
): Promise<void> {
  for (const nonce of await readNonces(session.send, context.id)) {
    const key = keysByNonce.get(nonce);
    if (key !== undefined && !located.has(key)) {
      located.set(key, { send: session.send, contextId: context.id, cdpFrameId: context.frameId });
    }
  }
}

function nonceScript(operation: "add" | "delete", nonce: string): string {
  const key = JSON.stringify(NONCES_KEY);
  return String.raw`(() => {
    let nonces = window[${key}];
    if (!(nonces instanceof Set)) {
      nonces = new Set();
      Object.defineProperty(window, ${key}, { configurable: true, value: nonces });
    }
    nonces.${operation}(${JSON.stringify(nonce)});
    return true;
  })()`;
}

async function readNonces(send: CdpCommandSender, contextId: number): Promise<string[]> {
  try {
    const evaluated = (await send("Runtime.evaluate", {
      expression: `Array.from(window[${JSON.stringify(NONCES_KEY)}] || [])`,
      contextId,
      returnByValue: true,
    })) as { result?: { value?: unknown } };
    const value = evaluated.result?.value;
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  } catch {
    // The context was destroyed since it was listed: its frame navigated or went away.
    return [];
  }
}

// Records, in each parent document, which <iframe> element owns each child frame (see
// FRAME_OWNERS_KEY), asking the browser through DOM.getFrameOwner in the session that renders the
// parent. Frames the browser no longer knows, or that navigate meanwhile, stay unrecorded, and
// whatever reads the record treats them as absent.
export async function bindFrameOwners(host: FrameHost): Promise<void> {
  const children = host.getChildFrames();
  if (children.length === 0 || !host.withFrameDebugSessions) {
    return;
  }
  await host.withFrameDebugSessions(async (sessions) => {
    const located = await locateFrames<number | null>(sessions, [
      { key: null, frame: host },
      ...children.map((child) => ({ key: child.id, frame: child })),
    ]);
    const liveFrameIds = children.map((child) => child.id);
    for (const child of children) {
      const own = located.get(child.id);
      const parent = located.get(child.parentId);
      if (own && parent) {
        await bindFrameOwner(parent, own.cdpFrameId, child.id, liveFrameIds).catch(() => undefined);
      }
    }
  });
}

async function bindFrameOwner(
  parent: LocatedFrame,
  childCdpFrameId: string,
  childId: number,
  liveFrameIds: number[],
): Promise<void> {
  const owner = (await parent.send("DOM.getFrameOwner", { frameId: childCdpFrameId })) as {
    backendNodeId?: unknown;
  };
  if (typeof owner.backendNodeId !== "number") {
    return;
  }
  const resolved = (await parent.send("DOM.resolveNode", {
    backendNodeId: owner.backendNodeId,
    executionContextId: parent.contextId,
    objectGroup: OBJECT_GROUP,
  })) as { object?: { objectId?: unknown } };
  const objectId = resolved.object?.objectId;
  if (typeof objectId !== "string") {
    return;
  }
  try {
    await parent.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: BIND_OWNER_FUNCTION,
      arguments: [{ value: childId }, { value: liveFrameIds }],
      returnByValue: true,
    });
  } finally {
    await parent.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
  }
}

// Runs with `this` bound to the <iframe> element, in its document's main world. An <iframe> that
// is removed and inserted again hosts a new frame, so the element's earlier frame id is dropped
// along with ids for frames that no longer exist; each element then names exactly one frame.
const BIND_OWNER_FUNCTION = String.raw`function (frameId, liveFrameIds) {
  const key = ${JSON.stringify(FRAME_OWNERS_KEY)};
  let owners = window[key];
  if (!(owners instanceof Map)) {
    owners = new Map();
    Object.defineProperty(window, key, { configurable: true, value: owners });
  }
  for (const [id, element] of owners) {
    if (element === this || !element.isConnected || !liveFrameIds.includes(id)) owners.delete(id);
  }
  owners.set(frameId, this);
  return true;
}`;
