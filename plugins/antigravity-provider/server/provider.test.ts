import { appendFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { type AcpSessionObserverEvent, runAcpProvider } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderPersistence,
} from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { antigravityLoadReplayEndsAtResponse, createAntigravityProvider } from "./provider.js";
import { createAntigravitySubagentObserver, resolveAntigravityAppDataDir } from "./subagents.js";
import {
  allSubagentsStoppedNoticeRecord,
  invokeSubagentRecords,
  killSubagentRecords,
  lateNestedChildOfKilledOwner,
  pendingReadFileRecord,
  QUOTA_EXHAUSTED_ERROR,
  SAME_POLL_REPLY,
  subagentErrorNoticeRecord,
  writeKilledOwnerHistory,
  writeTranscript,
} from "./test/transcript-fixtures.js";
import { mapToolCall } from "./tool-calls.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) =>
        rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
      ),
  );
});

type ProviderEventPredicate = (event: ProviderEvent) => boolean;

function lastTimelineToolCall(
  events: readonly ProviderEvent[],
  sessionId: string,
  callId: string,
): ProviderEvent | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (
      event.type === "timeline.item" &&
      event.sessionId === sessionId &&
      event.item.type === "tool_call" &&
      event.item.callId === callId
    ) {
      return event;
    }
  }
  return undefined;
}

function turnEvent(sessionId: string, state: string, turnId?: string): ProviderEventPredicate {
  return (event) =>
    event.type === "session.turn" &&
    event.sessionId === sessionId &&
    event.state === state &&
    (turnId === undefined || event.turnId === turnId);
}

function timelineAssistantText(sessionId: string, text: string): ProviderEventPredicate {
  return (event) =>
    event.type === "timeline.item" &&
    event.sessionId === sessionId &&
    event.item.type === "assistant_message" &&
    event.item.text === text;
}

function sessionOpenedFor(sessionId: string): ProviderEventPredicate {
  return (event) => event.type === "session.opened" && event.sessionId === sessionId;
}

function sessionClosed(sessionId: string): ProviderEventPredicate {
  return (event) => event.type === "session.closed" && event.sessionId === sessionId;
}

function userMessageText(sessionId: string, text: string): ProviderEventPredicate {
  return (event) =>
    event.type === "timeline.item" &&
    event.sessionId === sessionId &&
    event.item.type === "user_message" &&
    event.item.text === text;
}

function userMessageOfLength(sessionId: string, length: number): ProviderEventPredicate {
  return (event) =>
    event.type === "timeline.item" &&
    event.sessionId === sessionId &&
    event.item.type === "user_message" &&
    event.item.text.length === length;
}

function toolCallWithStatus(
  sessionId: string,
  callId: string,
  status: "running" | "completed" | "canceled" | "failed",
): ProviderEventPredicate {
  return (event) =>
    event.type === "timeline.item" &&
    event.sessionId === sessionId &&
    event.item.type === "tool_call" &&
    event.item.callId === callId &&
    event.item.status === status;
}

function isSessionReady(event: ProviderEvent): boolean {
  return event.type === "session.ready";
}

function isSettledEvent(event: ProviderEvent): boolean {
  return event.type === "session.ready" || event.type === "request.failed";
}

function isCompletedTurn(event: ProviderEvent): boolean {
  return event.type === "session.turn" && event.state === "completed";
}

async function launchAgent(source: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-acp-"));
  directories.push(directory);
  const executable = path.join(directory, "agy.cjs");
  await writeFile(executable, source);
  return {
    directory,
    executable,
    launch: {
      command: process.execPath,
      args: [executable, "acp"],
      env: { CAPTURE: path.join(directory, "requests.ndjson") },
    },
  };
}

it("uses clean agy acp command without --disable-telemetry and on_demand catalog refresh", () => {
  const provider = createAntigravityProvider();
  expect(provider.command).toEqual(["agy", "acp"]);
  expect(provider.catalogRefresh).toBe("on_demand");
});

it("does not reuse a catalog cached before its modes carried permissionTier and icons", async () => {
  const { launch } = await launchAgent("");
  const options = { scope: "global" as const, force: false, launch };
  const unclassified = runAcpProvider({
    id: "antigravity",
    label: "Antigravity",
    command: ["agy", "acp"],
  });
  const baseKey = await unclassified.getCatalogCacheKey!(options);
  const key = await createAntigravityProvider().getCatalogCacheKey!(options);
  expect(key).toBeDefined();
  expect(key).not.toBe(baseKey);
  expect(key).not.toBe(`mode-tiers:2:${baseKey}`);
  expect(await createAntigravityProvider().getCatalogCacheKey!(options)).toBe(key);
});

it("decorates discovered and session modes with explicit permissionTier, icons, and neutral colorTier on auto", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const configOptions = [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini",
        options: [{ value: "gemini", name: "Gemini" }] },
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
          { value: "accept-edits", name: "Accept Edits" },
          { value: "auto", name: "Auto" },
          { value: "unknown-future", name: "Unknown Future" },
        ] },
    ];
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
      else if (method === "session/new") {
        send({ id, result: { sessionId: "native", configOptions } });
        send({ method: "session/update", params: { sessionId: "native", update: {
          sessionUpdate: "available_commands_update", availableCommands: [] } } });
      } else if (method === "session/close") {
        send({ id, result: {} });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const assertDecoratedModes = (modes: readonly unknown[]) => {
    expect(modes).toEqual([
      { id: "default", label: "Default", permissionTier: "safe", icon: "Shield" },
      { id: "plan", label: "Plan", permissionTier: "safe", icon: "ShieldEllipsis" },
      { id: "accept-edits", label: "Accept Edits", permissionTier: "moderate", icon: "ShieldPlus" },
      {
        id: "auto",
        label: "Auto",
        permissionTier: "dangerous",
        isUnattended: false,
        icon: "ShieldAlert",
      },
      { id: "unknown-future", label: "Unknown Future" },
      {
        id: "full-access",
        label: "Full access",
        description: "Approve tool requests without asking.",
        icon: "ShieldOff",
        colorTier: "dangerous",
        permissionTier: "dangerous",
        isUnattended: true,
      },
    ]);
  };
  try {
    await connection.send({ type: "catalog", requestId: "catalog", cwd: directory });
    await expect
      .poll(() =>
        events.find((event) => event.type === "catalog" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "catalog" });
    const catalogEvent = events.find((event) => event.type === "catalog");
    if (catalogEvent?.type !== "catalog") throw new Error("Expected catalog event");
    assertDecoratedModes(catalogEvent.catalog.modes);

    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.config" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "session.config" });
    const configEvent = events.find((event) => event.type === "session.config");
    if (configEvent?.type !== "session.config") throw new Error("Expected session.config event");
    assertDecoratedModes(configEvent.config.modes);
  } finally {
    await connection.close();
  }
});

it("rejects agy versions older than 1.5.1 without spawning agy acp", async () => {
  const { launch } = await launchAgent(`
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("acp")) process.exit(1);
    if (process.argv.includes("--version")) console.log("1.5.0");
  `);
  const provider = createAntigravityProvider();
  expect(await provider.status!({ launch })).toEqual({
    available: false,
    diagnostic: [
      "Antigravity CLI 1.5.0 is older than 1.5.1. Update Antigravity CLI to 1.5.1 or later (earlier versions restrict model access for ACP clients).",
      "SSH session: no",
      "Sign-in: can differ from agy over SSH",
    ].join("\n"),
  });
  const invocations = (await readFile(launch.env.CAPTURE, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(invocations).toHaveLength(1);
  expect(invocations[0]).toContain("--version");
  expect(invocations[0]).not.toContain("acp");
});

it("memoizes agy --version by binary stat across repeated status() checks", async () => {
  const { executable, launch } = await launchAgent(`
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("--version")) console.log("1.5.18");
  `);
  const provider = createAntigravityProvider();
  expect(await provider.status!({ launch })).toMatchObject({ available: true });
  expect(await provider.status!({ launch })).toMatchObject({ available: true });
  const beforeModify = (await readFile(launch.env.CAPTURE, "utf8")).trim().split("\n");
  expect(beforeModify).toHaveLength(1);

  // Modifying the binary invalidates the stat-keyed memoization.
  await writeFile(
    executable,
    `
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("--version")) console.log("1.5.0");
  `,
  );
  expect(await provider.status!({ launch })).toMatchObject({
    available: false,
    diagnostic: expect.stringContaining("1.5.0 is older than 1.5.1"),
  });
  const afterModify = (await readFile(launch.env.CAPTURE, "utf8")).trim().split("\n");
  expect(afterModify).toHaveLength(2);
});

describe("agy --version that fails once", () => {
  // The first probe misbehaves, later probes print a release. Same binary, so the stat key is stable.
  const flakyVersionAgent = (firstProbe: string) => `
    const { existsSync, writeFileSync } = require("node:fs");
    if (process.argv.includes("--version")) {
      const marker = process.env.CAPTURE + ".probed";
      if (!existsSync(marker)) {
        writeFileSync(marker, "");
        ${firstProbe}
      }
      console.log("1.5.30");
    }
  `;

  it("reads the version on the next check after a probe that exited 0 with no output", async () => {
    const { launch } = await launchAgent(flakyVersionAgent("process.exit(0);"));
    const provider = createAntigravityProvider();
    expect(await provider.status!({ launch })).toMatchObject({ available: false });
    expect(await provider.status!({ launch })).toMatchObject({ available: true });
  });

  it("reads the version on the next check after a probe that exited non-zero", async () => {
    const { launch } = await launchAgent(flakyVersionAgent("process.exit(1);"));
    const provider = createAntigravityProvider();
    expect(await provider.status!({ launch })).toMatchObject({ available: false });
    expect(await provider.status!({ launch })).toMatchObject({ available: true });
  });
});

const versionedCliAgent = `
  if (process.argv.includes("--version")) {
    console.log("1.5.18");
    process.exit(0);
  }
  process.exit(1);
`;

describe("diagnostic", () => {
  it("says agy runs outside an SSH session when the daemon has no SSH variables", async () => {
    const { launch } = await launchAgent(versionedCliAgent);
    expect(await createAntigravityProvider().status!({ launch })).toEqual({
      available: true,
      diagnostic: "SSH session: no\nSign-in: can differ from agy over SSH",
    });
  });

  it.each(["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"])(
    "says agy runs in an SSH session when the daemon has %s",
    async (variable) => {
      const { launch } = await launchAgent(versionedCliAgent);
      const env = { ...launch.env, [variable]: "set" };
      expect(await createAntigravityProvider().status!({ launch: { ...launch, env } })).toEqual({
        available: true,
        diagnostic: `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`,
      });
    },
  );

  it("says whether agy runs in an SSH session when --version fails", async () => {
    const { launch } = await launchAgent(`process.exit(1);`);
    const env = { ...launch.env, SSH_CONNECTION: "set" };
    expect(await createAntigravityProvider().status!({ launch: { ...launch, env } })).toEqual({
      available: false,
      diagnostic: [
        "Antigravity CLI did not report its version. Install Antigravity 1.5.1 or later.",
        "SSH session: yes (SSH_CONNECTION)",
        "Sign-in: can differ from agy outside SSH",
      ].join("\n"),
    });
  });
});

it("publishes Antigravity skills separately from built-in commands", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1 } });
      }
      if (method === "session/new") {
        send({ id, result: { sessionId: "native", modes: {
          currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
        } } });
        send({ method: "session/update", params: { sessionId: "native", update: {
          sessionUpdate: "available_commands_update",
          availableCommands: ["goal", "compact", "schedule", "browser", "plan", "grill-me",
            "teamwork", "learn", "boost", "usage", "agy-customizations", "antigravity-guide", "diagnose"]
            .map(name => ({ name, description: name })),
        } } });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: [],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "new",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() =>
        events.find(
          (event) => event.type === "session.commands" || event.type === "request.failed",
        ),
      )
      .toMatchObject({ type: "session.commands" });
    await expect
      .poll(() => events.find((event) => event.type === "session.commands")?.commands)
      .toEqual([
        ...[
          "goal",
          "compact",
          "schedule",
          "browser",
          "plan",
          "grill-me",
          "teamwork",
          "learn",
          "boost",
          "usage",
        ].map((name) => ({ name, description: name, kind: "command" })),
        ...["agy-customizations", "antigravity-guide", "diagnose"].map((name) => ({
          name,
          description: name,
          kind: "skill",
        })),
      ]);
  } finally {
    await connection.close();
  }
});

interface CapturedAcpRequest {
  method: string;
  params?: Record<string, unknown>;
}

async function capturedAcpRequests(
  capture: string,
  startLine: number,
): Promise<CapturedAcpRequest[]> {
  const text = await readFile(capture, "utf8");
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .slice(startLine)
    .map((line) => JSON.parse(line) as CapturedAcpRequest);
}

const antigravitySessionAcpScript = ({
  supportsSystemPrompt,
  replaySavedHistory = false,
}: {
  supportsSystemPrompt: boolean;
  replaySavedHistory?: boolean;
}) => `
  if (process.argv.includes("--version")) {
    console.log("1.5.18");
    process.exit(0);
  }
  const { appendFileSync } = require("node:fs");
  const { createInterface } = require("node:readline");
  const configOptions = [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon",
      options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }, { value: "gemini-4-neon-high", name: "Gemini 4 Neon High" }] },
    { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "low",
      options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "accept-edits",
      options: [{ value: "default", name: "Default" }, { value: "accept-edits", name: "Accept edits" }] },
  ];
  const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
  createInterface({ input: process.stdin }).on("line", (line) => {
    appendFileSync(process.env.CAPTURE, line + "\\n");
    const { id, method, params } = JSON.parse(line);
    switch (method) {
      case "initialize":
        send({ id, result: { protocolVersion: 1, agentCapabilities: {
          loadSession: true,
          _meta: { antigravity: { systemPrompt: { append: ${supportsSystemPrompt} } } },
        } } });
        break;
      case "session/new":
        if (process.env.FAIL_NEW === "1") {
          send({ id, error: { code: -32000, message: "new failed" } });
        } else {
          send({ id, result: { sessionId: "created-conversation", configOptions } });
          send({ method: "session/update", params: { sessionId: "created-conversation", update: {
            sessionUpdate: "available_commands_update", availableCommands: [] } } });
        }
        break;
      case "session/load":
        if (params.sessionId === "fail-load") {
          send({ id, error: { code: -32000, message: "load failed" } });
        } else {
          if (${replaySavedHistory}) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Saved reply" },
            } } });
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "write", name: "write_file", title: "File notes.txt",
              status: "completed", kind: "edit", rawInput: { Path: "/repo/notes.txt", Content: "hello" },
            } } });
          }
          send({ id, result: { configOptions } });
          if (!${replaySavedHistory}) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "available_commands_update", availableCommands: [] } } });
          }
        }
        break;
      case "session/set_config_option":
        configOptions.find(option => option.id === params.configId).currentValue = params.value;
        send({ id, result: { configOptions } });
        break;
      case "session/close":
        send({ id, result: {} });
        break;
    }
  });
`;

it.each([true, false])(
  "loads a saved stream-JSON session with ACP system prompt support %s",
  async (supportsSystemPrompt) => {
    const { directory, launch } = await launchAgent(
      antigravitySessionAcpScript({ supportsSystemPrompt, replaySavedHistory: true }),
    );
    const provider = createAntigravityProvider();
    expect(await provider.status!({ launch })).toMatchObject({ available: true });
    const connection = await provider.connect({
      launch,
      clientInfo: { name: "paseo", title: "Paseo", version: "0.17.5" },
      versions: [1],
      capabilities: ["session.configure", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "restore",
        sessionId: "test",
        history: "replay",
        persistence: { version: 1, data: { conversationId: "saved-conversation" } },
        config: {
          cwd: directory,
          model: "gemini-3.8-flash-high",
          mode: "full-access",
          systemPrompt: "A test system instruction",
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 3_000 },
        )
        .toMatchObject({ type: "session.ready" });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          persistence: { version: 1, data: { sessionId: "saved-conversation" } },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "assistant_message", text: "Saved reply" }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.config",
          config: expect.objectContaining({
            mode: "full-access",
            modes: expect.arrayContaining([
              expect.objectContaining({ id: "full-access", isUnattended: true }),
            ]),
            model: "gemini-3.8-flash",
            thinkingOption: "high",
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({
            type: "tool_call",
            detail: { type: "write", filePath: "/repo/notes.txt", content: "hello" },
          }),
        }),
      );
      await connection.send({
        type: "session.configure",
        requestId: "native-model",
        sessionId: "test",
        changes: { model: "gemini-4-neon-high" },
      });
      await expect
        .poll(() =>
          events.find(
            (event) =>
              event.type === "session.config" && event.config.model === "gemini-4-neon-high",
          ),
        )
        .toBeDefined();
      const requests = (await readFile(launch.env.CAPTURE, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const initialize = requests.find((request) => request.method === "initialize");
      expect(initialize.params.clientInfo).toEqual({
        name: "paseo",
        title: "Paseo",
        version: "0.17.5",
      });
      const load = requests.find((request) => request.method === "session/load");
      expect(load.params.sessionId).toBe("saved-conversation");
      expect(load.params._meta).toBeUndefined();
    } finally {
      await connection.close();
    }
  },
);

async function openAntigravitySession(
  connection: ProviderConnection,
  events: ProviderEvent[],
  capture: string,
  input: {
    sessionId: string;
    cwd: string;
    env?: Record<string, string>;
    systemPrompt?: string;
    persistence?: ProviderPersistence;
  },
): Promise<{ requests: CapturedAcpRequest[]; settled: ProviderEvent }> {
  const before = (await capturedAcpRequests(capture, 0)).length;
  events.length = 0;
  await connection.send({
    type: "session.open",
    requestId: `open-${input.sessionId}`,
    sessionId: input.sessionId,
    history: "skip",
    ...(input.persistence ? { persistence: input.persistence } : {}),
    config: {
      cwd: input.cwd,
      env: input.env ?? {},
      mcpServers: {},
      settings: {},
      persist: true,
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
    },
  });
  await expect.poll(() => events.find(isSettledEvent), { timeout: 3_000 }).toBeDefined();
  const settled = events.find(isSettledEvent);
  if (!settled) throw new Error("ACP session open did not settle");
  const requests = (await capturedAcpRequests(capture, before)).filter(
    (captured) => captured.method === "session/new" || captured.method === "session/load",
  );
  if (requests.length === 0) throw new Error("ACP session open request was not captured");
  return { requests, settled };
}

function onlyOpenRequest(requests: readonly CapturedAcpRequest[]): CapturedAcpRequest {
  expect(requests).toHaveLength(1);
  const request = requests[0];
  if (!request) throw new Error("Expected a single ACP session open request");
  return request;
}

it("appends the system prompt only when ACP dispatches session/new", async () => {
  const { directory, launch } = await launchAgent(
    antigravitySessionAcpScript({ supportsSystemPrompt: true }),
  );
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    const created = await openAntigravitySession(connection, events, launch.env.CAPTURE, {
      sessionId: "created",
      cwd: directory,
      systemPrompt: "ALPHA",
    });
    const createdRequest = onlyOpenRequest(created.requests);
    expect(createdRequest.method).toBe("session/new");
    expect(createdRequest.params?._meta).toEqual({
      antigravity: { systemPrompt: { append: "ALPHA" } },
    });
    expect(created.settled).toMatchObject({ type: "session.ready" });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.opened",
        persistence: { version: 1, data: { sessionId: "created-conversation" } },
      }),
    );

    const reopenSame = await openAntigravitySession(connection, events, launch.env.CAPTURE, {
      sessionId: "reopen-same",
      cwd: directory,
      systemPrompt: "ALPHA",
      persistence: { version: 1, data: { sessionId: "created-conversation" } },
    });
    const reopenRequest = onlyOpenRequest(reopenSame.requests);
    expect(reopenRequest.method).toBe("session/load");
    expect(reopenRequest.params?.sessionId).toBe("created-conversation");
    expect(reopenRequest.params?.cwd).toBe(directory);
    expect(reopenRequest.params?._meta).toBeUndefined();

    const futureVersion = await openAntigravitySession(connection, events, launch.env.CAPTURE, {
      sessionId: "future-version",
      cwd: directory,
      systemPrompt: "ALPHA",
      persistence: { version: 2, data: { sessionId: "saved" } },
    });
    expect(onlyOpenRequest(futureVersion.requests).method).toBe("session/load");
    expect(onlyOpenRequest(futureVersion.requests).params?._meta).toBeUndefined();

    const emptyPrompt = await openAntigravitySession(connection, events, launch.env.CAPTURE, {
      sessionId: "empty-prompt",
      cwd: directory,
      systemPrompt: "",
    });
    expect(onlyOpenRequest(emptyPrompt.requests).method).toBe("session/new");
    expect(onlyOpenRequest(emptyPrompt.requests).params?._meta).toBeUndefined();

    const whitespacePrompt = await openAntigravitySession(connection, events, launch.env.CAPTURE, {
      sessionId: "whitespace-prompt",
      cwd: directory,
      systemPrompt: "   \n\t  ",
    });
    expect(onlyOpenRequest(whitespacePrompt.requests).method).toBe("session/new");
    expect(onlyOpenRequest(whitespacePrompt.requests).params?._meta).toBeUndefined();

    const missingPrompt = await openAntigravitySession(connection, events, launch.env.CAPTURE, {
      sessionId: "missing-prompt",
      cwd: directory,
    });
    expect(onlyOpenRequest(missingPrompt.requests).method).toBe("session/new");
    expect(onlyOpenRequest(missingPrompt.requests).params?._meta).toBeUndefined();

    const failedNew = await openAntigravitySession(connection, events, launch.env.CAPTURE, {
      sessionId: "failed-new",
      cwd: directory,
      env: { FAIL_NEW: "1" },
      systemPrompt: "ALPHA",
    });
    expect(failedNew.requests.map((request) => request.method)).toEqual(["session/new"]);
    expect(failedNew.settled).toMatchObject({ type: "request.failed" });
    expect(events.some((event) => event.type === "session.opened")).toBe(false);

    const failedLoad = await openAntigravitySession(connection, events, launch.env.CAPTURE, {
      sessionId: "failed-load",
      cwd: directory,
      systemPrompt: "ALPHA",
      persistence: { version: 1, data: { sessionId: "fail-load" } },
    });
    expect(failedLoad.requests.map((request) => request.method)).toEqual(["session/load"]);
    expect(failedLoad.settled).toMatchObject({ type: "request.failed" });
    expect(events.some((event) => event.type === "session.opened")).toBe(false);

    const coldRecovery = await openAntigravitySession(connection, events, launch.env.CAPTURE, {
      sessionId: "cold-recovery",
      cwd: directory,
      systemPrompt: "ALPHA",
    });
    const coldRecoveryRequest = onlyOpenRequest(coldRecovery.requests);
    expect(coldRecoveryRequest.method).toBe("session/new");
    expect(coldRecoveryRequest.params?._meta).toEqual({
      antigravity: { systemPrompt: { append: "ALPHA" } },
    });
    expect(coldRecovery.settled).toMatchObject({ type: "session.ready" });
  } finally {
    await connection.close();
  }
});

