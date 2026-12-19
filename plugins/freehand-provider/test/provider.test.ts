import { describe, expect, it } from "vitest";
import { presentCatalog } from "../server/catalog.js";
import { historyToTimelineItems, stateToMetrics } from "../server/timeline.js";
import { createFreehandProvider } from "../server/provider.js";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";

describe("freehand-provider catalog", () => {
  it("maps models, efforts, and falls back to current model when models list is empty", () => {
    const catalog = presentCatalog(
      {
        models: [],
        current: "gpt-6.1-sol",
        efforts: { "gpt-6.1-sol": ["low", "medium", "high", "xhigh"] },
      },
      {
        model: "gpt-6.1-sol",
        reasoning_effort: "high",
        sessions: [],
      },
    );

    expect(catalog.defaultModel).toBe("gpt-6.1-sol");
    expect(catalog.defaultMode).toBe("full-access");
    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0]?.thinkingOptions?.map((o) => o.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(catalog.modes[0]).toMatchObject({
      id: "full-access",
      permissionTier: "dangerous",
      isUnattended: false,
    });
  });
});

describe("freehand-provider timeline & metrics", () => {
  it("maps history entries including bash shell tools, revert tokens, compaction, and context edits", () => {
    const items = historyToTimelineItems([
      { type: "user", text: "Check git status", n: 1 },
      { type: "thought", text: "Let me run git status." },
      {
        type: "tool",
        name: "bash",
        args: { command: "git status -sb" },
        output: "## main",
        done: true,
        ok: true,
      },
      { type: "context_edit", note: "Trimmed 2 old tool outputs" },
      { type: "compaction", note: "Compacted context" },
      { type: "assistant", text: "Working tree is clean." },
    ]);

    expect(items).toEqual([
      { type: "user_message", id: "fh:hist:0", text: "Check git status", revertToken: { n: 1 } },
      { type: "reasoning", id: "fh:hist:1", text: "Let me run git status." },
      {
        type: "tool_call",
        id: "fh:hist:2",
        callId: "fh:hist:2",
        name: "bash",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "git status -sb", output: "## main" },
      },
      {
        type: "notification",
        id: "fh:hist:3",
        level: "info",
        message: "Trimmed 2 old tool outputs",
      },
      { type: "compaction", id: "fh:hist:4", status: "completed", trigger: "auto" },
      { type: "assistant_message", id: "fh:hist:5", text: "Working tree is clean." },
    ]);
  });

  it("formats context and cost metrics with warning/danger thresholds", () => {
    const metrics = stateToMetrics({
      id: "s1",
      title: "",
      busy: false,
      stopping: false,
      archived: false,
      efforts: [],
      steer: true,
      context_tokens: 460_000,
      context_window: 500_000,
      cost: "$0.42",
    });

    expect(metrics).toEqual([
      { label: "Context", value: "460k / 500k (92%)", tone: "danger" },
      { label: "Cost", value: "$0.42", tone: "default" },
    ]);
  });
});