it("does not append the system prompt when the agent lacks the append capability", async () => {
  const { directory, launch } = await launchAgent(
    antigravitySessionAcpScript({ supportsSystemPrompt: false }),
  );
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    const created = await openAntigravitySession(connection, events, launch.env.CAPTURE, {
      sessionId: "created",
      cwd: directory,
      systemPrompt: "ALPHA",
    });
    expect(onlyOpenRequest(created.requests).method).toBe("session/new");
    expect(onlyOpenRequest(created.requests).params?._meta).toBeUndefined();
  } finally {
    await connection.close();
  }
});

const completedToolCalls = [
  {
    toolCallId: "planning-to-execution",
    name: "exit_plan_mode",
    kind: "other",
    rawInput: { plan: "Fix the addition.\nRun the verification." },
  },
  {
    toolCallId: "execution-to-planning",
    name: "enter_plan_mode",
    kind: "other",
    rawInput: { reason: "The check revealed a new requirement." },
  },
  {
    toolCallId: "shell",
    name: "run_command",
    kind: "execute",
    rawInput: {
      CommandLine: "printf test; exit 7",
      WaitMsBeforeAsync: 5000,
      toolSummary: "Run exit code test",
    },
    rawOutput: { output: "Command exited with code 7.\n\nCommand output:\ntest", exit_code: 7 },
  },
  {
    toolCallId: "read",
    name: "read_file",
    kind: "read",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", StartLine: 2, EndLine: 2 },
  },
  {
    toolCallId: "write",
    name: "write_file",
    kind: "edit",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", Content: "alpha\nbeta\ngamma\n", Overwrite: true },
    rawOutput: {},
    content: [{ type: "diff", path: "/repo/probe.txt", newText: "alpha\nbeta\ngamma\n" }],
  },
  {
    toolCallId: "edit",
    name: "edit_file",
    kind: "edit",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", Target: "beta", Replacement: "delta" },
    rawOutput: {},
    content: [
      {
        type: "diff",
        path: "/repo/probe.txt",
        oldText: "alpha\nbeta\ngamma\n",
        newText: "alpha\ndelta\ngamma\n",
      },
    ],
  },
  {
    toolCallId: "web",
    name: "search_web",
    kind: "search",
    rawInput: { query: "IANA example domains" },
  },
  {
    toolCallId: "paseo",
    name: "mcp_paseo_send_agent_prompt",
    kind: "other",
    rawInput: { agentId: "agent-1", prompt: "Hello", toolSummary: "Send message" },
  },
  {
    toolCallId: "mcp",
    name: "mcp_local_tools_echo_message",
    kind: "other",
    rawInput: { message: "hello", toolSummary: "Echo message hello" },
  },
  {
    toolCallId: "ambiguous",
    name: "mcp_paseo_get_agent_status",
    kind: "other",
    rawInput: { agentId: "agent-1", toolSummary: "Get agent status" },
  },
];

it.each(["live", "replay"] as const)(
  "maps Antigravity tool calls in %s timelines",
  async (source) => {
    const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const tools = ${JSON.stringify(completedToolCalls)};
    const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: params.sessionId ?? "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/load":
        case "session/prompt":
          for (const { rawOutput, content, ...tool } of tools) {
            const completed = { status: "completed", rawOutput, content };
            if (method === "session/load") {
              update({ sessionUpdate: "tool_call", title: tool.name, ...tool, ...completed });
            } else {
              update({ sessionUpdate: "tool_call", title: tool.name, ...tool, status: "in_progress" });
              update({ sessionUpdate: "tool_call_update", toolCallId: tool.toolCallId, ...completed });
            }
          }
          send({ id, result: method === "session/load" ? { modes } : { stopReason: "end_turn" } });
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["session.persistence", "prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "test",
        history: source === "replay" ? "replay" : "skip",
        persistence:
          source === "replay" ? { version: 1, data: { sessionId: "agy-session" } } : undefined,
        config: {
          cwd: directory,
          env: {},
          mcpServers: {
            paseo_get: { type: "stdio", command: "other-server" },
            local_tools: { type: "stdio", command: "echo-mcp" },
          },
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 4_000 },
        )
        .toMatchObject({ type: "session.ready" });
      if (source === "live") {
        await connection.send({
          type: "session.prompt",
          sessionId: "test",
          prompt: {
            clientMessageId: "exercise-tools",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Exercise tools" }] },
          },
        });
      }
      const calls = () =>
        events.flatMap((event) =>
          event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : [],
        );
      await expect
        .poll(() => calls().filter((call) => call.status === "completed").length)
        .toBe(completedToolCalls.length);
      const completed = Object.fromEntries(calls().map((call) => [call.id, call]));
      expect(
        calls()
          .filter((call) => call.status === "completed")
          .map((call) => call.id),
      ).toEqual(completedToolCalls.map((call) => call.toolCallId));
      expect(completed["planning-to-execution"].detail).toEqual({
        type: "plain_text",
        label: "Start execution",
        icon: "sparkles",
        text: "Fix the addition.\nRun the verification.",
      });
      expect(completed["execution-to-planning"].detail).toEqual({
        type: "plain_text",
        label: "Return to planning",
        icon: "sparkles",
        text: "The check revealed a new requirement.",
      });
      expect(completed.shell.detail).toEqual({
        type: "shell",
        command: "printf test; exit 7",
        output: "Command exited with code 7.\n\nCommand output:\ntest",
        exitCode: 7,
      });
      expect(completed.read.detail).toEqual({
        type: "read",
        filePath: "/repo/probe.txt",
        offset: 2,
        limit: 1,
      });
      expect(completed.write.detail).toEqual({
        type: "write",
        filePath: "/repo/probe.txt",
        content: "alpha\nbeta\ngamma\n",
      });
      expect(completed.edit.detail).toEqual({
        type: "edit",
        filePath: "/repo/probe.txt",
        oldString: "alpha\nbeta\ngamma\n",
        newString: "alpha\ndelta\ngamma\n",
      });
      expect(completed.web.detail).toEqual({
        type: "search",
        toolName: "web_search",
        query: "IANA example domains",
      });
      expect(completed.paseo).toMatchObject({
        name: "paseo.send_agent_prompt",
        mcp: { server: "paseo", tool: "send_agent_prompt" },
        detail: { type: "unknown", input: { agentId: "agent-1", prompt: "Hello" }, output: null },
      });
      expect(completed.paseo.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.mcp).toMatchObject({
        name: "local_tools.echo_message",
        mcp: { server: "local_tools", tool: "echo_message" },
        detail: { type: "unknown", input: { message: "hello" }, output: null },
      });
      expect(completed.mcp.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.ambiguous).toMatchObject({
        name: "mcp_paseo_get_agent_status",
        detail: { type: "unknown", input: { agentId: "agent-1" }, output: null },
      });
      // Two servers could own this name, so Paseo claims neither.
      expect(completed.ambiguous).not.toHaveProperty("mcp");
      expect(completed.shell).not.toHaveProperty("mcp");
      if (source === "live") {
        expect(
          calls()
            .filter((call) => call.status === "running")
            .slice(0, 2),
        ).toMatchObject([
          { id: "planning-to-execution", detail: { type: "plain_text", label: "Start execution" } },
          {
            id: "execution-to-planning",
            detail: { type: "plain_text", label: "Return to planning" },
          },
        ]);
        expect(calls()).toContainEqual(
          expect.objectContaining({
            id: "shell",
            status: "running",
            detail: { type: "shell", command: "printf test; exit 7" },
          }),
        );
      }
    } finally {
      await connection.close();
    }
  },
);

// agy 1.5.14 lists `thought_level` only for the selected model and omits it for Orchestrator.
it("offers each model its own thinking options and opens Orchestrator with its default", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const levels = (...values) => values.map((value) => ({ value, name: value }));
    const thinking = {
      "gemini-4-neon": { currentValue: "high", options: levels("low", "medium", "high", "xhigh") },
      "gemini-4-carbon": { currentValue: "high", options: levels("low", "medium", "high") },
      "claude-opus-5-5": { currentValue: "medium", options: levels("low", "medium", "high") },
    };
    let model = "gemini-4-neon";
    const configOptions = () => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ] },
      ...(thinking[model] ? [{ id: "thought_level", name: "Thinking", category: "thought_level", type: "select", ...thinking[model] }] : []),
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
        options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
    ];
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      if (method === "session/new") {
        model = "gemini-4-neon";
        send({ id, result: { sessionId: "native", configOptions: configOptions() } });
      }
      if (method === "session/set_config_option") {
        if (params.configId === "thought_level" && !thinking[model]) {
          send({ id, error: { code: -32602, message: "unknown config option" } });
          return;
        }
        if (params.configId === "model") model = params.value;
        else if (params.configId === "thought_level") thinking[model].currentValue = params.value;
        send({ id, result: { configOptions: configOptions() } });
      }
      if (method === "session/close") send({ id, result: {} });
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({ type: "catalog", requestId: "catalog", cwd: directory });
    await expect
      .poll(() =>
        events.find((event) => event.type === "catalog" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "catalog" });
    const catalog = events.find((event) => event.type === "catalog");
    if (catalog?.type !== "catalog") throw new Error("Expected a catalog");
    expect(catalog.catalog.defaultMode).toBe("full-access");
    const thinkingByModel = Object.fromEntries(
      catalog.catalog.models.map((model) => [
        model.id,
        {
          options: model.thinkingOptions?.map((option) => option.id),
          default: model.defaultThinkingOptionId,
        },
      ]),
    );
    expect(thinkingByModel).toEqual({
      "gemini-4-neon": { options: ["low", "medium", "high", "xhigh"], default: "high" },
      "gemini-4-carbon": { options: ["low", "medium", "high"], default: "high" },
      "gemini-pro-orchestrator-neon": { options: [], default: undefined },
      "claude-opus-5-5": { options: ["low", "medium", "high"], default: "medium" },
    });

    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "orchestrator",
      history: "skip",
      config: {
        cwd: directory,
        model: "gemini-pro-orchestrator-neon",
        mode: "full-access",
        thinkingOption: thinkingByModel["gemini-pro-orchestrator-neon"]!.default,
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              (event.type === "session.ready" && event.sessionId === "orchestrator") ||
              (event.type === "request.failed" && event.requestId === "open"),
          ),
        { timeout: 3_000 },
      )
      .toMatchObject({ type: "session.ready" });
  } finally {
    await connection.close();
  }
});

describe("installation", () => {
  const signal = new AbortController().signal;

  it("reports the version agy prints and links its install docs", async () => {
    // A real `agy acp --version` starts the ACP server, so the fake refuses it.
    const { launch } = await launchAgent(`
      const args = process.argv.slice(2);
      if (args.includes("acp")) process.exit(1);
      if (args[0] === "--version") console.log("Antigravity CLI 1.6.2");
    `);
    const installation = createAntigravityProvider().installation!;
    expect(installation.installUrl).toBe("https://antigravity.google/docs/getting-started?tab=cli");
    expect(typeof installation.checkForUpdates).toBe("function");
    expect(typeof installation.update).toBe("function");
    await expect(
      installation.inspect!({ launch: { ...launch, resolved: true }, signal }),
    ).resolves.toEqual({
      status: "installed",
      version: "1.6.2",
    });
  });

  it("is not installed when the executable does not resolve", async () => {
    const launch = { command: "agy", args: ["acp"], env: {}, resolved: false };
    await expect(
      createAntigravityProvider().installation!.inspect!({ launch, signal }),
    ).resolves.toEqual({ status: "not_installed" });
  });
});

it("completes the turn when a recurring schedule stays in progress after end_turn", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: {
            currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
          } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt": {
          const args = { CronExpression: "*/15 * * * *", Prompt: "ping" };
          update({ sessionUpdate: "usage_update", used: 12725, size: 1048576 });
          update({
            sessionUpdate: "tool_call", toolCallId: "cron", name: "schedule",
            args, status: "in_progress", kind: "other", title: "Run schedule", rawInput: args,
          });
          update({ sessionUpdate: "usage_update", used: 12915, size: 1048576 });
          send({ id, result: { stopReason: "end_turn" } });
          break;
        }
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.ready", sessionId: "test" }));
    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "schedule-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Schedule a recurring ping" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "tool_call", id: "cron", status: "running" }),
        }),
      );
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.turn",
        sessionId: "test",
        turnId: "acp:schedule-turn",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

it("keeps a turn open for backgrounded run_command calls but not IsDaemon commands", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let turn = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", configOptions: [
            { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
              options: [{ value: "default", name: "Default" }] },
          ] } });
          break;
        case "session/prompt":
          turn += 1;
          if (turn === 1) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "daemon-1", name: "run_command",
              title: "Dev server", status: "in_progress", rawInput: { CommandLine: "npm run dev", IsDaemon: true },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "bg-1", name: "run_command",
              title: "Background build", status: "in_progress", rawInput: { CommandLine: "sleep 1" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
            setTimeout(() => {
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed",
              } } });
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Build finished." },
              } } });
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "usage_update", used: 50, size: 1000,
              } } });
            }, 80);
          }
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const provider = createAntigravityProvider();
  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "agy-test",
      history: "skip",
      config: {
        cwd: directory,
        env: {},
        mcpServers: {},
        settings: {},
        persist: false,
      },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.ready"), { timeout: 3_000 })
      .toBeDefined();

    // Turn 1: IsDaemon: true completes immediately on end_turn.
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-test",
      prompt: {
        clientMessageId: "daemon-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "start dev server" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:daemon-turn" &&
              event.state === "completed",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();

    // Turn 2: non-daemon background command keeps turn open until completion + reply + usage_update.
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-test",
      prompt: {
        clientMessageId: "bg-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "run build" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "timeline.item" &&
              event.item.type === "tool_call" &&
              event.item.id === "bg-1" &&
              event.item.status === "running",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();
    expect(
      events.some(
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:bg-turn" &&
          event.state === "completed",
      ),
    ).toBe(false);
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:bg-turn" &&
              event.state === "completed",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        item: expect.objectContaining({ type: "assistant_message", text: "Build finished." }),
      }),
    );
  } finally {
    await connection.close();
  }
});