describe("freehand-provider end-to-end connection", () => {
  it("handles catalog, needs_trust, prompt streaming, steering, configure, rewind, sessions list, and archive", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "paseo-freehand-test-"));
    const fakeCli = path.join(tmp, "fake-freehand.mjs");

    const fakeScript = `
import { createServer } from "node:http";

if (process.argv.includes("--version")) {
  console.log("freehand 0.1.4");
  process.exit(0);
}

let trusted = false;
let archived = false;
let model = "gpt-6.1-sol";
let effort = "high";
const sseClients = new Set();

function sendSse(evt) {
  const frame = "data: " + JSON.stringify(evt) + "\\n\\n";
  for (const res of sseClients) res.write(frame);
}

function sessionState() {
  return {
    id: "fh-sess-1",
    title: "Demo",
    cwd: "${tmp.replace(/\\/g, "\\\\")}",
    busy: false,
    stopping: false,
    archived,
    model,
    reasoning_effort: effort,
    efforts: ["low", "medium", "high", "xhigh"],
    context_tokens: 12000,
    context_window: 500000,
    cost: "$0.03",
    steer: true,
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

  if (req.method === "GET" && url.pathname === "/api/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      models: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol", context_window: 500000 }],
      current: "gpt-6.1-sol",
      efforts: { "gpt-6.1-sol": ["low", "medium", "high", "xhigh"] },
    }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/state") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      version: "0.1.4",
      model,
      reasoning_effort: effort,
      sessions: [{ id: "fh-sess-1", cwd: "${tmp.replace(/\\/g, "\\\\")}", title: "Demo", model, asked: 1700000000, archived }],
    }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/commands") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ commands: [{ name: "review", description: "Review changes", kind: "builtin" }] }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/trust") {
    trusted = Boolean(body.trusted);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/sessions") {
    if (!trusted) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Trust folder?", code: "needs_trust" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "fh-sess-1" }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/sessions/fh-sess-1") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ state: sessionState(), history: [] }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/sessions/fh-sess-1/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write(": connected\\n\\n");
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/sessions/fh-sess-1/message") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ result: "started" }));
    setTimeout(() => {
      sendSse({ type: "reasoning", delta: "Thinking..." });
      sendSse({ type: "tool_start", name: "bash", args: { command: "echo hi" } });
      sendSse({ type: "tool_output", delta: "hi\\n" });
      sendSse({ type: "tool_end", name: "bash", output: "hi", ok: true });
      sendSse({ type: "text", delta: "Hello from Freehand!" });
      sendSse({ type: "turn_end", status: "replied", state: sessionState() });
    }, 15);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/sessions/fh-sess-1/config") {
    if (body.key === "model") model = body.value;
    if (body.key === "reasoning_effort") effort = body.value;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ state: sessionState() }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/sessions/fh-sess-1/rewind") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ state: sessionState(), history: [] }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/sessions/fh-sess-1/flag") {
    if (body.name === "archived") archived = Boolean(body.on);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ state: sessionState() }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/shutdown") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    setTimeout(() => process.exit(0), 10);
    return;
  }
  res.writeHead(404);
  res.end("{}");
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  console.log(JSON.stringify({ url: "http://127.0.0.1:" + port + "/?token=test-token", version: "0.1.4" }));
});
`;

    await writeFile(fakeCli, fakeScript, "utf8");

    const provider = createFreehandProvider();
    const launch = {
      command: process.execPath,
      args: [fakeCli],
      resolved: process.execPath,
      env: { ...process.env } as Record<string, string>,
    };

    const events: ProviderEvent[] = [];
    const waitFor = (predicate: (e: ProviderEvent) => boolean, timeoutMs = 5000) =>
      new Promise<ProviderEvent>((resolve, reject) => {
        const existing = events.find(predicate);
        if (existing) return resolve(existing);
        const timer = setTimeout(() => reject(new Error("Timed out waiting for event")), timeoutMs);
        const off = conn.onEvent((e) => {
          if (predicate(e)) {
            clearTimeout(timer);
            off();
            resolve(e);
          }
        });
      });

    const conn = await provider.connect({
      versions: [1],
      capabilities: [
        "prompt.message",
        "prompt.command",
        "prompt.image",
        "prompt.steer",
        "session.archive",
        "session.unarchive",
        "session.configure",
        "session.list",
        "session.metrics",
        "session.persistence",
        "session.revert.both",
        "session.revert.conversation",
        "session.revert.files",
      ],
      launch,
      client: { name: "paseo-test", version: "0.20.1" },
    });

    conn.onEvent((e) => events.push(e));

    try {
      conn.send({ type: "catalog", requestId: "req-cat", cwd: tmp });
      const catEvent = await waitFor((e) => e.type === "catalog" && e.requestId === "req-cat");
      expect(catEvent.type === "catalog" && catEvent.catalog.models[0]?.id).toBe("gpt-6.1-sol");

      conn.send({ type: "sessions", requestId: "req-list", cwd: tmp });
      const listEvent = await waitFor((e) => e.type === "sessions" && e.requestId === "req-list");
      expect(listEvent.type === "sessions" && listEvent.sessions[0]?.title).toBe("Demo");

      conn.send({
        type: "session.open",
        requestId: "req-open",
        sessionId: "paseo-s1",
        history: "replay",
        config: {
          cwd: tmp,
          env: {},
          mcpServers: {},
        },
      });
      await waitFor((e) => e.type === "session.ready" && e.requestId === "req-open");
      expect(events.some((e) => e.type === "session.commands")).toBe(true);

      conn.send({
        type: "session.prompt",
        sessionId: "paseo-s1",
        prompt: {
          clientMessageId: "msg-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Say hi" }] },
        },
      });
      await waitFor((e) => e.type === "session.turn" && e.state === "completed");
      expect(
        events.some(
          (e) =>
            e.type === "timeline.item" &&
            e.item.type === "tool_call" &&
            e.item.status === "completed" &&
            e.item.detail.type === "shell" &&
            e.item.detail.output === "hi",
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "timeline.item" &&
            e.item.type === "assistant_message" &&
            e.item.text === "Hello from Freehand!",
        ),
      ).toBe(true);

      conn.send({
        type: "session.configure",
        requestId: "req-cfg",
        sessionId: "paseo-s1",
        changes: { thinkingOption: "xhigh" },
      });
      await waitFor((e) => e.type === "request.completed" && e.requestId === "req-cfg");

      conn.send({
        type: "session.revert",
        requestId: "req-rev",
        sessionId: "paseo-s1",
        token: { n: 1 },
        scope: "both",
      });
      await waitFor((e) => e.type === "request.completed" && e.requestId === "req-rev");

      conn.send({
        type: "session.archive",
        requestId: "req-arch",
        persistence: { version: 1, data: { sessionId: "fh-sess-1" } },
      });
      await waitFor((e) => e.type === "request.completed" && e.requestId === "req-arch");

      conn.send({ type: "session.close", requestId: "req-close", sessionId: "paseo-s1" });
      await waitFor((e) => e.type === "request.completed" && e.requestId === "req-close");
    } finally {
      await conn.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