it("runs a wrapped session as [...wrap, agy, acp] with the session env", async () => {
  const { directory, launch: fixture } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
      if (method === "session/new") {
        send({ id, result: { sessionId: "native", configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }] } });
        send({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
      }
    });
  `);
  // Records what it was started with, then runs the rest: the provider's own launch.
  const launcher = path.join(directory, "launcher.cjs");
  const record = path.join(directory, "launch.json");
  await writeFile(
    launcher,
    `const { writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const [log, command, ...args] = process.argv.slice(2);
writeFileSync(log, JSON.stringify({ argv: process.argv.slice(2), hook: process.env.HOOK_ENV ?? null }));
const child = spawn(command, args, { stdio: "inherit" });
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("exit", (code) => process.exit(code ?? 1));
`,
  );
  const provider = createAntigravityProvider();
  expect(provider.launchWrap).toBe(true);
  // The daemon resolves the registration's executable and passes its arguments as declared;
  // Node running the fake agent stands in for the resolved `agy`.
  const [executable, ...declaredArgs] = provider.command!;
  expect(executable).toBe("agy");
  const agentScript = fixture.args[0]!;
  const launch = { ...fixture, args: [agentScript, ...declaredArgs] };
  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "session.launch_wrap"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "new",
      sessionId: "test",
      history: "skip",
      config: {
        cwd: directory,
        env: { HOOK_ENV: "final" },
        mcpServers: {},
        settings: {},
        persist: false,
        wrap: [process.execPath, launcher, record],
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.ready" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "session.ready" });
    const launched = JSON.parse(await readFile(record, "utf8"));
    expect(launched).toEqual({
      argv: [record, process.execPath, agentScript, "acp"],
      hook: "final",
    });
  } finally {
    await connection.close();
  }
});

it("advertises form elicitation and bridges Antigravity ask_question into a question card even in default Full access mode", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let clientCapabilities = null;
    let promptId = null;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        clientCapabilities = message.params.clientCapabilities;
        send({ id: message.id, result: { protocolVersion: 1 } });
        return;
      }
      if (message.method === "session/new") {
        send({
          id: message.id,
          result: {
            sessionId: "agy-q",
            modes: {
              currentModeId: "default",
              availableModes: [{ id: "default", name: "Default" }],
            },
          },
        });
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: { sessionUpdate: "available_commands_update", availableCommands: [] },
          },
        });
        return;
      }
      if (message.method === "session/prompt") {
        promptId = message.id;
        if (!clientCapabilities?.elicitation?.form) {
          send({
            method: "session/update",
            params: {
              sessionId: "agy-q",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "- [1] Red\\n- [2] Blue" },
              },
            },
          });
          send({ id: message.id, result: { stopReason: "end_turn" } });
          return;
        }
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "ask-1",
              name: "ask_question",
              title: "Run ask_question",
              kind: "other",
              status: "in_progress",
              rawInput: {
                questions: [
                  { question: "Pick a color:", options: ["Red", "Blue"], is_multi_select: false },
                ],
              },
            },
          },
        });
        send({
          id: "elicit-1",
          method: "elicitation/create",
          params: {
            sessionId: "agy-q",
            toolCallId: "ask-1",
            mode: "form",
            message: "The agent has a question.",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "Pick a color:",
                  oneOf: [
                    { const: "1", title: "Red" },
                    { const: "2", title: "Blue" },
                  ],
                },
                q1_other: {
                  type: "string",
                  title: "Other",
                  description: "Optional free-form answer to: Pick a color:",
                },
              },
            },
          },
        });
        return;
      }
      if (message.id === "elicit-1") {
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "ask-1",
              status: "completed",
            },
          },
        });
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Answer: " + JSON.stringify(message.result) },
            },
          },
        });
        send({ id: promptId, result: { stopReason: "end_turn" } });
        return;
      }
      if (message.method === "session/close") send({ id: message.id, result: {} });
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "permission", "session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "ask-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Ask me a color" }] },
      },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.permission"))
      .toMatchObject({
        type: "session.permission",
        request: {
          name: "ask_question",
          kind: "question",
          input: {
            questions: [
              expect.objectContaining({
                header: "Question",
                question: "Pick a color:",
                options: [{ label: "Red" }, { label: "Blue" }],
                allowOther: true,
                allowEmpty: false,
                placeholder: "Optional free-form answer to: Pick a color:",
              }),
            ],
          },
        },
      });
    const permission = events.find((event) => event.type === "session.permission");
    if (permission?.type !== "session.permission") throw new Error("Expected permission");
    await connection.send({
      type: "session.permission",
      sessionId: "test",
      permissionId: permission.request.id,
      response: { behavior: "allow", updatedInput: { answers: { Question: "Blue" } } },
    });
    await expect
      .poll(() =>
        events.find(
          (event) =>
            event.type === "session.permission_resolved" &&
            event.permissionId === permission.request.id,
        ),
      )
      .toBeDefined();
    await expect
      .poll(() =>
        events.find(
          (event) =>
            event.type === "timeline.item" &&
            event.item.type === "assistant_message" &&
            event.item.text.includes('"q1":"2"'),
        ),
      )
      .toBeDefined();
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.turn" && event.state === "completed"),
      )
      .toBeDefined();
  } finally {
    await connection.close();
  }
});

it("marks a turn failed when agy streams a silent agent executor error and resolves with end_turn", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let turn = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "native", configOptions: [
            { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
              options: [{ value: "default", name: "Default" }] },
          ] } });
          send({ method: "session/update", params: { sessionId: "native", update: {
            sessionUpdate: "available_commands_update", availableCommands: [],
          } } });
          break;
        case "session/prompt":
          turn += 1;
          if (turn === 1) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "\\n⚠ agent executor error: expected pending tool step at index 67, got status CORTEX_STEP_STATUS_DONE\\n" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else if (turn === 2) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Checking files." },
            } } });
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "\\n⚠ agent executor error: generating and executing: Error 404, Message: model not exist, Status: NOT_FOUND, Details: []\\n" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else if (turn === 3) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "\\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\\n" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "I investigated:\\n⚠ agent executor error: expected pending tool step at index 67, got status CORTEX_STEP_STATUS_DONE\\nRoot cause is fixed.",
              },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          }
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const provider = createAntigravityProvider();
  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "agy-exec-err",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.ready"), { timeout: 3_000 })
      .toBeDefined();

    // Turn 1: standalone executor error chunk -> failed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-err-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "run step" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-err-1" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-err-1",
        state: "failed",
        error: {
          message:
            "agent executor error: expected pending tool step at index 67, got status CORTEX_STEP_STATUS_DONE",
        },
      });

    // Turn 2: prose chunk followed by executor error chunk -> failed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-err-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "stream crash" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-err-2" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-err-2",
        state: "failed",
        error: {
          message:
            "agent executor error: generating and executing: Error 404, Message: model not exist, Status: NOT_FOUND, Details: []",
        },
      });

    // Turn 3: executor construction error chunk -> failed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-err-3",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "missing model" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-err-3" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-err-3",
        state: "failed",
        error: {
          message:
            "failed to construct executor: plan model not specified; you must specify a valid model",
        },
      });

    // Turn 4: multi-line explanation quoting the error -> completed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-prose-3",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "explain error" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-prose-3" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-prose-3",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

it.each([
  {
    scenario: "an error frame without its leading newline",
    chunks: ["⚠ agent executor error: execution failed"],
    stopReason: "end_turn",
    expected: { state: "failed", error: { message: "agent executor error: execution failed" } },
  },
  {
    scenario: "a trailing error frame split across chunks",
    chunks: ["Checking files.", "\n⚠ agent executor ", "error: execution failed\n"],
    stopReason: "end_turn",
    expected: { state: "failed", error: { message: "agent executor error: execution failed" } },
  },
  {
    scenario: "a quoted error that starts its own chunk mid-line",
    chunks: ["The log said ", "⚠ agent executor error: example only"],
    stopReason: "end_turn",
    expected: { state: "completed" },
  },
  {
    scenario: "a reply after the error frame",
    chunks: ["\n⚠ agent executor error: execution failed\n", "Recovered."],
    stopReason: "end_turn",
    expected: { state: "completed" },
  },
  {
    scenario: "a cancelled prompt",
    chunks: ["\n⚠ agent executor error: execution failed\n"],
    stopReason: "cancelled",
    expected: { state: "canceled" },
  },
  {
    scenario: "a standalone framed status error wrapped in newlines",
    chunks: ["\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n"],
    stopReason: "end_turn",
    expected: {
      state: "failed",
      error: { message: "NOT_FOUND (code 404): Requested entity was not found." },
    },
  },
  {
    scenario: "a trailing framed status error appended after assistant prose",
    chunks: ["Checking files.", "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n"],
    stopReason: "end_turn",
    expected: {
      state: "failed",
      error: { message: "NOT_FOUND (code 404): Requested entity was not found." },
    },
  },
])("settles a prompt with $scenario", async ({ chunks, stopReason, expected }) => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1 } });
      } else if (method === "session/new") {
        send({ id, result: { sessionId: "native", configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }] } });
        send({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
      } else if (method === "session/prompt") {
        for (const text of ${JSON.stringify(chunks)}) {
          send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
        }
        send({ id, result: { stopReason: ${JSON.stringify(stopReason)} } });
      } else if (method === "session/close") {
        send({ id, result: {} });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "frame",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.some((event) => event.type === "session.ready")).toBe(true);
    await connection.send({
      type: "session.prompt",
      sessionId: "frame",
      prompt: {
        clientMessageId: "prompt",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "go" }] },
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.turn" && event.state !== "started"),
      )
      .toMatchObject(expected);
  } finally {
    await connection.close();
  }
});

it("fails the turn when an update_steps call becomes visible after prose and an error frame follows", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    const update = (update) => send({ method: "session/update", params: { sessionId: "native", update } });
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1 } });
      } else if (method === "session/new") {
        send({ id, result: { sessionId: "native", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
        update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      } else if (method === "session/prompt") {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on it." } });
        update({
          sessionUpdate: "tool_call",
          toolCallId: "steps-fail",
          name: "update_steps",
          title: "Run update_steps",
          kind: "other",
          status: "in_progress",
          rawInput: { steps: [{ title: "One", status: "in_progress" }] },
        });
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "steps-fail",
          name: "update_steps",
          status: "failed",
          rawInput: { steps: [{ title: "One", status: "in_progress" }] },
        });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ agent executor error: boom" } });
        send({ id, result: { stopReason: "end_turn" } });
      } else if (method === "session/close") {
        send({ id, result: {} });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "steps-error",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.some((event) => event.type === "session.ready")).toBe(true);
    await connection.send({
      type: "session.prompt",
      sessionId: "steps-error",
      prompt: {
        clientMessageId: "prompt",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "go" }] },
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.turn" && event.state !== "started"),
      )
      .toMatchObject({ state: "failed", error: { message: "agent executor error: boom" } });
  } finally {
    await connection.close();
  }
});

const childCallId = "277a0473-70f4-44e7-8ba7-2c24228b71df:call_8302772568382536906";

// Replays agy 1.5.21: a subagent's approval-gated run_command is relayed onto the parent session
// while the parent streams Markdown, splitting a link and a code span.
const relayingAgent = `
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const update = (update) => send({ method: "session/update", params: { sessionId: "agy-parent", update } });
    const child = ${JSON.stringify(childCallId)};
    let promptId = null;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        send({ id: message.id, result: { protocolVersion: 1 } });
      } else if (message.method === "session/new") {
        send({ id: message.id, result: { sessionId: "agy-parent", modes: {
          currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
        } } });
        update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      } else if (message.method === "session/prompt") {
        promptId = message.id;
        update({ sessionUpdate: "tool_call", toolCallId: "call_14389259621460517779", name: "invoke_subagent",
          title: "Invoke subagent", kind: "other", status: "in_progress", rawInput: { Prompt: "check host" } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compare against [local.txt](file:///tmp/agy-probe-1" } });
        update({ sessionUpdate: "tool_call", toolCallId: child, name: "run_command", title: "Run cat /etc/hostname",
          kind: "execute", status: "pending", rawInput: { CommandLine: "cat /etc/hostname" } });
        send({ id: "permission-1", method: "session/request_permission", params: {
          sessionId: "agy-parent",
          toolCall: { toolCallId: child },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        } });
      } else if (message.id === "permission-1") {
        update({ sessionUpdate: "tool_call_update", toolCallId: child, status: "in_progress" });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "1541/local.txt) after \`SIG" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: child, status: "completed",
          rawOutput: { output: "host\\n", exit_code: 0 } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "INT\`." } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "call_14389259621460517779", status: "completed" });
        send({ id: promptId, result: { stopReason: "end_turn" } });
      } else if (message.method === "session/set_mode" || message.method === "session/close") {
        send({ id: message.id, result: {} });
      }
    });
  `;

it.each([
  { mode: "full-access", asks: false },
  { mode: "default", asks: true },
])(
  "keeps relayed subagent tool calls off the parent timeline in $mode mode",
  async ({ mode, asks }) => {
    const { directory, launch } = await launchAgent(relayingAgent);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "parent",
        history: "skip",
        config: { cwd: directory, mode, env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
      await connection.send({
        type: "session.prompt",
        sessionId: "parent",
        prompt: {
          clientMessageId: "turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Delegate and explain" }] },
        },
      });
      if (asks) {
        await expect
          .poll(() => events.find((event) => event.type === "session.permission"))
          .toMatchObject({
            request: { detail: { type: "shell", command: "cat /etc/hostname" } },
          });
        const permission = events.find((event) => event.type === "session.permission");
        if (permission?.type !== "session.permission") throw new Error("Expected permission");
        await connection.send({
          type: "session.permission",
          sessionId: "parent",
          permissionId: permission.request.id,
          response: { behavior: "allow" },
        });
      }
      await expect
        .poll(() =>
          events.find((event) => event.type === "session.turn" && event.state !== "started"),
        )
        .toMatchObject({ state: "completed" });

      expect(events.some((event) => event.type === "session.permission")).toBe(asks);
      const items = events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
      const messages = new Map<string, string>();
      for (const item of items)
        if (item.type === "assistant_message") messages.set(item.id, item.text);
      expect([...messages.values()]).toEqual([
        "Compare against [local.txt](file:///tmp/agy-probe-11541/local.txt) after `SIGINT`.",
      ]);
      expect(
        new Set(items.flatMap((item) => (item.type === "tool_call" ? [item.callId] : []))),
      ).toEqual(new Set(["call_14389259621460517779"]));
    } finally {
      await connection.close();
    }
  },
);

const writeTranscriptLines = writeTranscript;

const OBSERVER_ROOT_SESSION = "observer-root";

/**
 * Drives the subagent observer directly and records what it publishes. Whether the daemon
 * accepts those events is covered by the PluginRuntime tests.
 */
function observeSubagents(options: {
  appDataDir: string;
  history: "skip" | "replay";
  onEvent?: (event: AcpSessionObserverEvent) => void;
}) {
  const events: AcpSessionObserverEvent[] = [];
  const observer = createAntigravitySubagentObserver({
    sessionId: OBSERVER_ROOT_SESSION,
    nativeSessionId: "agy-root",
    cwd: "/repo",
    history: options.history,
    launch: { command: "agy", args: ["acp", "--app-data-dir", options.appDataDir], env: {} },
    emit(event) {
      events.push(event);
      options.onEvent?.(event);
    },
  });
  if (!observer) throw new Error("expected the Antigravity observer to start");
  return {
    events,
    observer,
  };
}

function openedSessionIds(events: readonly AcpSessionObserverEvent[]): string[] {
  return events.flatMap((event) => (event.type === "session.opened" ? [event.sessionId] : []));
}

function completedSendMessage(id: string, recipient: string) {
  return {
    id,
    name: "send_message",
    title: "Send message",
    status: "completed" as const,
    input: { Recipient: recipient, Message: "Wake up" },
    output: null,
    locations: [],
  };
}

describe("subagents", () => {
  it("resolves appDataDir from flags and env and returns null for --remote-agent", () => {
    expect(
      resolveAntigravityAppDataDir({
        command: "agy",
        args: ["acp"],
        env: { HOME: "/home/dev" },
      }),
    ).toBe(path.resolve("/home/dev/.gemini/antigravity-cli"));

    expect(
      resolveAntigravityAppDataDir({
        command: "agy",
        args: ["acp"],
        env: { USERPROFILE: "/users/dev", ANTIGRAVITY_HOME: "/custom/agy-home" },
      }),
    ).toBe(path.resolve("/custom/agy-home"));

    expect(
      resolveAntigravityAppDataDir({
        command: "agy",
        args: ["acp", "--gemini-dir", ".custom-gemini", "--app-data-dir=custom-app"],
        env: { HOME: "/home/dev", ANTIGRAVITY_HOME: "/ignored" },
      }),
    ).toBe(path.resolve("/home/dev/.custom-gemini/custom-app"));

    expect(
      resolveAntigravityAppDataDir({
        command: "agy",
        args: ["acp", "--gemini_dir=/abs/gemini", "--app_data_dir", "/abs/app-data"],
        env: { HOME: "/home/dev" },
      }),
    ).toBe(path.resolve("/abs/app-data"));

    expect(
      resolveAntigravityAppDataDir({
        command: "agy",
        args: ["acp", "--remote-agent"],
        env: { HOME: "/home/dev" },
      }),
    ).toBeNull();
  });

  it("surfaces live subagents, child timelines, double-encoded/truncated args, nested subagents, send_message, and kill", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-parent-1", update } });
      let promptCount = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-parent-1", modes: {
            currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
          } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          promptCount += 1;
          if (promptCount === 1) {
            update({ sessionUpdate: "tool_call", toolCallId: "call_inv_1", name: "invoke_subagent",
              title: "Invoke subagent", kind: "other", status: "in_progress",
              rawInput: { TypeName: "research", Role: "Code Scout", Model: "flash", Prompt: "Check hello.txt" } });
            update({ sessionUpdate: "tool_call", toolCallId: "call_inv_2", name: "invoke_subagent",
              title: "Invoke subagent", kind: "other", status: "in_progress",
              rawInput: { TypeName: "self", Role: "Patcher", Prompt: "Edit target" } });
            update({ sessionUpdate: "tool_call_update", toolCallId: "call_inv_1", status: "completed" });
            update({ sessionUpdate: "tool_call_update", toolCallId: "call_inv_2", status: "completed" });
            send({ id: message.id, result: { stopReason: "end_turn" } });
          } else if (promptCount === 2) {
            update({ sessionUpdate: "tool_call", toolCallId: "call_send_1", name: "send_message",
              title: "Send message", kind: "other", status: "completed",
              rawInput: { Recipient: "child-1", Message: "Follow up check" } });
            send({ id: message.id, result: { stopReason: "end_turn" } });
          } else {
            update({ sessionUpdate: "tool_call", toolCallId: "call_kill_1", name: "manage_subagents",
              title: "Manage subagents", kind: "other", status: "completed",
              rawInput: { Action: "kill", ConversationIds: ["child-2"] } });
            send({ id: message.id, result: { stopReason: "end_turn" } });
          }
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const workspaceDir = path.join(directory, "repo");
    await mkdir(workspaceDir, { recursive: true });
    const configuredLaunch = {
      ...launch,
      args: [...launch.args, "--app-data-dir", appDataDir],
    };
    const child1Log = await writeTranscriptLines(appDataDir, "child-1", [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-04T05:00:01Z",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:01Z sender=agy-parent-1 priority=MESSAGE_PRIORITY_HIGH content=Check hello.txt\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-04T05:00:02Z",
        thinking: "Inspecting files and running checks.",
        tool_calls: [
          {
            name: "update_steps",
            args: {
              steps: JSON.stringify([
                { title: "Read file", status: "in_progress" },
                { title: "Verify", status: "pending" },
              ]),
            },
          },
          {
            name: "read_file",
            args: {
              Path: JSON.stringify(path.join(workspaceDir, "hello.txt")),
              StartLine: "1",
              EndLine: "10",
            },
          },
          {
            name: "run_command",
            args: { CommandLine: '"cat hello.txt' },
          },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-04T05:00:03Z",
        content: "Created At: 2026-12-04T05:00:03Z\nCompleted At: 2026-12-04T05:00:03Z\nOK",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-04T05:00:03Z",
        content: "Created At: 2026-12-04T05:00:03Z\n1: hello world",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-04T05:00:04Z",
        content:
          "Created At: 2026-12-04T05:00:04Z\nCompleted At: 2026-12-04T05:00:04Z\nCommand exited with code 0.\n\nCommand output:\nhello world\n",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-04T05:00:05Z",
        content: "Found hello world.",
      },
    ]);
    const child2Log = await writeTranscriptLines(appDataDir, "child-2", [
      {
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-04T05:00:02Z",
        tool_calls: [
          {
            name: "invoke_subagent",
            args: {
              Role: JSON.stringify("Deep Helper"),
              TypeName: JSON.stringify("research"),
              Prompt: JSON.stringify("Nested task"),
            },
          },
        ],
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-04T05:00:03Z",
        content: `Created At: 2026-12-04T05:00:03Z\nCreated the following subagent:\n{\n  "conversationId": "grandchild-2",\n  "logAbsoluteUri": ${JSON.stringify(
          pathToFileURL(
            path.join(
              appDataDir,
              "brain",
              "grandchild-2",
              ".system_generated",
              "logs",
              "transcript.jsonl",
            ),
          ).href,
        )},\n  "workspaceUris": [${JSON.stringify(pathToFileURL(workspaceDir).href)}]\n}\n`,
      },
      {
        step_index: 2,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-04T05:00:04Z",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:04Z sender=grandchild-2 content=Nested done\n</SYSTEM_MESSAGE>",
      },
    ]);
    await writeTranscriptLines(appDataDir, "grandchild-2", [
      {
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-04T05:00:03Z",
        content: "Nested reply",
      },
    ]);

    const connection = await createAntigravityProvider().connect({
      launch: configuredLaunch,
      versions: [1],
      capabilities: ["prompt.message", "session.subsession", "session.persistence"],
    });
    expect(connection.capabilities).toContain("session.subsession");
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.some(isSessionReady)).toBe(true);

      // Write parent transcript with an unrelated non-subagent tool interleaved between invokes.
      await writeTranscriptLines(appDataDir, "agy-parent-1", [
        {
          step_index: 0,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-04T05:00:01Z",
          tool_calls: [
            {
              name: "invoke_subagent",
              args: {
                TypeName: JSON.stringify("research"),
                Role: JSON.stringify("Code Scout"),
                Prompt: JSON.stringify("Check hello.txt"),
              },
            },
            {
              name: "read_file",
              args: { Path: JSON.stringify(path.join(workspaceDir, "other.txt")) },
            },
            {
              name: "invoke_subagent",
              args: {
                TypeName: JSON.stringify("self"),
                Role: JSON.stringify("Patcher"),
                Prompt: JSON.stringify("Edit target"),
              },
            },
          ],
        },
        {
          step_index: 1,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-04T05:00:01Z",
          content: `Created At: 2026-12-04T05:00:01Z\nCreated the following subagent:\n{\n  "conversationId": "child-1",\n  "logAbsoluteUri": ${JSON.stringify(pathToFileURL(child1Log).href)},\n  "workspaceUris": [${JSON.stringify(pathToFileURL(workspaceDir).href)}]\n}\n`,
        },
        {
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-04T05:00:01Z",
          content: "Created At: 2026-12-04T05:00:01Z\nfile content",
        },
        {
          step_index: 3,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-04T05:00:02Z",
          content: `Created At: 2026-12-04T05:00:02Z\nCreated the following subagent:\n{\n  "conversationId": "child-2",\n  "logAbsoluteUri": ${JSON.stringify(pathToFileURL(child2Log).href)},\n  "workspaceUris": [${JSON.stringify(pathToFileURL(workspaceDir).href)}]\n}\n`,
        },
        {
          step_index: 4,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-04T05:00:06Z",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:06Z sender=system content=Subagent child-1 has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);

      await connection.send({
        type: "session.prompt",
        sessionId: "parent",
        prompt: {
          clientMessageId: "turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect.poll(() => events.find(turnEvent("grandchild-2", "completed"))).toBeDefined();
      await expect.poll(() => events.find(turnEvent("child-1", "completed"))).toBeDefined();

      expect(events).toContainEqual({
        type: "session.opened",
        sessionId: "child-1",
        parentSessionId: "parent",
        toolCallId: "call_inv_1",
        capabilities: ["session.subsession"],
        restoration: "parent",
        title: "Code Scout",
        description: "Check hello.txt",
        cwd: workspaceDir,
      });
      expect(events).toContainEqual({
        type: "session.opened",
        sessionId: "grandchild-2",
        parentSessionId: "child-2",
        toolCallId: "child-2:call:0:0",
        capabilities: ["session.subsession"],
        restoration: "parent",
        title: "Deep Helper",
        description: "Nested task",
        cwd: workspaceDir,
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: "parent",
          item: expect.objectContaining({
            type: "tool_call",
            callId: "call_inv_1",
            detail: {
              type: "sub_agent",
              subAgentType: "Code Scout",
              description: "Check hello.txt",
              childSessionId: "child-1",
              log: "",
            },
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: "child-1",
          item: expect.objectContaining({
            type: "user_message",
            text: "Check hello.txt",
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: "child-1",
          item: expect.objectContaining({ type: "todo", id: "acp-plan" }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: "child-1",
          item: expect.objectContaining({
            type: "tool_call",
            name: "run_command",
            status: "completed",
            detail: {
              type: "shell",
              command: "cat hello.txt",
              output: "hello world\n",
              exitCode: 0,
            },
          }),
        }),
      );
      // Idle child-1 stays open (no session.closed) so send_message can wake it.
      expect(
        events.some((event) => event.type === "session.closed" && event.sessionId === "child-1"),
      ).toBe(false);

      // Wake child-1 via send_message
      await writeFile(
        child1Log,
        (await readFile(child1Log, "utf8")) +
          JSON.stringify({
            step_index: 6,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-12-04T05:01:00Z",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:01:00Z sender=agy-parent-1 content=Follow up check\n</SYSTEM_MESSAGE>",
          }) +
          "\n" +
          JSON.stringify({
            step_index: 7,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-04T05:01:01Z",
            content: "Follow up done.",
          }) +
          "\n",
        "utf8",
      );
      await connection.send({
        type: "session.prompt",
        sessionId: "parent",
        prompt: {
          clientMessageId: "turn-2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Follow up" }] },
        },
      });
      await expect
        .poll(() => events.find(turnEvent("child-1", "started", "child-1:turn:2")))
        .toBeDefined();
      await expect
        .poll(() => events.find(timelineAssistantText("child-1", "Follow up done.")))
        .toBeDefined();
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: "child-1",
          item: expect.objectContaining({
            type: "user_message",
            text: "Follow up check",
          }),
        }),
      );

      // Kill child-2 via manage_subagents -> cancels child-2 and closes child-2 + grandchild-2.
      await connection.send({
        type: "session.prompt",
        sessionId: "parent",
        prompt: {
          clientMessageId: "turn-3",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Kill child 2" }] },
        },
      });
      await expect.poll(() => events.some(sessionClosed("child-2"))).toBe(true);
      expect(events).toContainEqual({
        type: "session.turn",
        sessionId: "child-2",
        turnId: "child-2:turn:1",
        state: "canceled",
      });
      expect(events).toContainEqual({ type: "session.closed", sessionId: "grandchild-2" });

      // Closing the parent session cancels still-running child-1 turn 2 and closes child-1.
      await connection.send({ type: "session.close", requestId: "close-1", sessionId: "parent" });
      await expect.poll(() => events.some(sessionClosed("parent"))).toBe(true);
      const child1CloseIdx = events.findIndex(
        (event) => event.type === "session.closed" && event.sessionId === "child-1",
      );
      const parentCloseIdx = events.findIndex(
        (event) => event.type === "session.closed" && event.sessionId === "parent",
      );
      expect(child1CloseIdx).toBeGreaterThan(-1);
      expect(child1CloseIdx).toBeLessThan(parentCloseIdx);
      expect(events).toContainEqual({
        type: "session.turn",
        sessionId: "child-1",
        turnId: "child-1:turn:2",
        state: "canceled",
      });
    } finally {
      await connection.close();
    }
  });

  it("hydrates completed, canceled, and failed subagents atomically before session.ready on replay", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-replay-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/load") {
          update({ sessionUpdate: "tool_call", toolCallId: "rep-1", name: "invoke_subagent",
            title: "Invoke subagent", status: "completed", rawInput: { Role: "DoneWorker", Prompt: "Job 1" } });
          update({ sessionUpdate: "tool_call", toolCallId: "rep-2", name: "invoke_subagent",
            title: "Invoke subagent", status: "completed", rawInput: { Role: "CancelWorker", Prompt: "Job 2" } });
          update({ sessionUpdate: "tool_call", toolCallId: "rep-3", name: "invoke_subagent",
            title: "Invoke subagent", status: "completed", rawInput: { Role: "FailWorker", Prompt: "Job 3" } });
          send({ id: message.id, result: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const makeCreated = (id: string) =>
      `Created At: 2026-12-04T05:00:01Z\nCreated the following subagent:\n{"conversationId":${JSON.stringify(id)}}\n`;
    await writeTranscriptLines(appDataDir, "agy-replay-1", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "invoke_subagent", args: { Role: '"DoneWorker"', Prompt: '"Job 1"' } },
          { name: "invoke_subagent", args: { Role: '"CancelWorker"', Prompt: '"Job 2"' } },
          { name: "invoke_subagent", args: { Role: '"FailWorker"', Prompt: '"Job 3"' } },
        ],
      },
      { step_index: 1, type: "GENERIC", status: "DONE", content: makeCreated("rep-child-1") },
      { step_index: 2, type: "GENERIC", status: "DONE", content: makeCreated("rep-child-2") },
      { step_index: 3, type: "GENERIC", status: "DONE", content: makeCreated("rep-child-3") },
    ]);
    await writeTranscriptLines(appDataDir, "rep-child-1", [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "All good" },
    ]);
    await writeTranscriptLines(appDataDir, "rep-child-2", [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "CANCELED", thinking: "Stopped" },
    ]);
    await writeTranscriptLines(appDataDir, "rep-child-3", [
      { step_index: 0, type: "ERROR_MESSAGE", status: "DONE", error: "Upstream 503" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "ERROR" },
    ]);

    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-replay",
        sessionId: "replay-parent",
        persistence: { version: 1, data: { sessionId: "agy-replay-1" } },
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "replay",
      });
      await expect
        .poll(() => events.find(isSettledEvent), { timeout: 4_000 })
        .toMatchObject({ type: "session.ready" });
      const readyIdx = events.findIndex((event) => event.type === "session.ready");
      const beforeReady = events.slice(0, readyIdx);
      expect(beforeReady).toContainEqual({
        type: "session.turn",
        sessionId: "rep-child-1",
        turnId: "rep-child-1:turn:1",
        state: "completed",
      });
      expect(beforeReady).toContainEqual({
        type: "session.turn",
        sessionId: "rep-child-2",
        turnId: "rep-child-2:turn:1",
        state: "canceled",
      });
      expect(beforeReady).toContainEqual({
        type: "session.turn",
        sessionId: "rep-child-3",
        turnId: "rep-child-3:turn:1",
        state: "failed",
        error: { message: "Upstream 503" },
      });
    } finally {
      await connection.close();
    }
  });

  it("terminalizes pending replay tool rows before completing the child turn", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-replay-pending-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/load") {
          send({ id: message.id, result: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscriptLines(appDataDir, "agy-replay-pending-1", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "invoke_subagent", args: { Role: '"Interrupted"', Prompt: '"Run a tool"' } },
        ],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        content:
          'Created At: 2026-12-04T05:30:00Z\nCreated the following subagent:\n{"conversationId":"rep-pending"}\n',
      },
    ]);
    await writeTranscriptLines(appDataDir, "rep-pending", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "read_file", args: { Path: '"/pend.txt"' } }],
      },
    ]);

    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-replay-pending",
        sessionId: "replay-pending-parent",
        persistence: { version: 1, data: { sessionId: "agy-replay-pending-1" } },
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "replay",
      });
      await expect
        .poll(() => events.find(isSettledEvent), { timeout: 4_000 })
        .toMatchObject({ type: "session.ready" });
      const readyIndex = events.findIndex((event) => event.type === "session.ready");
      const beforeReady = events.slice(0, readyIndex);
      expect(
        beforeReady.some(toolCallWithStatus("rep-pending", "rep-pending:call:0:0", "running")),
      ).toBe(true);
      expect(
        beforeReady.some(toolCallWithStatus("rep-pending", "rep-pending:call:0:0", "canceled")),
      ).toBe(true);
      expect(beforeReady).toContainEqual({
        type: "session.turn",
        sessionId: "rep-pending",
        turnId: "rep-pending:turn:1",
        state: "completed",
      });
      const canceledIndex = beforeReady.findIndex(
        toolCallWithStatus("rep-pending", "rep-pending:call:0:0", "canceled"),
      );
      const completedIndex = beforeReady.findIndex(
        turnEvent("rep-pending", "completed", "rep-pending:turn:1"),
      );
      expect(canceledIndex).toBeLessThan(completedIndex);
    } finally {
      await connection.close();
    }
  });

  it("seeds historical baseline on history: skip without emitting old children and lazily opens on send_message", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-skip-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/load") {
          send({ id: message.id, result: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          update({ sessionUpdate: "tool_call", toolCallId: "call-wake", name: "send_message",
            title: "Send message", status: "completed", rawInput: { Recipient: "old-child", Message: "Wake up" } });
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscriptLines(appDataDir, "agy-skip-1", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: '"Old"', Prompt: '"Historical"' } }],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        content:
          'Created At: 2026-12-04T04:00:00Z\nCreated the following subagent:\n{"conversationId":"old-child"}\n',
      },
    ]);
    const oldChildPath = await writeTranscriptLines(appDataDir, "old-child", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Old reply should be skipped",
      },
    ]);

    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-skip",
        sessionId: "skip-parent",
        persistence: { version: 1, data: { sessionId: "agy-skip-1" } },
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "skip",
      });
      await expect
        .poll(() => events.find(isSettledEvent), { timeout: 4_000 })
        .toMatchObject({ type: "session.ready" });
      expect(events.some((event) => event.sessionId === "old-child")).toBe(false);

      await writeFile(
        oldChildPath,
        (await readFile(oldChildPath, "utf8")) +
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "New turn reply",
          }) +
          "\n",
        "utf8",
      );
      await connection.send({
        type: "session.prompt",
        sessionId: "skip-parent",
        prompt: {
          clientMessageId: "wake",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Ping old child" }] },
        },
      });
      await expect
        .poll(() => events.some(timelineAssistantText("old-child", "New turn reply")))
        .toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === "timeline.item" &&
            event.sessionId === "old-child" &&
            event.item.type === "assistant_message" &&
            event.item.text === "Old reply should be skipped",
        ),
      ).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("keeps reading lifecycle records after the emitted child history limit", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-big-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-big-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-big",
        sessionId: "big-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-big-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Big"', Prompt: '"Big task"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T07:00:00Z\nCreated the following subagent:\n{"conversationId":"big-child"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "big-child", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "x".repeat(2 * 1024 * 1024 + 4096),
        },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T07:00:01Z sender=system content=Subagent big-child has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "big-parent",
        prompt: {
          clientMessageId: "big-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect
        .poll(() => events.find(turnEvent("big-child", "completed", "big-child:turn:1")))
        .toBeDefined();
    } finally {
      await connection.close();
    }
  });

  it("polls live subagents when replay is requested for a new session", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-replay-new-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-replay-new-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          update({ sessionUpdate: "tool_call", toolCallId: "replay-new-call", name: "invoke_subagent",
            title: "Invoke subagent", kind: "other", status: "completed",
            rawInput: { Role: "Live", Prompt: "Live task" } });
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-replay-new",
        sessionId: "replay-new-parent",
        history: "replay",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-replay-new-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Live"', Prompt: '"Live task"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T08:00:00Z\nCreated the following subagent:\n{"conversationId":"replay-child"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "replay-child", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Replay child reply" },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "replay-new-parent",
        prompt: {
          clientMessageId: "replay-new-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect.poll(() => events.some(sessionOpenedFor("replay-child"))).toBe(true);
      await expect
        .poll(() => events.find(timelineAssistantText("replay-child", "Replay child reply")))
        .toBeDefined();
    } finally {
      await connection.close();
    }
  });

  it("does not reconcile a live invocation with a hidden baseline child", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-claim-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-claim-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          update({ sessionUpdate: "tool_call", toolCallId: "call-fresh", name: "invoke_subagent",
            title: "Invoke subagent", kind: "other", status: "completed",
            rawInput: { Role: "Twin", Prompt: "Same" } });
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const parentPath = await writeTranscriptLines(appDataDir, "agy-claim-1", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: '"Twin"', Prompt: '"Same"' } }],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        content:
          'Created At: 2026-12-04T09:00:00Z\nCreated the following subagent:\n{"conversationId":"old-twin"}\n',
      },
    ]);
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-claim",
        sessionId: "claim-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeFile(
        parentPath,
        (await readFile(parentPath, "utf8")) +
          JSON.stringify({
            step_index: 2,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "invoke_subagent", args: { Role: '"Twin"', Prompt: '"Same"' } }],
          }) +
          "\n" +
          JSON.stringify({
            step_index: 3,
            type: "GENERIC",
            status: "DONE",
            content:
              'Created At: 2026-12-04T09:00:01Z\nCreated the following subagent:\n{"conversationId":"fresh-twin"}\n',
          }) +
          "\n",
        "utf8",
      );
      await writeTranscriptLines(appDataDir, "fresh-twin", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Fresh reply" },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "claim-parent",
        prompt: {
          clientMessageId: "claim-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect
        .poll(() => lastTimelineToolCall(events, "claim-parent", "call-fresh"))
        .toMatchObject({ item: { detail: { childSessionId: "fresh-twin" } } });
      expect(events.some(sessionOpenedFor("old-twin"))).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("keeps the terminal tool update when its output exceeds the emitted history limit", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-payload-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-payload-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-payload",
        sessionId: "payload-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-payload-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Payload"', Prompt: '"Big read"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T10:00:00Z\nCreated the following subagent:\n{"conversationId":"payload-child"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "payload-child", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: { Path: '"/big.txt"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content: "x".repeat(2 * 1024 * 1024 + 4096),
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T10:00:01Z sender=system content=Subagent payload-child has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "payload-parent",
        prompt: {
          clientMessageId: "payload-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect
        .poll(() =>
          events.find(toolCallWithStatus("payload-child", "payload-child:call:0:0", "completed")),
        )
        .toMatchObject({
          item: { detail: { type: "plain_text", label: "read_file", text: "Output omitted" } },
        });
      expect(
        events.some(toolCallWithStatus("payload-child", "payload-child:call:0:0", "running")),
      ).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("cancels pending tool rows before closing a killed child", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-kill-pending-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-kill-pending-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-kill-pending",
        sessionId: "kill-pending-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      const parentPath = await writeTranscriptLines(appDataDir, "agy-kill-pending-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Victim"', Prompt: '"Slow work"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T11:00:00Z\nCreated the following subagent:\n{"conversationId":"victim"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "victim", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: { Path: '"/slow.txt"' } }],
        },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "kill-pending-parent",
        prompt: {
          clientMessageId: "kill-turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Start" }] },
        },
      });
      await expect
        .poll(() => events.some(toolCallWithStatus("victim", "victim:call:0:0", "running")))
        .toBe(true);
      await writeFile(
        parentPath,
        (await readFile(parentPath, "utf8")) +
          JSON.stringify({
            step_index: 2,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [
              { name: "manage_subagents", args: { Action: "kill", ConversationIds: ["victim"] } },
            ],
          }) +
          "\n" +
          JSON.stringify({
            step_index: 3,
            type: "GENERIC",
            status: "DONE",
            content: "Canceled victim",
          }) +
          "\n",
        "utf8",
      );
      await connection.send({
        type: "session.prompt",
        sessionId: "kill-pending-parent",
        prompt: {
          clientMessageId: "kill-turn-2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Kill it" }] },
        },
      });
      await expect
        .poll(() => events.find(toolCallWithStatus("victim", "victim:call:0:0", "canceled")))
        .toMatchObject({ item: { status: "canceled" } });
      const canceledIndex = events.findIndex(
        toolCallWithStatus("victim", "victim:call:0:0", "canceled"),
      );
      const closedIndex = events.findIndex(sessionClosed("victim"));
      expect(closedIndex).toBeGreaterThan(canceledIndex);
    } finally {
      await connection.close();
    }
  });

  it("starts an idle parent's turn when a nested child message wakes it", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-nested-wake-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-nested-wake-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const prompt = async (clientMessageId: string, text: string) => {
      await connection.send({
        type: "session.prompt",
        sessionId: "nested-wake-parent",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text }] },
        },
      });
    };
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-nested-wake",
        sessionId: "nested-wake-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-nested-wake-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Middle"', Prompt: '"Do work"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T12:00:00Z\nCreated the following subagent:\n{"conversationId":"wake-a"}\n',
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T12:00:01Z sender=system content=Subagent wake-a has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);
      const parentAPath = await writeTranscriptLines(appDataDir, "wake-a", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Deep"', Prompt: '"Nested task"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T12:00:02Z\nCreated the following subagent:\n{"conversationId":"wake-b"}\n',
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T12:00:03Z sender=system content=Subagent wake-b has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);
      await writeTranscriptLines(appDataDir, "wake-b", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Nested done" },
      ]);
      await prompt("nested-wake-turn-1", "Start");
      await expect.poll(() => events.find(turnEvent("wake-b", "completed"))).toBeDefined();
      await writeFile(
        parentAPath,
        (await readFile(parentAPath, "utf8")) +
          JSON.stringify({
            step_index: 3,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T12:00:04Z sender=wake-b content=Nested done\n</SYSTEM_MESSAGE>",
          }) +
          "\n",
        "utf8",
      );
      await prompt("nested-wake-turn-2", "Wake");
      await expect
        .poll(() => events.find(turnEvent("wake-a", "started", "wake-a:turn:2")))
        .toBeDefined();
      await writeFile(
        parentAPath,
        (await readFile(parentAPath, "utf8")) +
          JSON.stringify({
            step_index: 4,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "read_file", args: { Path: '"/wake.txt"' } }],
          }) +
          "\n" +
          JSON.stringify({
            step_index: 5,
            type: "GENERIC",
            status: "DONE",
            content: "wake body",
          }) +
          "\n" +
          JSON.stringify({
            step_index: 6,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Final A reply",
          }) +
          "\n",
        "utf8",
      );
      await prompt("nested-wake-turn-3", "Finish");
      await expect
        .poll(() => events.some(toolCallWithStatus("wake-a", "wake-a:call:4:0", "completed")))
        .toBe(true);
      await expect
        .poll(() => events.some(timelineAssistantText("wake-a", "Final A reply")))
        .toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("starts a grandchild's turn when its root sends a message", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-ancestor-wake-1", update } });
      let prompts = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-ancestor-wake-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          prompts += 1;
          if (prompts > 1) {
            update({ sessionUpdate: "tool_call", toolCallId: "ancestor-wake-call", name: "send_message",
              title: "Send message", kind: "other", status: "completed",
              rawInput: { Recipient: "anc-b", Message: "Wake from root" } });
          }
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const prompt = async (clientMessageId: string) => {
      await connection.send({
        type: "session.prompt",
        sessionId: "ancestor-wake-parent",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Tick" }] },
        },
      });
    };
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-ancestor-wake",
        sessionId: "ancestor-wake-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-ancestor-wake-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Outer"', Prompt: '"A task"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T21:00:00Z\nCreated the following subagent:\n{"conversationId":"anc-a"}\n',
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T21:00:01Z sender=system content=Subagent anc-a has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);
      const parentPath = await writeTranscriptLines(appDataDir, "anc-a", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Inner"', Prompt: '"B task"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T21:00:02Z\nCreated the following subagent:\n{"conversationId":"anc-b"}\n',
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T21:00:03Z sender=system content=Subagent anc-b has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);
      const childPath = await writeTranscriptLines(appDataDir, "anc-b", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Initial reply" },
      ]);
      await prompt("ancestor-wake-turn-1");
      await expect
        .poll(() => events.some(turnEvent("anc-b", "completed", "anc-b:turn:1")))
        .toBe(true);
      await expect
        .poll(() => events.some(turnEvent("anc-a", "completed", "anc-a:turn:1")))
        .toBe(true);
      await appendFile(
        childPath,
        `${JSON.stringify({
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T21:00:04Z sender=agy-ancestor-wake-1 content=Wake from root\n</SYSTEM_MESSAGE>",
        })}\n${JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Descendant follow-up reply",
        })}\n`,
      );
      await appendFile(
        parentPath,
        `${JSON.stringify({
          step_index: 3,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T21:00:05Z sender=system content=Subagent anc-b has gone idle.\n</SYSTEM_MESSAGE>",
        })}\n`,
      );
      await prompt("ancestor-wake-turn-2");
      await expect.poll(() => events.some(userMessageText("anc-b", "Wake from root"))).toBe(true);
      await expect
        .poll(() => events.some(turnEvent("anc-b", "completed", "anc-b:turn:2")))
        .toBe(true);
      await appendFile(
        childPath,
        `${JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Drain marker",
        })}\n`,
      );
      await prompt("ancestor-wake-drain");
      await expect
        .poll(() => events.some(timelineAssistantText("anc-b", "Drain marker")))
        .toBe(true);
      expect(events.some(turnEvent("anc-b", "started", "anc-b:turn:3"))).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("cancels pending tool rows when the observer shuts down", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-shutdown-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-shutdown-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-shutdown",
        sessionId: "shutdown-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-shutdown-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Doomed"', Prompt: '"Work"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T13:00:00Z\nCreated the following subagent:\n{"conversationId":"shutdown-child"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "shutdown-child", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: { Path: '"/shutdown.txt"' } }],
        },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "shutdown-parent",
        prompt: {
          clientMessageId: "shutdown-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect
        .poll(() =>
          events.some(toolCallWithStatus("shutdown-child", "shutdown-child:call:0:0", "running")),
        )
        .toBe(true);
      await connection.send({
        type: "session.close",
        requestId: "shutdown-close",
        sessionId: "shutdown-parent",
      });
      await expect
        .poll(() =>
          events.some(toolCallWithStatus("shutdown-child", "shutdown-child:call:0:0", "canceled")),
        )
        .toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("does not emit close-safe cancellations for tool rows suppressed by the history limit", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-huge-cancel-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-huge-cancel-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-huge-cancel",
        sessionId: "huge-cancel-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-huge-cancel-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Huge"', Prompt: '"Big write"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T22:00:00Z\nCreated the following subagent:\n{"conversationId":"huge-child"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "huge-child", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "write_file",
              args: { Path: '"/huge.txt"', Content: "x".repeat(2 * 1024 * 1024 + 4096) },
            },
          ],
        },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T22:00:01Z sender=agy-huge-cancel-1 content=processed\n</SYSTEM_MESSAGE>",
        },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "huge-cancel-parent",
        prompt: {
          clientMessageId: "huge-cancel-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect.poll(() => events.some(userMessageText("huge-child", "processed"))).toBe(true);
      await connection.send({
        type: "session.close",
        requestId: "huge-cancel-close",
        sessionId: "huge-cancel-parent",
      });
      await expect.poll(() => events.some(sessionClosed("huge-child"))).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === "timeline.item" &&
            event.sessionId === "huge-child" &&
            event.item.type === "tool_call" &&
            event.item.callId === "huge-child:call:0:0",
        ),
      ).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("keeps the payload budget on close-safe pending tool cancellations", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-budget-cancel-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-budget-cancel-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-budget-cancel",
        sessionId: "budget-cancel-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-budget-cancel-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Budget"', Prompt: '"Big write"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T22:10:00Z\nCreated the following subagent:\n{"conversationId":"budget-child"}\n',
        },
      ]);
      const budgetBody = "y".repeat(900_000);
      await writeTranscriptLines(appDataDir, "budget-child", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "write_file",
              args: { Path: '"/budget.txt"', Content: "x".repeat(900_000) },
            },
          ],
        },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T22:10:01Z sender=agy-budget-cancel-1 content=${budgetBody}\n</SYSTEM_MESSAGE>`,
        },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "budget-cancel-parent",
        prompt: {
          clientMessageId: "budget-cancel-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect
        .poll(() => events.some(userMessageOfLength("budget-child", budgetBody.length)))
        .toBe(true);
      expect(
        events.some(toolCallWithStatus("budget-child", "budget-child:call:0:0", "running")),
      ).toBe(true);
      await connection.send({
        type: "session.close",
        requestId: "budget-cancel-close",
        sessionId: "budget-cancel-parent",
      });
      await expect
        .poll(() =>
          events.find(toolCallWithStatus("budget-child", "budget-child:call:0:0", "canceled")),
        )
        .toMatchObject({
          item: { detail: { type: "plain_text", label: "write_file", text: "Output omitted" } },
        });
    } finally {
      await connection.close();
    }
  });

  it("opens a hidden baseline child before consuming its idle notice", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-baseline-wake-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/load") {
          send({ id: message.id, result: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          update({ sessionUpdate: "tool_call", toolCallId: "wake-call", name: "send_message",
            title: "Send message", kind: "other", status: "completed",
            rawInput: { Recipient: "hidden-child", Message: "Wake up" } });
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const parentPath = await writeTranscriptLines(appDataDir, "agy-baseline-wake-1", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: '"Hidden"', Prompt: '"Old task"' } }],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        content:
          'Created At: 2026-12-04T14:00:00Z\nCreated the following subagent:\n{"conversationId":"hidden-child"}\n',
      },
    ]);
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-baseline-wake",
        sessionId: "baseline-wake-parent",
        persistence: { version: 1, data: { sessionId: "agy-baseline-wake-1" } },
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect
        .poll(() => events.find(isSettledEvent), { timeout: 4_000 })
        .toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "hidden-child", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Follow-up reply" },
      ]);
      await writeFile(
        parentPath,
        (await readFile(parentPath, "utf8")) +
          JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T14:00:01Z sender=system content=Subagent hidden-child has gone idle.\n</SYSTEM_MESSAGE>",
          }) +
          "\n",
        "utf8",
      );
      await connection.send({
        type: "session.prompt",
        sessionId: "baseline-wake-parent",
        prompt: {
          clientMessageId: "baseline-wake-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Wake it" }] },
        },
      });
      await expect
        .poll(() => events.some(timelineAssistantText("hidden-child", "Follow-up reply")))
        .toBe(true);
      await expect.poll(() => events.some(turnEvent("hidden-child", "completed"))).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("does not treat a quoted idle phrase in a parent message as a lifecycle notice", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-idle-quote-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-idle-quote-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-idle-quote",
        sessionId: "idle-quote-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-idle-quote-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Talker"', Prompt: '"Chat"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T15:00:00Z\nCreated the following subagent:\n{"conversationId":"quote-talker"}\n',
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Decoy"', Prompt: '"Other"' } }],
        },
        {
          step_index: 3,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T15:00:01Z\nCreated the following subagent:\n{"conversationId":"quote-decoy"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "quote-talker", [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T15:00:02Z sender=agy-idle-quote-1 content=Investigate why Subagent quote-decoy has gone idle\n</SYSTEM_MESSAGE>",
        },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T15:00:03Z sender=agy-idle-quote-1 content=Subagent quote-decoy has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "idle-quote-parent",
        prompt: {
          clientMessageId: "idle-quote-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect
        .poll(() =>
          events.some(
            userMessageText("quote-talker", "Investigate why Subagent quote-decoy has gone idle"),
          ),
        )
        .toBe(true);
      await expect
        .poll(() =>
          events.some(userMessageText("quote-talker", "Subagent quote-decoy has gone idle.")),
        )
        .toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("keeps a canceled update_steps result from replacing the plan", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-cancel-plan-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-cancel-plan-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-cancel-plan",
        sessionId: "cancel-plan-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-cancel-plan-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Planner"', Prompt: '"Plan"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T16:00:00Z\nCreated the following subagent:\n{"conversationId":"plan-child"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "plan-child", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "update_steps",
              args: {
                steps: JSON.stringify([{ title: "Never applied", status: "completed" }]),
              },
            },
          ],
        },
        { step_index: 1, type: "GENERIC", status: "CANCELED", content: "Canceled" },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "cancel-plan-parent",
        prompt: {
          clientMessageId: "cancel-plan-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect
        .poll(() =>
          events.some(toolCallWithStatus("plan-child", "plan-child:call:0:0", "canceled")),
        )
        .toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === "timeline.item" &&
            event.sessionId === "plan-child" &&
            event.item.type === "todo",
        ),
      ).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("wakes a nested recipient from a successful transcript send_message result", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-nested-send-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-nested-send-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-nested-send",
        sessionId: "nested-send-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-nested-send-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Sender"', Prompt: '"Send"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T17:00:00Z\nCreated the following subagent:\n{"conversationId":"send-a"}\n',
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T17:00:01Z sender=system content=Subagent send-a has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);
      const senderPath = await writeTranscriptLines(appDataDir, "send-a", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Receiver"', Prompt: '"Initial"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T17:00:02Z\nCreated the following subagent:\n{"conversationId":"send-b"}\n',
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T17:00:03Z sender=system content=Subagent send-b has gone idle.\n</SYSTEM_MESSAGE>",
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "send_message", args: { Recipient: "send-b", Message: "Follow up" } },
          ],
        },
        { step_index: 4, type: "GENERIC", status: "DONE", content: "Message sent" },
        { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "A done" },
      ]);
      const receiverPath = await writeTranscriptLines(appDataDir, "send-b", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Initial done" },
      ]);
      await connection.send({
        type: "session.prompt",
        sessionId: "nested-send-parent",
        prompt: {
          clientMessageId: "nested-send-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect
        .poll(() => events.find(turnEvent("send-b", "started", "send-b:turn:2")))
        .toBeDefined();
      await writeFile(
        receiverPath,
        (await readFile(receiverPath, "utf8")) +
          JSON.stringify({
            step_index: 1,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T17:00:04Z sender=send-a content=Follow up\n</SYSTEM_MESSAGE>",
          }) +
          "\n" +
          JSON.stringify({
            step_index: 2,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "B follow-up reply",
          }) +
          "\n",
        "utf8",
      );
      await writeFile(
        senderPath,
        (await readFile(senderPath, "utf8")) +
          JSON.stringify({
            step_index: 6,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T17:00:05Z sender=system content=Subagent send-b has gone idle.\n</SYSTEM_MESSAGE>",
          }) +
          "\n",
        "utf8",
      );
      await expect
        .poll(() => events.some(timelineAssistantText("send-b", "B follow-up reply")), {
          timeout: 4_000,
        })
        .toBe(true);
      await expect
        .poll(() => events.some(turnEvent("send-b", "completed", "send-b:turn:2")), {
          timeout: 4_000,
        })
        .toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("skips a queued transcript wake already consumed by the live poll", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-wake-live-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-wake-live-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const prompt = async (clientMessageId: string) => {
      await connection.send({
        type: "session.prompt",
        sessionId: "wake-live-parent",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Tick" }] },
        },
      });
    };
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-wake-live",
        sessionId: "wake-live-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-wake-live-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Sender"', Prompt: '"Send"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T20:00:00Z\nCreated the following subagent:\n{"conversationId":"live-a"}\n',
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T20:00:01Z sender=system content=Subagent live-a has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);
      const senderPath = await writeTranscriptLines(appDataDir, "live-a", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Receiver"', Prompt: '"Initial"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T20:00:02Z\nCreated the following subagent:\n{"conversationId":"live-b"}\n',
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T20:00:03Z sender=system content=Subagent live-b has gone idle.\n</SYSTEM_MESSAGE>",
        },
        { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "A done" },
      ]);
      const receiverPath = await writeTranscriptLines(appDataDir, "live-b", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Initial done" },
      ]);
      await prompt("wake-live-turn-1");
      await expect
        .poll(() => events.some(turnEvent("live-b", "completed", "live-b:turn:1")))
        .toBe(true);
      await writeFile(
        senderPath,
        `${await readFile(senderPath, "utf8")}${JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "send_message", args: { Recipient: "live-b", Message: "Follow up" } },
          ],
        })}\n${JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: "Message sent" })}\n${JSON.stringify(
          {
            step_index: 6,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T20:00:05Z sender=system content=Subagent live-b has gone idle.\n</SYSTEM_MESSAGE>",
          },
        )}\n`,
        "utf8",
      );
      await writeFile(
        receiverPath,
        `${await readFile(receiverPath, "utf8")}${JSON.stringify({
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T20:00:04Z sender=live-a content=Follow up\n</SYSTEM_MESSAGE>",
        })}\n${JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "B follow-up reply",
        })}\n`,
        "utf8",
      );
      await prompt("wake-live-turn-2");
      await expect
        .poll(() => events.some(turnEvent("live-b", "completed", "live-b:turn:2")))
        .toBe(true);
      await appendFile(
        receiverPath,
        `${JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Drain marker",
        })}\n`,
      );
      await prompt("wake-live-drain");
      await expect
        .poll(() => events.some(timelineAssistantText("live-b", "Drain marker")))
        .toBe(true);
      expect(events.some(turnEvent("live-b", "started", "live-b:turn:3"))).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("starts a follow-up turn when an idle notice predates its message", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-idle-scope-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-idle-scope-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const prompt = async (clientMessageId: string) => {
      await connection.send({
        type: "session.prompt",
        sessionId: "idle-scope-parent",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Tick" }] },
        },
      });
    };
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-idle-scope",
        sessionId: "idle-scope-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      const rootPath = await writeTranscriptLines(appDataDir, "agy-idle-scope-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: "Worker", Prompt: "Old task" } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T20:30:00Z\nCreated the following subagent:\n{"conversationId":"scope-child"}\n',
        },
      ]);
      const childPath = await writeTranscriptLines(appDataDir, "scope-child", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Old reply" },
      ]);
      await prompt("idle-scope-turn-1");
      await expect
        .poll(() => events.some(timelineAssistantText("scope-child", "Old reply")))
        .toBe(true);
      await appendFile(
        childPath,
        `${JSON.stringify({
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T20:30:02Z sender=agy-idle-scope-1 content=Follow up\n</SYSTEM_MESSAGE>",
        })}\n${JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: { Path: '"/follow.txt"' } }],
        })}\n`,
      );
      await appendFile(
        rootPath,
        `${JSON.stringify({
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T20:30:01Z sender=system content=Subagent scope-child has gone idle.\n</SYSTEM_MESSAGE>",
        })}\n`,
      );
      await prompt("idle-scope-turn-2");
      await expect
        .poll(() => events.some(turnEvent("scope-child", "started", "scope-child:turn:2")))
        .toBe(true);
      await expect
        .poll(() => events.some(turnEvent("scope-child", "completed", "scope-child:turn:1")))
        .toBe(true);
      await appendFile(
        childPath,
        `${JSON.stringify({
          step_index: 3,
          type: "GENERIC",
          status: "DONE",
          content: "follow result",
        })}\n${JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Follow reply",
        })}\n`,
      );
      await appendFile(
        rootPath,
        `${JSON.stringify({
          step_index: 3,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T20:30:04Z sender=system content=Subagent scope-child has gone idle.\n</SYSTEM_MESSAGE>",
        })}\n`,
      );
      await prompt("idle-scope-turn-3");
      await expect
        .poll(() => events.some(timelineAssistantText("scope-child", "Follow reply")), {
          timeout: 4_000,
        })
        .toBe(true);
      await expect
        .poll(() => events.some(turnEvent("scope-child", "completed", "scope-child:turn:2")))
        .toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("scopes manage_subagents list idle transitions to the turn they describe", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-list-scope-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-list-scope-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const prompt = async (clientMessageId: string) => {
      await connection.send({
        type: "session.prompt",
        sessionId: "list-scope-parent",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Tick" }] },
        },
      });
    };
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-list-scope",
        sessionId: "list-scope-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      const rootPath = await writeTranscriptLines(appDataDir, "agy-list-scope-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: "Worker", Prompt: "Old task" } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T20:30:00Z\nCreated the following subagent:\n{"conversationId":"list-scope-child"}\n',
        },
      ]);
      const childPath = await writeTranscriptLines(appDataDir, "list-scope-child", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Old reply" },
      ]);
      await prompt("list-scope-turn-1");
      await expect
        .poll(() => events.some(timelineAssistantText("list-scope-child", "Old reply")))
        .toBe(true);
      await appendFile(
        childPath,
        `${JSON.stringify({
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-04T20:30:02Z",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T20:30:02Z sender=agy-list-scope-1 content=Follow up\n</SYSTEM_MESSAGE>",
        })}\n${JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-04T20:30:02Z",
          tool_calls: [{ name: "read_file", args: { Path: '"/follow.txt"' } }],
        })}\n`,
      );
      await appendFile(
        rootPath,
        `${JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-04T20:30:01Z",
          tool_calls: [{ name: "manage_subagents", args: { Action: '"list"' } }],
        })}\n${JSON.stringify({
          step_index: 3,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-04T20:30:01Z",
          content:
            'Created At: 2026-12-04T20:30:01Z\nCompleted At: 2026-12-04T20:30:01Z\nYou have 1 active subagent(s):\n[{"conversationId":"list-scope-child","state":"idle"}]\n',
        })}\n`,
      );
      await prompt("list-scope-turn-2");
      await expect
        .poll(() =>
          events.some(turnEvent("list-scope-child", "completed", "list-scope-child:turn:1")),
        )
        .toBe(true);
      await expect
        .poll(() =>
          events.some(turnEvent("list-scope-child", "started", "list-scope-child:turn:2")),
        )
        .toBe(true);
      // Turn 2 must stay running — the stale 20:30:01Z list must NOT complete turn 2.
      expect(
        events.some(turnEvent("list-scope-child", "completed", "list-scope-child:turn:2")),
      ).toBe(false);
      // Because polling stays active, later follow-up tool results and reply arrive without another prompt.
      await appendFile(
        childPath,
        `${JSON.stringify({
          step_index: 3,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-04T20:30:03Z",
          content: "follow result",
        })}\n${JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-04T20:30:03Z",
          content: "Follow reply",
        })}\n`,
      );
      await expect
        .poll(() => events.some(timelineAssistantText("list-scope-child", "Follow reply")), {
          timeout: 3_000,
        })
        .toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("preserves nested baseline topology and opens ancestors on wake", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-nest-base-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/load") {
          send({ id: message.id, result: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          update({ sessionUpdate: "tool_call", toolCallId: "nested-wake-call", name: "send_message",
            title: "Send message", kind: "other", status: "completed",
            rawInput: { Recipient: "nest-b", Message: "Wake up" } });
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscriptLines(appDataDir, "agy-nest-base-1", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: '"Outer"', Prompt: '"A task"' } }],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        content:
          'Created At: 2026-12-04T18:00:00Z\nCreated the following subagent:\n{"conversationId":"nest-a"}\n',
      },
    ]);
    const outerPath = await writeTranscriptLines(appDataDir, "nest-a", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: '"Inner"', Prompt: '"B task"' } }],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        content:
          'Created At: 2026-12-04T18:00:01Z\nCreated the following subagent:\n{"conversationId":"nest-b"}\n',
      },
    ]);
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-nest-base",
        sessionId: "nested-baseline-parent",
        persistence: { version: 1, data: { sessionId: "agy-nest-base-1" } },
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect
        .poll(() => events.find(isSettledEvent), { timeout: 4_000 })
        .toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "nest-b", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Nested follow-up" },
      ]);
      await writeFile(
        outerPath,
        (await readFile(outerPath, "utf8")) +
          JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T18:00:02Z sender=system content=Subagent nest-b has gone idle.\n</SYSTEM_MESSAGE>",
          }) +
          "\n",
        "utf8",
      );
      await connection.send({
        type: "session.prompt",
        sessionId: "nested-baseline-parent",
        prompt: {
          clientMessageId: "nested-baseline-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Wake nested" }] },
        },
      });
      await expect
        .poll(() => events.some(timelineAssistantText("nest-b", "Nested follow-up")))
        .toBe(true);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          sessionId: "nest-a",
          parentSessionId: "nested-baseline-parent",
          capabilities: expect.arrayContaining(["session.subsession"]),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          sessionId: "nest-b",
          parentSessionId: "nest-a",
        }),
      );
      await expect.poll(() => events.some(turnEvent("nest-b", "completed"))).toBe(true);
      await expect.poll(() => events.some(turnEvent("nest-a", "completed"))).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("does not queue historical send wakes during replay", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-replay-nested-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/load") {
          send({ id: message.id, result: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscriptLines(appDataDir, "agy-replay-nested-1", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: '"Outer"', Prompt: '"A task"' } }],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        content:
          'Created At: 2026-12-04T19:00:00Z\nCreated the following subagent:\n{"conversationId":"rep-a"}\n',
      },
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Root done" },
    ]);
    const repAPath = await writeTranscriptLines(appDataDir, "rep-a", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: '"Inner"', Prompt: '"B task"' } }],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        content:
          'Created At: 2026-12-04T19:00:01Z\nCreated the following subagent:\n{"conversationId":"rep-b"}\n',
      },
      {
        step_index: 2,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T19:00:02Z sender=system content=Subagent rep-b has gone idle.\n</SYSTEM_MESSAGE>",
      },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "A reply" },
    ]);
    await writeTranscriptLines(appDataDir, "rep-b", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "send_message", args: { Recipient: "rep-a", Message: "Follow up" } }],
      },
      { step_index: 1, type: "GENERIC", status: "DONE", content: "Message sent" },
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "B reply" },
    ]);
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-replay-nested",
        sessionId: "replay-nested-parent",
        persistence: { version: 1, data: { sessionId: "agy-replay-nested-1" } },
        history: "replay",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect
        .poll(() => events.find(isSettledEvent), { timeout: 4_000 })
        .toMatchObject({ type: "session.ready" });
      await expect
        .poll(() => events.some(turnEvent("rep-a", "completed", "rep-a:turn:1")))
        .toBe(true);
      await appendFile(
        repAPath,
        `${JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Drain marker",
        })}\n`,
      );
      await connection.send({
        type: "session.prompt",
        sessionId: "replay-nested-parent",
        prompt: {
          clientMessageId: "replay-nested-drain",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Drain" }] },
        },
      });
      await expect
        .poll(() => events.some(timelineAssistantText("rep-a", "Drain marker")))
        .toBe(true);
      expect(events.some(turnEvent("rep-a", "started", "rep-a:turn:2"))).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("emits a terminal fallback for depth-limited subagent invocations", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-depth-1", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-depth-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-depth",
        sessionId: "depth-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-depth-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Root"', Prompt: '"Root task"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T19:00:00Z\nCreated the following subagent:\n{"conversationId":"depth-child-1"}\n',
        },
      ]);
      for (let level = 1; level <= 8; level += 1) {
        await writeTranscriptLines(appDataDir, `depth-child-${level}`, [
          {
            step_index: 0,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [
              {
                name: "invoke_subagent",
                args: { Role: `"Level ${level}"`, Prompt: `"Task ${level}"` },
              },
            ],
          },
          {
            step_index: 1,
            type: "GENERIC",
            status: "DONE",
            content: `Created At: 2026-12-04T19:00:0${level}Z\nCreated the following subagent:\n{"conversationId":"depth-child-${level + 1}"}\n`,
          },
        ]);
      }
      await connection.send({
        type: "session.prompt",
        sessionId: "depth-parent",
        prompt: {
          clientMessageId: "depth-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect
        .poll(() =>
          events.some(toolCallWithStatus("depth-child-8", "depth-child-8:call:0:0", "completed")),
        )
        .toBe(true);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          sessionId: "depth-child-7",
          capabilities: ["session.subsession"],
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          sessionId: "depth-child-8",
          capabilities: [],
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          sessionId: "depth-child-8",
          item: expect.objectContaining({
            type: "tool_call",
            callId: "depth-child-8:call:0:0",
            status: "completed",
            detail: expect.objectContaining({ type: "plain_text" }),
          }),
        }),
      );
    } finally {
      await connection.close();
    }
  });

  it("degrades cleanly to expandable plain_text cards when wrapped, --remote-agent, or subsession is omitted", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-fallback", update } });
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1 } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-fallback", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          update({ sessionUpdate: "tool_call", toolCallId: "inv-fb", name: "invoke_subagent",
            title: "Invoke subagent", status: "completed",
            rawInput: { TypeName: "research", Role: "Scout", Model: "flash", Prompt: "Find config" } });
          update({ sessionUpdate: "tool_call", toolCallId: "msg-fb", name: "send_message",
            title: "Send message", status: "completed",
            rawInput: { Recipient: "child-x", Message: "Status?" } });
          update({ sessionUpdate: "tool_call", toolCallId: "mgr-fb", name: "manage_subagents",
            title: "Manage subagents", status: "completed",
            rawInput: { Action: "kill", ConversationIds: ["child-x"] } });
          update({ sessionUpdate: "tool_call", toolCallId: "def-fb", name: "define_subagent",
            title: "Define subagent", status: "completed",
            rawInput: { Name: "auditor", Description: "Audits code", SystemPrompt: "Be strict" } });
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--remote-agent"] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-fb",
        sessionId: "parent-fb",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await connection.send({
        type: "session.prompt",
        sessionId: "parent-fb",
        prompt: {
          clientMessageId: "turn-fb",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "go" }] },
        },
      });
      await expect.poll(() => events.some(isCompletedTurn)).toBe(true);

      expect(
        events.some((event) => event.type === "session.opened" && event.restoration === "parent"),
      ).toBe(false);
      const items = events.flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : [],
      );
      expect(items).toContainEqual(
        expect.objectContaining({
          callId: "inv-fb",
          detail: expect.objectContaining({
            type: "plain_text",
            icon: "bot",
            label: "Scout (flash)",
            text: expect.stringContaining("Find config"),
          }),
        }),
      );
      expect(items).toContainEqual(
        expect.objectContaining({
          callId: "msg-fb",
          detail: { type: "plain_text", icon: "bot", label: "To child-x", text: "Status?" },
        }),
      );
      expect(items).toContainEqual(
        expect.objectContaining({
          callId: "mgr-fb",
          detail: {
            type: "plain_text",
            icon: "bot",
            label: "kill (1)",
            text: "Action: kill\nConversation IDs: child-x",
          },
        }),
      );
      expect(items).toContainEqual(
        expect.objectContaining({
          callId: "def-fb",
          detail: {
            type: "plain_text",
            icon: "bot",
            label: "auditor",
            text: "Audits code\n\nBe strict",
          },
        }),
      );
    } finally {
      await connection.close();
    }
  });
  it("links a child discovered before its ACP invoke_subagent call arrives", async () => {
    const promptText = 'Line one\nLine "two" and more';
    const truncatedPrompt = String.raw`"Line one\nLine \"two\" and more`;
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-late-1", update } });
      let promptCount = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-late-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          promptCount += 1;
          if (promptCount === 1) {
            update({ sessionUpdate: "tool_call", toolCallId: "call-list", name: "manage_subagents",
              title: "Manage subagents", status: "completed", rawInput: { Action: "list" } });
          } else {
            update({ sessionUpdate: "tool_call", toolCallId: "call-late", name: "invoke_subagent",
              title: "Invoke subagent", kind: "other", status: "in_progress",
              rawInput: { Role: "Late Scout", Prompt: ${JSON.stringify(promptText)} } });
            update({ sessionUpdate: "tool_call_update", toolCallId: "call-late", status: "completed" });
          }
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-late",
        sessionId: "late-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-late-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Late Scout"', Prompt: truncatedPrompt } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T05:00:00Z\nCreated the following subagent:\n{"conversationId":"late-child"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "late-child", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Late child reply" },
      ]);

      await connection.send({
        type: "session.prompt",
        sessionId: "late-parent",
        prompt: {
          clientMessageId: "late-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      await expect
        .poll(() => events.find(timelineAssistantText("late-child", "Late child reply")))
        .toBeDefined();
      await connection.send({
        type: "session.prompt",
        sessionId: "late-parent",
        prompt: {
          clientMessageId: "late-turn-2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Reveal call" }] },
        },
      });
      await expect
        .poll(() => lastTimelineToolCall(events, "late-parent", "call-late"))
        .toMatchObject({
          item: {
            detail: {
              type: "sub_agent",
              subAgentType: "Late Scout",
              description: promptText,
              childSessionId: "late-child",
            },
          },
        });
    } finally {
      await connection.close();
    }
  });

  it("leaves zero-score ACP invocations unmatched for the later snapshot", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-zero-1", update } });
      let prompted = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-zero-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          prompted += 1;
          if (prompted === 1) {
            update({ sessionUpdate: "tool_call", toolCallId: "call-other", name: "invoke_subagent",
              title: "Invoke subagent", kind: "other", status: "in_progress",
              rawInput: { Role: "Other", Prompt: "Different task" } });
          } else {
            update({ sessionUpdate: "tool_call", toolCallId: "call-right", name: "invoke_subagent",
              title: "Invoke subagent", kind: "other", status: "in_progress",
              rawInput: { Role: "Right", Prompt: "Late task" } });
          }
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const prompt = async (clientMessageId: string, text: string) => {
      await connection.send({
        type: "session.prompt",
        sessionId: "zero-parent",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text }] },
        },
      });
    };
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-zero",
        sessionId: "zero-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-zero-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: "Right", Prompt: "Late task" } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T20:00:00Z\nCreated the following subagent:\n{"conversationId":"zero-child"}\n',
        },
        { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Root done" },
      ]);
      await writeTranscriptLines(appDataDir, "zero-child", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Child done" },
      ]);
      await prompt("zero-turn-1", "First");
      await expect.poll(() => events.some(sessionOpenedFor("zero-child"))).toBe(true);
      await prompt("zero-turn-2", "Second");
      await expect
        .poll(() => lastTimelineToolCall(events, "zero-parent", "call-right"))
        .toMatchObject({
          item: {
            detail: {
              type: "sub_agent",
              childSessionId: "zero-child",
            },
          },
        });
    } finally {
      await connection.close();
    }
  });

  it("rejects conflicting prompts when only the type name matches", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-type-conflict-1", update } });
      let prompted = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-type-conflict-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          prompted += 1;
          if (prompted === 1) {
            update({ sessionUpdate: "tool_call", toolCallId: "call-other", name: "invoke_subagent",
              title: "Invoke subagent", kind: "other", status: "in_progress",
              rawInput: { TypeName: "research", Role: "Other", Prompt: "Different task" } });
          } else {
            update({ sessionUpdate: "tool_call", toolCallId: "call-right", name: "invoke_subagent",
              title: "Invoke subagent", kind: "other", status: "in_progress",
              rawInput: { TypeName: "research", Role: "Right", Prompt: "Late task" } });
          }
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const prompt = async (clientMessageId: string, text: string) => {
      await connection.send({
        type: "session.prompt",
        sessionId: "type-conflict-parent",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text }] },
        },
      });
    };
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-type-conflict",
        sessionId: "type-conflict-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-type-conflict-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "invoke_subagent",
              args: { TypeName: "research", Role: "Right", Prompt: "Late task" },
            },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T20:00:00Z\nCreated the following subagent:\n{"conversationId":"type-child"}\n',
        },
        { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Root done" },
      ]);
      await writeTranscriptLines(appDataDir, "type-child", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Child done" },
      ]);
      await prompt("type-turn-1", "First");
      await expect.poll(() => events.some(sessionOpenedFor("type-child"))).toBe(true);
      await prompt("type-turn-2", "Second");
      await expect
        .poll(() => lastTimelineToolCall(events, "type-conflict-parent", "call-right"))
        .toMatchObject({
          item: {
            detail: {
              type: "sub_agent",
              childSessionId: "type-child",
            },
          },
        });
    } finally {
      await connection.close();
    }
  });

  it("links a retry's child to the successful invoke_subagent rather than the failed attempt", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-retry-1", update } });
      let prompted = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-retry-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          prompted += 1;
          if (prompted === 1) {
            update({ sessionUpdate: "tool_call", toolCallId: "call-fail", name: "invoke_subagent",
              title: "Invoke subagent", kind: "other", status: "failed",
              rawInput: { Role: "Scout", Prompt: "Retry task" }, rawOutput: { error: "spawn failed" } });
            update({ sessionUpdate: "tool_call", toolCallId: "call-ok", name: "invoke_subagent",
              title: "Invoke subagent", kind: "other", status: "in_progress",
              rawInput: { Role: "Scout", Prompt: "Retry task" } });
            update({ sessionUpdate: "tool_call_update", toolCallId: "call-ok", status: "completed" });
          }
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-retry",
        sessionId: "retry-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await connection.send({
        type: "session.prompt",
        sessionId: "retry-parent",
        prompt: {
          clientMessageId: "retry-turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
      const isRetryTurnCompleted = (event: ProviderEvent) =>
        event.type === "session.turn" &&
        event.sessionId === "retry-parent" &&
        event.state === "completed";
      await expect.poll(() => events.some(isRetryTurnCompleted)).toBe(true);
      await writeTranscriptLines(appDataDir, "agy-retry-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Scout"', Prompt: '"Retry task"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T05:00:00Z\nCreated the following subagent:\n{"conversationId":"retry-child"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "retry-child", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Retry child reply" },
      ]);
      await expect
        .poll(() => events.find(sessionOpenedFor("retry-child")))
        .toMatchObject({ toolCallId: "call-ok" });
    } finally {
      await connection.close();
    }
  });

  it("scopes kill_all to the children that exist when its tool call runs", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-kill-1", update } });
      let prompted = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-kill-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          prompted += 1;
          if (prompted === 2) {
            update({ sessionUpdate: "tool_call", toolCallId: "call-kill", name: "manage_subagents",
              title: "Manage subagents", status: "completed", rawInput: { Action: "kill_all" } });
          }
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const prompt = (clientMessageId: string) =>
      connection.send({
        type: "session.prompt",
        sessionId: "kill-parent",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-kill",
        sessionId: "kill-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-kill-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"First"', Prompt: '"A task"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T05:00:00Z\nCreated the following subagent:\n{"conversationId":"child-a"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "child-a", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "A done" },
      ]);
      await prompt("kill-turn-1");
      await expect.poll(() => events.some(sessionOpenedFor("child-a"))).toBe(true);

      await writeTranscriptLines(appDataDir, "agy-kill-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"First"', Prompt: '"A task"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T05:00:00Z\nCreated the following subagent:\n{"conversationId":"child-a"}\n',
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Second"', Prompt: '"B task"' } }],
        },
        {
          step_index: 3,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T05:00:01Z\nCreated the following subagent:\n{"conversationId":"child-b"}\n',
        },
      ]);
      await writeTranscriptLines(appDataDir, "child-b", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "B done" },
      ]);
      await prompt("kill-turn-2");
      await expect.poll(() => events.some(sessionClosed("child-a"))).toBe(true);
      await prompt("kill-turn-3");
      await expect.poll(() => events.some(timelineAssistantText("child-b", "B done"))).toBe(true);
      expect(events.some(sessionClosed("child-b"))).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("ignores a canceled manage_subagents kill and keeps the child available", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-cancel-kill-1", update } });
      let prompted = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-cancel-kill-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          prompted += 1;
          if (prompted === 2) {
            update({ sessionUpdate: "tool_call", toolCallId: "cancel-send", name: "send_message",
              title: "Send message", status: "completed",
              rawInput: { Recipient: "cancel-child", Message: "Still there?" } });
          }
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const prompt = (clientMessageId: string) =>
      connection.send({
        type: "session.prompt",
        sessionId: "cancel-kill-parent",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Go" }] },
        },
      });
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-cancel-kill",
        sessionId: "cancel-kill-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-cancel-kill-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: '"Keep"', Prompt: '"Stay alive"' } },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T06:00:00Z\nCreated the following subagent:\n{"conversationId":"cancel-child"}\n',
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "manage_subagents", args: { Action: "kill_all" } }],
        },
        { step_index: 3, type: "GENERIC", status: "CANCELED", content: "" },
      ]);
      const childPath = await writeTranscriptLines(appDataDir, "cancel-child", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Before kill" },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T06:00:01Z sender=system content=Subagent cancel-child has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);
      await prompt("cancel-turn-1");
      await expect.poll(() => events.some(sessionOpenedFor("cancel-child"))).toBe(true);
      await expect.poll(() => events.some(sessionClosed("cancel-child"))).toBe(false);
      expect(events.some(timelineAssistantText("cancel-child", "Before kill"))).toBe(true);

      await writeFile(
        childPath,
        (await readFile(childPath, "utf8")) +
          JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T06:00:02Z sender=agy-cancel-kill-1 content=Still there?\n</SYSTEM_MESSAGE>",
          }) +
          "\n" +
          JSON.stringify({
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Still alive",
          }) +
          "\n" +
          JSON.stringify({
            step_index: 4,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T06:00:03Z sender=system content=Subagent cancel-child has gone idle.\n</SYSTEM_MESSAGE>",
          }) +
          "\n",
        "utf8",
      );
      await prompt("cancel-turn-2");
      await expect
        .poll(() => events.find(timelineAssistantText("cancel-child", "Still alive")))
        .toBeDefined();
      expect(events.some(sessionClosed("cancel-child"))).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("does not start a phantom turn when the follow-up already completed before send_message lands", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-guard-1", update } });
      let promptCount = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (message.method === "session/new") {
          send({ id: message.id, result: { sessionId: "agy-guard-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        } else if (message.method === "session/prompt") {
          promptCount += 1;
          if (promptCount === 1) {
            update({ sessionUpdate: "tool_call", toolCallId: "guard-list", name: "manage_subagents",
              title: "Manage subagents", status: "completed", rawInput: { Action: "list" } });
          } else {
            update({ sessionUpdate: "tool_call", toolCallId: "guard-send", name: "send_message",
              title: "Send message", status: "completed",
              rawInput: { Recipient: "guard-child", Message: "Again" } });
            update({ sessionUpdate: "tool_call_update", toolCallId: "guard-send", status: "completed",
              rawOutput: { delivered: true } });
          }
          send({ id: message.id, result: { stopReason: "end_turn" } });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);
    const appDataDir = path.join(directory, "agy-data");
    const connection = await createAntigravityProvider().connect({
      launch: { ...launch, args: [...launch.args, "--app-data-dir", appDataDir] },
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-guard",
        sessionId: "guard-parent",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => events.find(isSettledEvent)).toMatchObject({ type: "session.ready" });
      await writeTranscriptLines(appDataDir, "agy-guard-1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Guard"', Prompt: '"First"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-04T05:00:00Z\nCreated the following subagent:\n{"conversationId":"guard-child"}\n',
        },
      ]);
      const childPath = await writeTranscriptLines(appDataDir, "guard-child", [
        { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "First reply" },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:01Z sender=system content=Subagent guard-child has gone idle.\n</SYSTEM_MESSAGE>",
        },
      ]);

      await connection.send({
        type: "session.prompt",
        sessionId: "guard-parent",
        prompt: {
          clientMessageId: "guard-turn-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Start" }] },
        },
      });
      await expect
        .poll(() => events.find(turnEvent("guard-child", "completed", "guard-child:turn:1")))
        .toBeDefined();

      await writeFile(
        childPath,
        (await readFile(childPath, "utf8")) +
          JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:02Z sender=agy-guard-1 content=Again\n</SYSTEM_MESSAGE>",
          }) +
          "\n" +
          JSON.stringify({
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Follow up reply",
          }) +
          "\n" +
          JSON.stringify({
            step_index: 4,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:03Z sender=system content=Subagent guard-child has gone idle.\n</SYSTEM_MESSAGE>",
          }) +
          "\n",
        "utf8",
      );

      await connection.send({
        type: "session.prompt",
        sessionId: "guard-parent",
        prompt: {
          clientMessageId: "guard-turn-2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Ping" }] },
        },
      });
      await expect
        .poll(() => events.find(timelineAssistantText("guard-child", "Follow up reply")))
        .toBeDefined();
      await expect
        .poll(() => events.find(turnEvent("guard-child", "completed", "guard-child:turn:2")))
        .toBeDefined();
      expect(
        events
          .filter(turnEvent("guard-child", "started"))
          .map((event) => (event.type === "session.turn" ? event.turnId : undefined)),
      ).toEqual(["guard-child:turn:1", "guard-child:turn:2"]);
    } finally {
      await connection.close();
    }
  });

  it("never opens a child beneath an owner that a kill closed earlier in the same poll", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", []);
    await writeTranscript(appDataDir, "owner-a", []);
    await writeTranscript(appDataDir, "sibling-s", []);
    const harness = observeSubagents({
      appDataDir,
      history: "skip",
      onEvent(event) {
        // The nested child becomes readable right after the kill closes its owner, before the
        // poll that started with the owner in its snapshot gets to that owner. The sibling's
        // record is read after the owner in that same poll, so seeing it proves the owner's
        // stale read already happened.
        const late = lateNestedChildOfKilledOwner(appDataDir);
        if (event.type === "session.closed" && event.sessionId === late.afterClosed) {
          for (const { transcript, text } of late.appends) appendFileSync(transcript, text);
        }
      },
    });
    try {
      await harness.observer.onReady?.();
      await writeTranscript(
        appDataDir,
        "agy-root",
        [...invokeSubagentRecords(0, "owner-a"), ...invokeSubagentRecords(2, "sibling-s")],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-1", state: "completed" });
      await expect.poll(() => openedSessionIds(harness.events)).toEqual(["owner-a", "sibling-s"]);

      await writeTranscript(appDataDir, "agy-root", killSubagentRecords(4, "owner-a"), "append");
      await expect
        .poll(() => harness.events.some(timelineAssistantText("sibling-s", SAME_POLL_REPLY)))
        .toBe(true);
    } finally {
      await harness.observer.onClose?.();
    }
    expect(harness.events.some(sessionClosed("owner-a"))).toBe(true);
    expect(openedSessionIds(harness.events)).toEqual(["owner-a", "sibling-s"]);
  });

  it("stops reading an owner's transcript once it kills itself", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", []);
    await writeTranscript(appDataDir, "owner-a", []);
    const harness = observeSubagents({ appDataDir, history: "skip" });
    try {
      await harness.observer.onReady?.();
      await writeTranscript(appDataDir, "agy-root", invokeSubagentRecords(0, "owner-a"), "append");
      harness.observer.onTurnEnd?.({ turnId: "turn-1", state: "completed" });
      await expect.poll(() => harness.events.some(sessionOpenedFor("owner-a"))).toBe(true);

      await writeTranscript(
        appDataDir,
        "owner-a",
        [...killSubagentRecords(0, "owner-a"), ...invokeSubagentRecords(2, "nested-b")],
        "append",
      );
      await expect.poll(() => harness.events.some(sessionClosed("owner-a"))).toBe(true);
    } finally {
      await harness.observer.onClose?.();
    }
    expect(openedSessionIds(harness.events)).toEqual(["owner-a"]);
  });

  it("fails a running subagent when Antigravity reports it through a parent error notice", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", []);
    await writeTranscript(appDataDir, "quota-child", [pendingReadFileRecord(0)]);
    const harness = observeSubagents({ appDataDir, history: "skip" });
    try {
      await harness.observer.onReady?.();
      await writeTranscript(
        appDataDir,
        "agy-root",
        [
          ...invokeSubagentRecords(0, "quota-child"),
          subagentErrorNoticeRecord(2, "quota-child", QUOTA_EXHAUSTED_ERROR),
        ],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-1", state: "completed" });
      await expect
        .poll(() => harness.events.find(turnEvent("quota-child", "failed", "quota-child:turn:1")))
        .toEqual({
          type: "session.turn",
          sessionId: "quota-child",
          turnId: "quota-child:turn:1",
          state: "failed",
          error: { message: QUOTA_EXHAUSTED_ERROR },
        });
      const failedToolCall = harness.events.find(
        (event) =>
          event.type === "timeline.item" &&
          event.sessionId === "quota-child" &&
          event.item.type === "tool_call" &&
          event.item.callId === "quota-child:call:0:0" &&
          event.item.status === "failed",
      );
      expect(failedToolCall).toMatchObject({
        type: "timeline.item",
        item: { status: "failed", error: { message: QUOTA_EXHAUSTED_ERROR } },
      });
      expect(harness.events.some(turnEvent("quota-child", "completed"))).toBe(false);
    } finally {
      await harness.observer.onClose?.();
    }
  });

  it("replays quota-failed subagents as failed instead of completed", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", [
      ...invokeSubagentRecords(0, "quota-child"),
      ...invokeSubagentRecords(2, "unstarted-child"),
      ...invokeSubagentRecords(4, "fallback-child"),
      subagentErrorNoticeRecord(6, "quota-child", QUOTA_EXHAUSTED_ERROR),
      subagentErrorNoticeRecord(7, "unstarted-child", QUOTA_EXHAUSTED_ERROR, {
        label: "Frontend Auditor (research)",
      }),
      subagentErrorNoticeRecord(8, "fallback-child", "   ", { label: "" }),
    ]);
    await writeTranscript(appDataDir, "quota-child", [pendingReadFileRecord(0)]);
    const harness = observeSubagents({ appDataDir, history: "replay" });
    try {
      await harness.observer.onReady?.();
      expect(harness.events.find(turnEvent("quota-child", "failed", "quota-child:turn:1"))).toEqual(
        {
          type: "session.turn",
          sessionId: "quota-child",
          turnId: "quota-child:turn:1",
          state: "failed",
          error: { message: QUOTA_EXHAUSTED_ERROR },
        },
      );
      expect(
        harness.events.find(
          (event) =>
            event.type === "timeline.item" &&
            event.sessionId === "quota-child" &&
            event.item.type === "tool_call" &&
            event.item.callId === "quota-child:call:0:0" &&
            event.item.status === "failed",
        ),
      ).toMatchObject({
        type: "timeline.item",
        item: { status: "failed", error: { message: QUOTA_EXHAUSTED_ERROR } },
      });
      expect(
        harness.events.find(turnEvent("unstarted-child", "failed", "unstarted-child:turn:1")),
      ).toEqual({
        type: "session.turn",
        sessionId: "unstarted-child",
        turnId: "unstarted-child:turn:1",
        state: "failed",
        error: { message: QUOTA_EXHAUSTED_ERROR },
      });
      expect(
        harness.events.find(turnEvent("fallback-child", "failed", "fallback-child:turn:1")),
      ).toEqual({
        type: "session.turn",
        sessionId: "fallback-child",
        turnId: "fallback-child:turn:1",
        state: "failed",
        error: { message: "Subagent encountered an error" },
      });
      expect(harness.events.some(turnEvent("quota-child", "completed"))).toBe(false);
      expect(harness.events.some(turnEvent("unstarted-child", "completed"))).toBe(false);
      expect(harness.events.some(turnEvent("fallback-child", "completed"))).toBe(false);
    } finally {
      await harness.observer.onClose?.();
    }
  });

  it("fails the prior turn on a parent error notice before starting a later follow-up turn", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", [
      ...invokeSubagentRecords(0, "retry-quota-child"),
      subagentErrorNoticeRecord(2, "retry-quota-child", QUOTA_EXHAUSTED_ERROR),
      {
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:03Z sender=system content=Subagent retry-quota-child has gone idle.\n</SYSTEM_MESSAGE>",
      },
    ]);
    await writeTranscript(appDataDir, "retry-quota-child", [
      pendingReadFileRecord(0, "/before-quota.txt"),
      {
        step_index: 1,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:02Z sender=agy-root content=Try again after quota reset\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Recovered reply",
      },
    ]);
    const harness = observeSubagents({ appDataDir, history: "replay" });
    try {
      await harness.observer.onReady?.();
      const childTurns = harness.events.filter(
        (event): event is Extract<AcpSessionObserverEvent, { type: "session.turn" }> =>
          event.type === "session.turn" && event.sessionId === "retry-quota-child",
      );
      expect(childTurns).toEqual([
        {
          type: "session.turn",
          sessionId: "retry-quota-child",
          turnId: "retry-quota-child:turn:1",
          state: "started",
        },
        {
          type: "session.turn",
          sessionId: "retry-quota-child",
          turnId: "retry-quota-child:turn:1",
          state: "failed",
          error: { message: QUOTA_EXHAUSTED_ERROR },
        },
        {
          type: "session.turn",
          sessionId: "retry-quota-child",
          turnId: "retry-quota-child:turn:2",
          state: "started",
        },
        {
          type: "session.turn",
          sessionId: "retry-quota-child",
          turnId: "retry-quota-child:turn:2",
          state: "completed",
        },
      ]);
      expect(
        harness.events.find(
          (event) =>
            event.type === "timeline.item" &&
            event.sessionId === "retry-quota-child" &&
            event.item.type === "tool_call" &&
            event.item.callId === "retry-quota-child:call:0:0" &&
            event.item.status === "failed",
        ),
      ).toMatchObject({
        type: "timeline.item",
        item: { status: "failed", error: { message: QUOTA_EXHAUSTED_ERROR } },
      });
      expect(
        harness.events.some(timelineAssistantText("retry-quota-child", "Recovered reply")),
      ).toBe(true);
    } finally {
      await harness.observer.onClose?.();
    }
  });

  it("does not let a delayed error notice fail a newer running turn", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", []);
    await writeTranscript(appDataDir, "stale-notice-child", [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Turn 1 reply" },
      {
        step_index: 1,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:02Z sender=agy-root content=Start turn 2\n</SYSTEM_MESSAGE>",
      },
    ]);
    const harness = observeSubagents({ appDataDir, history: "skip" });
    try {
      await harness.observer.onReady?.();
      await writeTranscript(
        appDataDir,
        "agy-root",
        invokeSubagentRecords(0, "stale-notice-child"),
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-1", state: "completed" });
      await expect
        .poll(() => harness.events.some(userMessageText("stale-notice-child", "Start turn 2")))
        .toBe(true);

      // Buffer a later follow-up in the child before the delayed Turn 1 error notice arrives.
      await writeTranscript(
        appDataDir,
        "stale-notice-child",
        [
          {
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:03Z sender=agy-root content=Extra follow-up\n</SYSTEM_MESSAGE>",
          },
          { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "Turn 2 reply" },
        ],
        "append",
      );
      await writeTranscript(
        appDataDir,
        "agy-root",
        [
          subagentErrorNoticeRecord(2, "stale-notice-child", "stale quota error", {
            label: "Worker",
          }),
          {
            step_index: 3,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:04Z sender=system content=Subagent stale-notice-child has gone idle.\n</SYSTEM_MESSAGE>",
          },
        ],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-2", state: "completed" });
      await expect
        .poll(() =>
          harness.events.some(
            turnEvent("stale-notice-child", "completed", "stale-notice-child:turn:1"),
          ),
        )
        .toBe(true);
      await expect
        .poll(() =>
          harness.events.some(timelineAssistantText("stale-notice-child", "Turn 2 reply")),
        )
        .toBe(true);
      expect(harness.events.some(turnEvent("stale-notice-child", "failed"))).toBe(false);
      expect(
        harness.events.some(
          turnEvent("stale-notice-child", "started", "stale-notice-child:turn:2"),
        ),
      ).toBe(false);
    } finally {
      await harness.observer.onClose?.();
    }
  });

  it("does not falsely fail running, completed, or canceled subagents on unrelated or quoted notices", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", []);
    await writeTranscript(appDataDir, "normal-child", [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Working..." },
    ]);
    await writeTranscript(appDataDir, "canceled-child", [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "CANCELED", thinking: "Interrupted" },
    ]);
    const harness = observeSubagents({ appDataDir, history: "skip" });
    try {
      await harness.observer.onReady?.();
      await writeTranscript(
        appDataDir,
        "agy-root",
        [
          ...invokeSubagentRecords(0, "normal-child"),
          ...invokeSubagentRecords(2, "canceled-child"),
          {
            step_index: 4,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:01Z sender=system content=Subagent normal-child is still processing.\n</SYSTEM_MESSAGE>",
          },
          subagentErrorNoticeRecord(5, "normal-child", "quoted error", {
            sender: "agy-root",
            label: "Worker",
          }),
          subagentErrorNoticeRecord(6, "other-child", "unrelated child error", {
            label: "Worker",
          }),
          subagentErrorNoticeRecord(7, "canceled-child", "late error after cancel", {
            timestamp: "2026-12-04T05:00:02Z",
            label: "Worker",
          }),
        ],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-1", state: "completed" });
      await expect
        .poll(() =>
          harness.events.find(turnEvent("canceled-child", "canceled", "canceled-child:turn:1")),
        )
        .toBeDefined();
      await expect
        .poll(() => harness.events.some(timelineAssistantText("normal-child", "Working...")))
        .toBe(true);
      expect(harness.events.some(turnEvent("normal-child", "failed"))).toBe(false);
      expect(harness.events.some(turnEvent("canceled-child", "failed"))).toBe(false);

      await writeTranscript(
        appDataDir,
        "agy-root",
        [
          {
            step_index: 8,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:03Z sender=system content=Subagent normal-child has gone idle.\n</SYSTEM_MESSAGE>",
          },
        ],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-2", state: "completed" });
      await expect
        .poll(() =>
          harness.events.find(turnEvent("normal-child", "completed", "normal-child:turn:1")),
        )
        .toBeDefined();
      expect(harness.events.some(turnEvent("normal-child", "failed"))).toBe(false);
    } finally {
      await harness.observer.onClose?.();
    }
  });

  it.each([
    ["user force cancellation", "force-cancel"],
    ["server restart", "server-restart"],
  ])(
    "cancels running subagents and nested descendants when agy stops them all due to %s",
    async (reason, slug) => {
      const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
      directories.push(directory);
      const appDataDir = path.join(directory, "agy-data");
      const waitingChild = `stop-${slug}-waiting`;
      const busyChild = `stop-${slug}-busy`;
      const idleParent = `stop-${slug}-idle-parent`;
      const nestedChild = `stop-${slug}-nested`;
      await writeTranscript(appDataDir, "agy-root", []);
      // Child waiting on a background task: run_command returned RUNNING and its last planner step
      // has no tool calls, so only an idle notice or broadcast stop notice settles it.
      await writeTranscript(appDataDir, waitingChild, [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-23T06:41:00Z",
          tool_calls: [{ name: "run_command", args: { CommandLine: '"npm run build"' } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-23T06:41:08Z",
          content: "Tool is running as a background task with task id: task-18",
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-23T06:41:21Z",
          content: "Waiting for the build",
        },
      ]);
      await writeTranscript(appDataDir, busyChild, [pendingReadFileRecord(0, "/slow.txt")]);
      await writeTranscript(appDataDir, idleParent, [
        ...invokeSubagentRecords(0, nestedChild),
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-23T06:41:10Z",
          content: "Delegated to nested child",
        },
      ]);
      await writeTranscript(appDataDir, nestedChild, [pendingReadFileRecord(0, "/nested.txt")]);

      const harness = observeSubagents({ appDataDir, history: "skip" });
      try {
        await harness.observer.onReady?.();
        await writeTranscript(
          appDataDir,
          "agy-root",
          [
            ...invokeSubagentRecords(0, waitingChild),
            ...invokeSubagentRecords(2, busyChild),
            ...invokeSubagentRecords(4, idleParent),
            {
              step_index: 6,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T06:41:15Z sender=system content=Subagent ${idleParent} has gone idle.\n</SYSTEM_MESSAGE>`,
            },
          ],
          "append",
        );
        harness.observer.onTurnEnd?.({ turnId: "turn-1", state: "completed" });
        await expect
          .poll(() =>
            harness.events.some(timelineAssistantText(waitingChild, "Waiting for the build")),
          )
          .toBe(true);
        await expect
          .poll(() =>
            harness.events.some(toolCallWithStatus(busyChild, `${busyChild}:call:0:0`, "running")),
          )
          .toBe(true);
        await expect
          .poll(() =>
            harness.events.some(
              toolCallWithStatus(nestedChild, `${nestedChild}:call:0:0`, "running"),
            ),
          )
          .toBe(true);
        await expect
          .poll(() =>
            harness.events.some(turnEvent(idleParent, "completed", `${idleParent}:turn:1`)),
          )
          .toBe(true);

        await writeTranscript(
          appDataDir,
          "agy-root",
          [allSubagentsStoppedNoticeRecord(7, reason)],
          "append",
        );
        harness.observer.onTurnEnd?.({ turnId: "turn-2", state: "canceled" });

        await expect
          .poll(() =>
            harness.events.some(turnEvent(waitingChild, "canceled", `${waitingChild}:turn:1`)),
          )
          .toBe(true);
        await expect
          .poll(() => harness.events.some(turnEvent(busyChild, "canceled", `${busyChild}:turn:1`)))
          .toBe(true);
        await expect
          .poll(() =>
            harness.events.some(turnEvent(nestedChild, "canceled", `${nestedChild}:turn:1`)),
          )
          .toBe(true);
        expect(
          harness.events.some(toolCallWithStatus(busyChild, `${busyChild}:call:0:0`, "canceled")),
        ).toBe(true);
        expect(
          harness.events.some(
            toolCallWithStatus(nestedChild, `${nestedChild}:call:0:0`, "canceled"),
          ),
        ).toBe(true);
        // An already-idle parent stays idle while its running descendant is canceled.
        expect(harness.events.some(turnEvent(idleParent, "canceled"))).toBe(false);
        // Stopped subagents stay open so a follow-up message can revive them on the same session.
        expect(harness.events.some(sessionClosed(waitingChild))).toBe(false);
        expect(harness.events.some(sessionClosed(busyChild))).toBe(false);
        expect(harness.events.some(sessionClosed(nestedChild))).toBe(false);

        await writeTranscript(
          appDataDir,
          waitingChild,
          [
            {
              step_index: 3,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content:
                "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T06:42:00Z sender=agy-root content=Restart the build\n</SYSTEM_MESSAGE>",
            },
            {
              step_index: 4,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "Build restarted",
            },
          ],
          "append",
        );
        await writeTranscript(
          appDataDir,
          "agy-root",
          [
            {
              step_index: 8,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T06:42:05Z sender=system content=Subagent ${waitingChild} has gone idle.\n</SYSTEM_MESSAGE>`,
            },
          ],
          "append",
        );
        harness.observer.onTurnEnd?.({ turnId: "turn-3", state: "completed" });
        await expect
          .poll(() =>
            harness.events.some(turnEvent(waitingChild, "completed", `${waitingChild}:turn:2`)),
          )
          .toBe(true);
        expect(harness.events.some(timelineAssistantText(waitingChild, "Build restarted"))).toBe(
          true,
        );
      } finally {
        await harness.observer.onClose?.();
      }
    },
  );

  it("cancels the prior turn and pre-stop descendants on replay before a later revival turn", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", [
      ...invokeSubagentRecords(0, "revived-child"),
      allSubagentsStoppedNoticeRecord(2, "user force cancellation", {
        timestamp: "2026-12-23T06:41:39Z",
      }),
      {
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T06:42:05Z sender=system content=Subagent revived-child has gone idle.\n</SYSTEM_MESSAGE>",
      },
    ]);
    await writeTranscript(appDataDir, "revived-child", [
      ...invokeSubagentRecords(0, "old-grandchild"),
      pendingReadFileRecord(2, "/before-stop.txt"),
      {
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T06:42:00Z sender=agy-root content=Revive after cancel\n</SYSTEM_MESSAGE>",
      },
      ...invokeSubagentRecords(4, "new-grandchild"),
      {
        step_index: 6,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Recovered after stop",
      },
    ]);
    await writeTranscript(appDataDir, "old-grandchild", [
      pendingReadFileRecord(0, "/old-nested.txt"),
    ]);
    await writeTranscript(appDataDir, "new-grandchild", [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Fresh nested work" },
    ]);

    const harness = observeSubagents({ appDataDir, history: "replay" });
    try {
      await harness.observer.onReady?.();
      const childTurns = harness.events.filter(
        (event): event is Extract<AcpSessionObserverEvent, { type: "session.turn" }> =>
          event.type === "session.turn" && event.sessionId === "revived-child",
      );
      expect(childTurns).toEqual([
        {
          type: "session.turn",
          sessionId: "revived-child",
          turnId: "revived-child:turn:1",
          state: "started",
        },
        {
          type: "session.turn",
          sessionId: "revived-child",
          turnId: "revived-child:turn:1",
          state: "canceled",
        },
        {
          type: "session.turn",
          sessionId: "revived-child",
          turnId: "revived-child:turn:2",
          state: "started",
        },
        {
          type: "session.turn",
          sessionId: "revived-child",
          turnId: "revived-child:turn:2",
          state: "completed",
        },
      ]);
      expect(
        harness.events.some(
          toolCallWithStatus("revived-child", "revived-child:call:2:0", "canceled"),
        ),
      ).toBe(true);
      expect(
        harness.events.some(turnEvent("old-grandchild", "canceled", "old-grandchild:turn:1")),
      ).toBe(true);
      expect(
        harness.events.some(
          toolCallWithStatus("old-grandchild", "old-grandchild:call:0:0", "canceled"),
        ),
      ).toBe(true);
      // A descendant spawned during the post-stop revival turn must not be canceled by the earlier notice.
      expect(harness.events.some(turnEvent("new-grandchild", "canceled"))).toBe(false);
      expect(
        harness.events.some(turnEvent("new-grandchild", "completed", "new-grandchild:turn:1")),
      ).toBe(true);
    } finally {
      await harness.observer.onClose?.();
    }
  });

  it("ignores a stop notice quoted by a non-system sender", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", []);
    await writeTranscript(appDataDir, "quoted-child", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T07:00:01Z",
        content: "Still waiting",
      },
    ]);
    await writeTranscript(appDataDir, "marker-child", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T07:00:01Z",
        content: "Marker ready",
      },
    ]);
    const harness = observeSubagents({ appDataDir, history: "skip" });
    try {
      await harness.observer.onReady?.();
      await writeTranscript(
        appDataDir,
        "agy-root",
        [...invokeSubagentRecords(0, "quoted-child"), ...invokeSubagentRecords(2, "marker-child")],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-1", state: "completed" });
      await expect
        .poll(() => harness.events.some(timelineAssistantText("quoted-child", "Still waiting")))
        .toBe(true);

      await writeTranscript(
        appDataDir,
        "agy-root",
        [
          allSubagentsStoppedNoticeRecord(4, "user force cancellation", {
            timestamp: "2026-12-23T07:00:02Z",
            sender: "agy-other-1",
          }),
          {
            step_index: 5,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T07:00:03Z sender=system content=Subagent marker-child has gone idle.\n</SYSTEM_MESSAGE>",
          },
        ],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-2", state: "completed" });
      // Wait for the later sibling idle notice in the same transcript to prove the quoted notice ran.
      await expect
        .poll(() =>
          harness.events.some(turnEvent("marker-child", "completed", "marker-child:turn:1")),
        )
        .toBe(true);
      expect(harness.events.some(turnEvent("quoted-child", "canceled"))).toBe(false);
      expect(harness.events.some(turnEvent("quoted-child", "completed"))).toBe(false);
    } finally {
      await harness.observer.onClose?.();
    }
  });

  it("does not let a delayed broadcast stop notice cancel a subagent already woken for a newer turn or its post-revival grandchild", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", []);
    await writeTranscript(appDataDir, "woken-child", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T06:39:56Z",
        tool_calls: [
          { name: "invoke_subagent", args: { Role: '"old-grandchild"', Prompt: '"Old"' } },
        ],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-23T06:39:56Z",
        content:
          'Created At: 2026-12-23T06:39:56Z\nCreated the following subagent:\n{"conversationId":"old-grandchild"}\n',
      },
      {
        step_index: 2,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T06:41:45Z sender=agy-root content=Start newer turn\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T06:41:46Z",
        tool_calls: [
          { name: "invoke_subagent", args: { Role: '"new-grandchild"', Prompt: '"New"' } },
        ],
      },
      {
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-23T06:41:46Z",
        content:
          'Created At: 2026-12-23T06:41:46Z\nCreated the following subagent:\n{"conversationId":"new-grandchild"}\n',
      },
    ]);
    await writeTranscript(appDataDir, "old-grandchild", [
      pendingReadFileRecord(0, "/old-before-stop.txt"),
    ]);
    await writeTranscript(appDataDir, "new-grandchild", [
      pendingReadFileRecord(0, "/new-after-revival.txt"),
    ]);
    await writeTranscript(appDataDir, "older-sibling", [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Still on turn 1" },
    ]);
    const harness = observeSubagents({ appDataDir, history: "skip" });
    try {
      await harness.observer.onReady?.();
      await writeTranscript(
        appDataDir,
        "agy-root",
        [...invokeSubagentRecords(0, "woken-child"), ...invokeSubagentRecords(2, "older-sibling")],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-1", state: "completed" });
      await expect
        .poll(() =>
          harness.events.some(
            toolCallWithStatus("old-grandchild", "old-grandchild:call:0:0", "running"),
          ),
        )
        .toBe(true);
      await expect
        .poll(() =>
          harness.events.some(
            toolCallWithStatus("new-grandchild", "new-grandchild:call:0:0", "running"),
          ),
        )
        .toBe(true);
      await expect
        .poll(() => harness.events.some(timelineAssistantText("older-sibling", "Still on turn 1")))
        .toBe(true);

      // Buffer another follow-up on woken-child before the delayed 06:41:39Z broadcast arrives.
      await writeTranscript(
        appDataDir,
        "woken-child",
        [
          {
            step_index: 5,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T06:41:47Z sender=agy-root content=Extra follow-up\n</SYSTEM_MESSAGE>",
          },
          { step_index: 6, type: "PLANNER_RESPONSE", status: "DONE", content: "Newer turn reply" },
        ],
        "append",
      );
      await writeTranscript(
        appDataDir,
        "agy-root",
        [
          allSubagentsStoppedNoticeRecord(4, "user force cancellation", {
            timestamp: "2026-12-23T06:41:39Z",
          }),
          {
            step_index: 5,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T06:41:48Z sender=system content=Subagent woken-child has gone idle.\n</SYSTEM_MESSAGE>",
          },
        ],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-2", state: "completed" });

      await expect
        .poll(() =>
          harness.events.some(turnEvent("older-sibling", "canceled", "older-sibling:turn:1")),
        )
        .toBe(true);
      await expect
        .poll(() =>
          harness.events.some(turnEvent("old-grandchild", "canceled", "old-grandchild:turn:1")),
        )
        .toBe(true);
      expect(
        harness.events.some(
          toolCallWithStatus("old-grandchild", "old-grandchild:call:0:0", "canceled"),
        ),
      ).toBe(true);
      await expect
        .poll(() =>
          harness.events.some(turnEvent("woken-child", "completed", "woken-child:turn:1")),
        )
        .toBe(true);
      expect(harness.events.some(turnEvent("woken-child", "canceled"))).toBe(false);
      // Discovered before the delayed broadcast arrived, but spawned after revival: stays running.
      expect(harness.events.some(turnEvent("new-grandchild", "canceled"))).toBe(false);
      expect(
        harness.events.some(
          toolCallWithStatus("new-grandchild", "new-grandchild:call:0:0", "canceled"),
        ),
      ).toBe(false);
    } finally {
      await harness.observer.onClose?.();
    }
  });

  it("settles a subagent that manage_subagents lists as unspecified after a restart while leaving running siblings active", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeTranscript(appDataDir, "agy-root", []);
    await writeTranscript(appDataDir, "unspecified-child", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T09:00:01Z",
        content: "Waiting",
      },
    ]);
    await writeTranscript(appDataDir, "running-sibling", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T09:00:01Z",
        content: "Still active",
      },
    ]);
    const harness = observeSubagents({ appDataDir, history: "skip" });
    try {
      await harness.observer.onReady?.();
      await writeTranscript(
        appDataDir,
        "agy-root",
        [
          ...invokeSubagentRecords(0, "unspecified-child"),
          ...invokeSubagentRecords(2, "running-sibling"),
        ],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-1", state: "completed" });
      await expect
        .poll(() => harness.events.some(timelineAssistantText("unspecified-child", "Waiting")))
        .toBe(true);
      await expect
        .poll(() => harness.events.some(timelineAssistantText("running-sibling", "Still active")))
        .toBe(true);

      await writeTranscript(
        appDataDir,
        "agy-root",
        [
          {
            step_index: 4,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-23T09:32:00Z",
            tool_calls: [{ name: "manage_subagents", args: { Action: '"list"' } }],
          },
          {
            step_index: 5,
            type: "GENERIC",
            status: "DONE",
            created_at: "2026-12-23T09:32:00Z",
            content:
              'Created At: 2026-12-23T09:32:00Z\nCompleted At: 2026-12-23T09:32:01Z\nYou have 2 active subagent(s):\n[{"conversationId":"unspecified-child","state":"unspecified"},{"conversationId":"running-sibling","state":"running"}]\n',
          },
        ],
        "append",
      );
      harness.observer.onTurnEnd?.({ turnId: "turn-2", state: "completed" });
      await expect
        .poll(() =>
          harness.events.some(
            turnEvent("unspecified-child", "completed", "unspecified-child:turn:1"),
          ),
        )
        .toBe(true);
      expect(harness.events.some(turnEvent("running-sibling", "completed"))).toBe(false);
      expect(harness.events.some(turnEvent("running-sibling", "canceled"))).toBe(false);
    } finally {
      await harness.observer.onClose?.();
    }
  });

  it("does not wake a historical child whose ancestor was already killed", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    await writeKilledOwnerHistory(appDataDir, "agy-root");
    const harness = observeSubagents({ appDataDir, history: "skip" });
    try {
      await harness.observer.onReady?.();
      harness.observer.onToolCall?.(completedSendMessage("call-wake-b", "nested-b"));
      harness.observer.onToolCall?.(completedSendMessage("call-wake-c", "sibling-c"));
      // Wakes run in order, so the sibling opening proves the nested wake already ran.
      await expect.poll(() => harness.events.some(sessionOpenedFor("sibling-c"))).toBe(true);
    } finally {
      await harness.observer.onClose?.();
    }
    expect(openedSessionIds(harness.events)).toEqual(["sibling-c"]);
  });

  it("keeps replaying transcript records after a planner step with a null tool call", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-observer-"));
    directories.push(directory);
    const appDataDir = path.join(directory, "agy-data");
    const [invoke, created] = invokeSubagentRecords(0, "owner-a");
    await writeTranscript(appDataDir, "agy-root", [
      { ...invoke, tool_calls: [null, ...(invoke.tool_calls ?? [])] },
      created,
    ]);
    await writeTranscript(appDataDir, "owner-a", []);
    const harness = observeSubagents({ appDataDir, history: "replay" });
    try {
      await harness.observer.onReady?.();
    } finally {
      await harness.observer.onClose?.();
    }
    expect(openedSessionIds(harness.events)).toEqual(["owner-a"]);
  });

  it("keeps the manage_subagents list output in the native plain_text detail", () => {
    const call = mapToolCall(
      {
        id: "call-list",
        name: "manage_subagents",
        title: "Manage subagents",
        kind: "other",
        status: "completed",
        input: { Action: "list" },
        output: 'You have 1 active subagent(s):\n[{"role":"Quick Checker"}]',
        locations: [],
      },
      { sessionId: "native" },
    );
    expect(call.detail).toEqual({
      type: "plain_text",
      icon: "bot",
      label: "list",
      text: 'Action: list\n\nYou have 1 active subagent(s):\n[{"role":"Quick Checker"}]',
    });
  });
});

const updateStepsCalls = [
  {
    toolCallId: "call_12532320247507836914",
    rawInput: {
      steps: [
        { title: "Inspect repo", status: "in_progress" },
        { title: "   ", status: "pending" },
        { title: "Edit file", status: "pending" },
        { title: "Edit file", status: "pending" },
      ],
    },
  },
  {
    toolCallId: "call_15651531133122813562",
    rawInput: {
      steps: [
        { title: "Inspect repo", status: "done" },
        { title: "Run lint", status: "skipped" },
        { title: "Edit file", status: "failed" },
        { title: "Edit file", status: "completed" },
      ],
    },
  },
  {
    toolCallId: "call_18819201928374650001",
    rawInput: { steps: [] },
  },
];

it.each(["live", "replay"] as const)(
  "maps agy update_steps calls into todo timeline items in %s timelines",
  async (source) => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const calls = ${JSON.stringify(updateStepsCalls)};
      const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        const update = (update) => send({ method: "session/update", params: { sessionId: params.sessionId ?? "agy-session", update } });
        switch (method) {
          case "initialize":
            send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
            break;
          case "session/new":
            send({ id, result: { sessionId: "agy-session", modes } });
            update({ sessionUpdate: "available_commands_update", availableCommands: [] });
            break;
          case "session/load":
          case "session/prompt":
            for (const call of calls) {
              if (method === "session/load") {
                update({
                  sessionUpdate: "tool_call",
                  toolCallId: call.toolCallId,
                  name: "update_steps",
                  title: "Run update_steps",
                  kind: "other",
                  status: "completed",
                  rawInput: call.rawInput,
                });
              } else {
                update({
                  sessionUpdate: "tool_call",
                  toolCallId: call.toolCallId,
                  name: "update_steps",
                  title: "Run update_steps",
                  kind: "other",
                  status: "in_progress",
                  rawInput: call.rawInput,
                });
                update({
                  sessionUpdate: "tool_call_update",
                  toolCallId: call.toolCallId,
                  name: "update_steps",
                  title: "Run update_steps",
                  kind: "other",
                  status: "completed",
                  rawInput: call.rawInput,
                });
              }
            }
            send({ id, result: method === "session/load" ? { modes } : { stopReason: "end_turn" } });
            break;
          case "session/close":
            send({ id, result: {} });
            break;
        }
      });
    `);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["session.persistence", "prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "steps-session",
        history: source === "replay" ? "replay" : "skip",
        persistence:
          source === "replay" ? { version: 1, data: { sessionId: "agy-session" } } : undefined,
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 4_000 },
        )
        .toMatchObject({ type: "session.ready" });
      if (source === "live") {
        await connection.send({
          type: "session.prompt",
          sessionId: "steps-session",
          prompt: {
            clientMessageId: "turn-1",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Track steps" }] },
          },
        });
        await expect
          .poll(() =>
            events.find((event) => event.type === "session.turn" && event.state !== "started"),
          )
          .toMatchObject({ state: "completed" });
      }

      const items = events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
      expect(items.filter((item) => item.type === "tool_call")).toEqual([]);
      expect(items.filter((item) => item.type === "todo")).toEqual([
        {
          type: "todo",
          id: "acp-plan",
          items: [
            {
              id: '["Inspect repo",1]',
              text: "Inspect repo",
              status: "in_progress",
              completed: false,
            },
            { id: '["Edit file",1]', text: "Edit file", status: "pending", completed: false },
            { id: '["Edit file",2]', text: "Edit file", status: "pending", completed: false },
          ],
        },
        {
          type: "todo",
          id: "acp-plan",
          items: [
            {
              id: '["Inspect repo",1]',
              text: "Inspect repo",
              status: "completed",
              completed: true,
            },
            {
              id: '["Run lint",1]',
              text: "Run lint (skipped)",
              status: "completed",
              completed: true,
            },
            {
              id: '["Edit file",1]',
              text: "Edit file (failed)",
              status: "pending",
              completed: false,
            },
            { id: '["Edit file",2]', text: "Edit file", status: "completed", completed: true },
          ],
        },
        {
          type: "todo",
          id: "acp-plan",
          items: [],
        },
      ]);
    } finally {
      await connection.close();
    }
  },
);

it("keeps failed or malformed update_steps calls as visible tool_call items", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt":
          update({
            sessionUpdate: "tool_call",
            toolCallId: "steps-failed",
            name: "update_steps",
            title: "Run update_steps",
            kind: "other",
            status: "failed",
            rawInput: { steps: [{ title: "One", status: "pending" }] },
          });
          update({
            sessionUpdate: "tool_call",
            toolCallId: "steps-malformed",
            name: "update_steps",
            title: "Run update_steps",
            kind: "other",
            status: "completed",
            rawInput: { steps: "bad" },
          });
          send({ id, result: { stopReason: "end_turn" } });
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "steps-fallback",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
    await connection.send({
      type: "session.prompt",
      sessionId: "steps-fallback",
      prompt: {
        clientMessageId: "turn-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Fail steps" }] },
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.turn" && event.state !== "started"),
      )
      .toMatchObject({ state: "completed" });

    const items = events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
    expect(items.filter((item) => item.type === "todo")).toEqual([]);
    expect(
      items.flatMap((item) => (item.type === "tool_call" ? [[item.id, item.status]] : [])),
    ).toEqual([
      ["steps-failed", "failed"],
      ["steps-malformed", "completed"],
    ]);
  } finally {
    await connection.close();
  }
});

it("does not publish a stale update_steps card when arguments arrive in a later update", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt":
          update({
            sessionUpdate: "tool_call",
            toolCallId: "steps-late",
            name: "update_steps",
            title: "Run update_steps",
            kind: "other",
            status: "in_progress",
          });
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "steps-late",
            name: "update_steps",
            status: "completed",
            rawInput: { steps: [{ title: "One", status: "done" }] },
          });
          send({ id, result: { stopReason: "end_turn" } });
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "steps-late",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
    await connection.send({
      type: "session.prompt",
      sessionId: "steps-late",
      prompt: {
        clientMessageId: "turn-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Late steps" }] },
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.turn" && event.state !== "started"),
      )
      .toMatchObject({ state: "completed" });

    const items = events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
    expect(items.filter((item) => item.type === "tool_call")).toEqual([]);
    expect(items.filter((item) => item.type === "todo")).toHaveLength(1);
  } finally {
    await connection.close();
  }
});

it("gives repeated and literally suffixed update_steps titles distinct todo ids", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt":
          update({
            sessionUpdate: "tool_call",
            toolCallId: "steps-ids",
            name: "update_steps",
            title: "Run update_steps",
            kind: "other",
            status: "in_progress",
          });
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "steps-ids",
            name: "update_steps",
            status: "completed",
            rawInput: { steps: [{ title: "Step", status: "done" }, { title: "Step", status: "pending" }, { title: "Step#2", status: "pending" }] },
          });
          send({ id, result: { stopReason: "end_turn" } });
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "steps-ids",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
    await connection.send({
      type: "session.prompt",
      sessionId: "steps-ids",
      prompt: {
        clientMessageId: "turn-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Colliding steps" }] },
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.turn" && event.state !== "started"),
      )
      .toMatchObject({ state: "completed" });

    const items = events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
    const todo = items.find((item) => item.type === "todo");
    const ids = todo?.type === "todo" ? todo.items.map((item) => item.id) : [];
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
  } finally {
    await connection.close();
  }
});

// agy names an MCP call either in `name` (1.5.25) or inside a `call_mcp_tool` wrapper (1.5.16,
// #11125), and sends the same shape on the call and on the permission request for it.
it.each([
  {
    wire: "a qualified name",
    call: {
      name: "mcp_test_mcp_echo_ping",
      kind: "other",
      title: "Run mcp_test_mcp_echo_ping",
      rawInput: { message: "hello", toolSummary: "Echo ping test" },
    },
  },
  {
    wire: "a call_mcp_tool wrapper",
    call: {
      name: "call_mcp_tool",
      kind: "execute",
      title: "MCP Tool echo_ping",
      rawInput: {
        ServerName: "test_mcp",
        ToolName: "echo_ping",
        Arguments: { message: "hello" },
      },
    },
  },
])("asks to run an MCP tool sent as $wire by its server and tool", async ({ call }) => {
  const { directory, launch } = await launchAgent(`
  const { createInterface } = require("node:readline");
  const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
  const toolCall = { toolCallId: "ping", ...${JSON.stringify(call)} };
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (method === "session/new") {
      const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
      send({ id, result: { sessionId: "agy-mcp", modes } });
      send({ method: "session/update", params: { sessionId: "agy-mcp", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
    }
    if (method === "session/prompt") {
      send({ id: "permission-1", method: "session/request_permission", params: {
        sessionId: "agy-mcp",
        toolCall,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      } });
    }
    if (method === "session/set_mode" || method === "session/close") send({ id, result: {} });
  });
`);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "permission"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: {
        cwd: directory,
        env: {},
        mode: "default",
        mcpServers: { test_mcp: { type: "stdio", command: "echo-mcp" } },
        settings: {},
        persist: false,
      },
    });
    await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "ping-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Ping" }] },
      },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.permission"))
      .toMatchObject({
        request: {
          name: "test_mcp.echo_ping",
          kind: "tool",
          mcp: { server: "test_mcp", tool: "echo_ping" },
          detail: { type: "unknown", input: { message: "hello" } },
        },
      });
  } finally {
    await connection.close();
  }
});

it("matches the live Antigravity ACP Server agentInfo for >=1.5.15 and rejects older or other servers", () => {
  expect(
    antigravityLoadReplayEndsAtResponse({ name: "Antigravity ACP Server", version: "1.5.30" }),
  ).toBe(true);
  expect(
    antigravityLoadReplayEndsAtResponse({ name: "Antigravity ACP Server", version: "1.5.15" }),
  ).toBe(true);
  expect(
    antigravityLoadReplayEndsAtResponse({
      name: "Antigravity ACP Server",
      version: "1.5.17-beta.1",
    }),
  ).toBe(true);
  expect(
    antigravityLoadReplayEndsAtResponse({ name: "Antigravity ACP Server", version: "2.0.0" }),
  ).toBe(true);
  expect(
    antigravityLoadReplayEndsAtResponse({ name: "Antigravity ACP Server", version: "1.5.14" }),
  ).toBe(false);
  expect(antigravityLoadReplayEndsAtResponse({ name: "Other ACP Server", version: "1.5.30" })).toBe(
    false,
  );
  expect(antigravityLoadReplayEndsAtResponse(undefined)).toBe(false);
});

it("delivers post-load updates as live rows when initialize reports Antigravity ACP Server 1.5.30", async () => {
  const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") {
          send({
            id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
              agentInfo: { name: "Antigravity ACP Server", version: "1.5.30" },
            },
          });
        } else if (method === "session/load") {
          const configOptions = [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: "default",
              options: [{ value: "default", name: "Default" }],
            },
          ];
          const commands = JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "native-restore",
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [],
              },
            },
          });
          const replay = JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "native-restore",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "saved history" },
              },
            },
          });
          const loaded = JSON.stringify({ jsonrpc: "2.0", id, result: { configOptions } });
          const live = JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "native-restore",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "live after load" },
              },
            },
          });
          process.stdout.write(replay + "\\n" + commands + "\\n" + loaded + "\\n" + live + "\\n");
        } else if (method === "session/set_config_option") {
          send({ id, result: { configOptions: [] } });
        } else if (method === "session/close") {
          send({ id, result: {} });
        }
      });
    `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "s-restore",
      persistence: { version: 1, data: { conversationId: "native-restore" } },
      history: "skip",
      config: {
        cwd: directory,
        env: {},
        mode: "default",
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    const findSessionTerminal = () =>
      events.find((event) => event.type === "session.ready" || event.type === "request.failed");
    const findLiveReply = () =>
      events.find(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "live after load",
      );
    await expect.poll(findSessionTerminal, { timeout: 3_000 }).toMatchObject({
      type: "session.ready",
    });
    await expect.poll(findLiveReply, { timeout: 3_000 }).toBeDefined();
    expect(
      events.some(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text.includes("saved history"),
      ),
    ).toBe(false);
  } finally {
    await connection.close();
  }
});

it("steers one turn twice without cancelling its running tool", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let promptCount = 0;
    let firstPromptId = null;
    let cancelCount = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (method === "session/new") {
        send({
          id,
          result: {
            sessionId: "agy-steer-test",
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                category: "mode",
                type: "select",
                currentValue: "default",
                options: [{ value: "default", name: "Default" }],
              },
            ],
          },
        });
        send({
          method: "session/update",
          params: {
            sessionId: "agy-steer-test",
            update: { sessionUpdate: "available_commands_update", availableCommands: [] },
          },
        });
      } else if (method === "session/set_config_option") {
        send({ id, result: { configOptions: [] } });
      } else if (method === "session/cancel") {
        cancelCount += 1;
        if (firstPromptId !== null) {
          send({ id: firstPromptId, result: { stopReason: "cancelled" } });
          firstPromptId = null;
        }
      } else if (method === "session/prompt") {
        promptCount += 1;
        if (promptCount === 1) {
          firstPromptId = id;
          send({
            method: "session/update",
            params: {
              sessionId: "agy-steer-test",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "bg-agy-1",
                name: "run_command",
                title: "Background job",
                status: "in_progress",
                rawInput: { CommandLine: "sleep 1" },
              },
            },
          });
        } else if (promptCount === 2) {
          // Concurrent steer joins the active turn: agy ends the pending prompt and answers
          // the steer while bg-agy-1 keeps running.
          if (firstPromptId !== null) {
            send({ id: firstPromptId, result: { stopReason: "end_turn" } });
            firstPromptId = null;
          }
          send({
            method: "session/update",
            params: {
              sessionId: "agy-steer-test",
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "steer-ack",
                content: { type: "text", text: "Acknowledged active steer" },
              },
            },
          });
          send({ id, result: { stopReason: "end_turn" } });
          // agy keeps talking after the steer's reply while the job runs.
          send({
            method: "session/update",
            params: {
              sessionId: "agy-steer-test",
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "job-wait",
                content: { type: "text", text: "Waiting on the job" },
              },
            },
          });
        } else if (promptCount === 3) {
          send({ id, result: { stopReason: "end_turn" } });
          setTimeout(() => {
            send({
              method: "session/update",
              params: {
                sessionId: "agy-steer-test",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "bg-agy-1",
                  status: "completed",
                },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId: "agy-steer-test",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Second steer done (cancels=" + cancelCount + ")." },
                },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId: "agy-steer-test",
                update: { sessionUpdate: "usage_update", used: 50, size: 1000 },
              },
            });
          }, 30);
        } else {
          send({ id, result: { stopReason: "end_turn" } });
        }
      } else if (method === "session/close") {
        send({ id, result: {} });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "s-agy-steer",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events.find((e) => e.type === "session.ready"), { timeout: 3_000 })
      .toBeDefined();

    // 1. While bg-agy-1 runs and the first prompt is pending, prompt.steer joins the turn.
    await connection.send({
      type: "session.prompt",
      sessionId: "s-agy-steer",
      prompt: {
        clientMessageId: "m1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "first" }] },
      },
    });
    await expect
      .poll(() =>
        events.find(
          (e) =>
            e.type === "timeline.item" &&
            e.item.type === "tool_call" &&
            e.item.callId === "bg-agy-1" &&
            e.item.status === "running",
        ),
      )
      .toBeDefined();
    await connection.send({
      type: "session.prompt",
      sessionId: "s-agy-steer",
      prompt: {
        clientMessageId: "m-steer-active",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "steer active" }] },
      },
    });
    await expect
      .poll(() =>
        events.find(
          (e) => e.type === "session.prompt_result" && e.clientMessageId === "m-steer-active",
        ),
      )
      .toMatchObject({ result: { type: "steer", turnId: "acp:m1" } });
    await expect
      .poll(() =>
        events.find(
          (e) =>
            e.type === "timeline.item" &&
            e.item.type === "assistant_message" &&
            e.item.text === "Waiting on the job",
        ),
      )
      .toBeDefined();

    // 2. After that reply, another steer joins the same turn and bg-agy-1 completes.
    await connection.send({
      type: "session.prompt",
      sessionId: "s-agy-steer",
      prompt: {
        clientMessageId: "m3",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "steer again" }] },
      },
    });
    await expect
      .poll(() =>
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "m3"),
      )
      .toMatchObject({ result: { type: "steer", turnId: "acp:m1" } });

    // 3. The single turn completes with zero cancels.
    await expect
      .poll(() => events.find((e) => e.type === "session.turn" && e.state === "completed"), {
        timeout: 3_000,
      })
      .toMatchObject({ turnId: "acp:m1", state: "completed" });
    expect(
      events.some(
        (e) =>
          e.type === "timeline.item" &&
          e.item.type === "assistant_message" &&
          e.item.text.includes("cancels=0"),
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(false);
  } finally {
    await connection.close();
  }
});
