import React, { type ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { useComposerEditingSession } from "@/composer/editing-session";
import { useComposerPromptLanguage } from "@/hooks/use-agent-autocomplete";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { PromptEditor, type PromptEditorProps, type PromptLanguage } from "@/rich-text";
import { HostRuntimeStore, HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { createTestIdleAgent } from "@/test/agent";
import { seedSessionWorkspaces } from "@/test/seed-session";
import {
  AgentCommandsProvider,
  useAutocompleteCommands,
  useComposerPluginCommands,
  useHandOffDraftPrompt,
  usePromptLanguage,
  type AgentCommandsClient,
  type DraftCommandTarget,
} from ".";
import { catalogFixture } from "@/plugins/catalog-fixture";

// One prompt language per chat: what the composer and the transcript read a prompt's names with.

const SERVER_ID = "prompt-language-server";
const WORKSPACE_ID = "ws-1";
const PLUGIN_ID = "notes-plugin";

const DRAFT: DraftCommandTarget = {
  status: "ready",
  config: { provider: "codex", cwd: "/repo" },
};
const UNCONFIGURED_DRAFT: DraftCommandTarget = { status: "needs-provider" };

const APPEARANCE: PromptEditorProps["appearance"] = {
  fontFamily: "monospace",
  fontSize: 16,
  lineHeight: 20,
  textColor: "#111111",
  placeholderColor: "#888888",
  caretColor: "#111111",
  selectionColor: "#bbddff",
};

const PROMPT_SIZE = { width: 600 };
const noop = () => {};

type ListedCommand = Awaited<ReturnType<DaemonClient["listCommands"]>>["commands"][number];

function skill(name: string, description = ""): ListedCommand {
  return { name, description, argumentHint: "", kind: "skill" };
}

/** A host that answers each command request when the test says, and counts them. */
function createCommandHost() {
  const requests: string[] = [];
  const answers = new Map<string, ListedCommand[] | Error>();
  const waiting = new Map<string, Array<() => void>>();
  const connection = createHostConnection();
  const listCommands = async ({
    agentId,
    draftConfig,
  }: Parameters<AgentCommandsClient["listCommands"]>[0]) => {
    const target = draftConfig ? "draft" : agentId;
    requests.push(target);
    if (!answers.has(target)) {
      await new Promise<void>((resolve) => {
        waiting.set(target, [...(waiting.get(target) ?? []), resolve]);
      });
    }
    const answer = answers.get(target) ?? [];
    const failed = answer instanceof Error;
    return {
      requestId: "commands",
      agentId,
      commands: failed ? [] : answer,
      error: failed ? answer.message : null,
    };
  };
  return {
    requests,
    connection,
    client: createConnectedHostClient({
      serverId: SERVER_ID,
      connection,
      // The app always passes the options object, never the client's bare agent id.
      answers: { listCommands: listCommands as DaemonClient["listCommands"] },
    }),
    /** Answers this and every later request for `target`. */
    answer(target: string, answer: ListedCommand[] | Error) {
      answers.set(target, answer);
      for (const resolve of waiting.get(target) ?? []) resolve();
      waiting.delete(target);
    },
  };
}

type CommandHost = ReturnType<typeof createCommandHost>;

interface Scene {
  host: CommandHost;
  runtime: HostRuntimeStore;
  queryClient: QueryClient;
}

const runtimes: HostRuntimeStore[] = [];
/** Each language a probe rendered with, by the probe's name. */
let rendered: Array<{ by: string; language: PromptLanguage }> = [];
/** The plugin commands the composer last offered in its menu. */
let offered: string[] = [];
let listed: { names: string; language: PromptLanguage } | null = null;

beforeEach(() => {
  vi.stubGlobal("React", React);
  rendered = [];
  offered = [];
  listed = null;
});

afterEach(() => {
  cleanup();
  pluginRegistry.removeHost(SERVER_ID);
  pluginExecutionApprovals.clearHost(SERVER_ID);
  useSessionStore.getState().clearSession(SERVER_ID);
  for (const runtime of runtimes.splice(0)) runtime.dispose();
  vi.unstubAllGlobals();
});

async function createScene(): Promise<Scene> {
  const host = createCommandHost();
  const runtime = await connectHostRuntime({ serverId: SERVER_ID, client: host.client });
  runtimes.push(runtime);
  const queryClient = new QueryClient();
  return { host, runtime, queryClient };
}

/** A plugin that adds `/notes`, `/clear` and `/review` to every workspace, and `/assign` to agents. */
function installPlugin(client: DaemonClient) {
  const workspace: WorkspaceDescriptor = {
    createdAt: null,
    lastUserMessageAt: null,
    id: WORKSPACE_ID,
    projectId: "project-1",
    projectDisplayName: "project",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "done",
    diffStat: null,
    scripts: [],
    statusEnteredAt: null,
    archivingAt: null,
  };
  seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, workspace]]));
  const contributions = [
    ["notes", "workspace"],
    ["clear", "workspace"],
    ["review", "workspace"],
    ["assign", "agent"],
  ]
    .map(
      ([name, context]) =>
        `client.addSlashCommand({ name: "${name}", description: "Notes", argumentHint: "",` +
        ` context: "${context}", onSubmit() {} });`,
    )
    .join("\n");
  pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    SERVER_ID,
    [
      catalogFixture({
        id: PLUGIN_ID,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: `(function() {
          return { default: function(client) { ${contributions} return function() {}; } };
        })`,
      }),
    ],
    { client, audio: { play: async () => 0 } },
  );
}

function App({
  scene,
  active = true,
  children,
}: {
  scene: Scene;
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <HostRuntimeStoreProvider store={scene.runtime}>
      <QueryClientProvider client={scene.queryClient}>
        <RetainedPanelActivity active={active}>{children}</RetainedPanelActivity>
      </QueryClientProvider>
    </HostRuntimeStoreProvider>
  );
}

function Chat({
  agentId = "agent-1",
  workspaceId = WORKSPACE_ID,
  enabled = true,
  children,
}: {
  agentId?: string;
  workspaceId?: string | null;
  enabled?: boolean;
  children: ReactNode;
}) {
  const editingSession = useComposerEditingSession("chat");
  return (
    <AgentCommandsProvider
      serverId={SERVER_ID}
      agentId={agentId}
      workspaceId={workspaceId}
      editingSession={editingSession}
      enabled={enabled}
    >
      {children}
    </AgentCommandsProvider>
  );
}

function Prompt({ name, text, prompt }: { name: string; text: string; prompt: PromptLanguage }) {
  rendered.push({ by: name, language: prompt });
  return (
    <div data-testid={name} style={PROMPT_SIZE}>
      <PromptEditor
        initialText={text}
        resetKey={name}
        documentKey={name}
        placeholder=""
        accessibilityLabel={name}
        editable
        autoFocus={false}
        minHeight={24}
        maxHeight={96}
        fullscreen={false}
        appearance={APPEARANCE}
        trailingInset={0}
        reserveEnter={false}
        onChangeText={noop}
        onSelectionChange={noop}
        onFocus={noop}
        onBlur={noop}
        prompt={prompt}
      />
    </div>
  );
}

/** What a sent message reads the chat's language as. */
function Row({ name = "row", text }: { name?: string; text: string }) {
  return <Prompt name={name} text={text} prompt={usePromptLanguage()} />;
}

/** The command names and the language that one render of the chat sees. */
function Listing() {
  const { commands } = useAutocompleteCommands({
    serverId: SERVER_ID,
    agentId: "agent-1",
    enabled: false,
  });
  listed = {
    names: commands.map((command) => command.name).join(" "),
    language: usePromptLanguage(),
  };
  return null;
}

/** What a draft's composer section calls once its first prompt created an agent. */
let handOffDraft: (agentId: string) => void = noop;
function DraftCreation() {
  handOffDraft = useHandOffDraftPrompt();
  return null;
}

/** The language a composer gives its editor. */
function ComposerPrompt({
  agentId = "agent-1",
  draft,
  text = "",
}: {
  agentId?: string;
  draft?: DraftCommandTarget;
  text?: string;
}) {
  const pluginClientSlashCommands = useComposerPluginCommands({
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
    agentId,
  });
  const prompt = useComposerPromptLanguage({
    serverId: SERVER_ID,
    agentId,
    draft,
    pluginClientSlashCommands,
    listCommands: true,
  });
  offered = pluginClientSlashCommands.map((command) => command.name);
  return <Prompt name="composer" text={text} prompt={prompt} />;
}

function element(name: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-testid="${name}"]`);
  if (!found) throw new Error(`${name} is not on screen`);
  return found;
}

/** Each pill of a prompt as its kind and label. */
function pills(name: string): string[] {
  return Array.from(
    element(name).querySelectorAll<HTMLElement>('[data-testid="prompt-token-pill"]'),
    (pill) => `${pill.dataset.tokenKind}:${pill.textContent}`,
  );
}

async function expectPills(name: string, expected: string[]) {
  await expect.poll(() => pills(name)).toEqual(expected);
}

function languagesOf(...names: string[]): PromptLanguage[] {
  return [
    ...new Set(rendered.filter(({ by }) => names.includes(by)).map(({ language }) => language)),
  ];
}

function languageOf(name: string): PromptLanguage {
  const last = rendered.findLast(({ by }) => by === name);
  if (!last) throw new Error(`${name} has not rendered`);
  return last.language;
}

const SENT = 'go /deploy now with @"src/a.ts" ';

describe("the chat's prompt language", () => {
  it("reads files only outside a chat and in a chat without commands, as one language", async () => {
    const scene = await createScene();
    render(
      <App scene={scene}>
        <Row name="outside" text={`/clear ${SENT}`} />
        <Chat enabled={false}>
          <Row name="disabled" text={`/clear ${SENT}`} />
        </Chat>
      </App>,
    );

    await expectPills("outside", ["file:a.ts"]);
    await expectPills("disabled", ["file:a.ts"]);
    expect(languagesOf("outside", "disabled")).toHaveLength(1);
    expect(scene.host.requests).toEqual([]);
  });

  it("is one language for the composer and every row, from one command request", async () => {
    const scene = await createScene();
    const app = (label: string) => (
      <App scene={scene}>
        <Chat>
          <Row name="first" text={`/clear ${SENT}`} />
          <Row name="second" text={SENT} />
          <ComposerPrompt text={SENT} />
          <span>{label}</span>
        </Chat>
      </App>
    );
    const view = render(app("a"));
    await expectPills("first", ["command:/clear", "file:a.ts"]);
    await expect.poll(() => scene.host.requests).toEqual(["agent-1"]);

    scene.host.answer("agent-1", [skill("deploy")]);
    await expectPills("first", ["command:/clear", "skill:/deploy", "file:a.ts"]);
    await expectPills("second", ["skill:/deploy", "file:a.ts"]);
    await expectPills("composer", ["skill:/deploy", "file:a.ts"]);

    expect(languageOf("first")).toBe(languageOf("composer"));
    expect(languageOf("second")).toBe(languageOf("composer"));
    const loaded = languageOf("first");
    view.rerender(app("b"));
    expect(languageOf("first")).toBe(loaded);
    expect(scene.host.requests).toEqual(["agent-1"]);
  });

  it("names the commands from a warm cache on its first render", async () => {
    const scene = await createScene();
    scene.host.answer("agent-1", [skill("deploy")]);
    const app = (
      <App scene={scene}>
        <Chat>
          <Row text={SENT} />
        </Chat>
      </App>
    );
    const first = render(app);
    await expectPills("row", ["skill:/deploy", "file:a.ts"]);
    first.unmount();
    rendered = [];

    render(app);
    await expectPills("row", ["skill:/deploy", "file:a.ts"]);
    expect(languagesOf("row")).toHaveLength(1);
    expect(scene.host.requests).toEqual(["agent-1"]);
  });

  it("keeps Paseo's and plugins' names while the host is offline", async () => {
    const scene = await createScene();
    installPlugin(scene.host.client);
    scene.host.connection.disconnect();

    render(
      <App scene={scene}>
        <Chat>
          <Row name="builtin" text={`/clear ${SENT}`} />
          <Row name="plugin" text={`/notes ${SENT}`} />
        </Chat>
      </App>,
    );

    await expectPills("builtin", ["command:/clear", "file:a.ts"]);
    await expectPills("plugin", ["command:/notes", "file:a.ts"]);
    expect(scene.host.requests).toEqual([]);
  });

  it("asks for commands only while its panel is active, and keeps them when hidden", async () => {
    const scene = await createScene();
    scene.host.answer("agent-1", [skill("deploy")]);
    const app = (active: boolean) => (
      <App scene={scene} active={active}>
        <Chat>
          <Row text={SENT} />
        </Chat>
      </App>
    );
    const view = render(app(false));
    await expectPills("row", ["file:a.ts"]);
    expect(scene.host.requests).toEqual([]);

    view.rerender(app(true));
    await expectPills("row", ["skill:/deploy", "file:a.ts"]);
    const loaded = languageOf("row");

    view.rerender(app(false));
    expect(languageOf("row")).toBe(loaded);
    expect(scene.host.requests).toEqual(["agent-1"]);
  });

  it("takes the names once a failed request succeeds on retry", async () => {
    const scene = await createScene();
    scene.host.answer("agent-1", new Error("provider unavailable"));
    render(
      <App scene={scene}>
        <Chat>
          <Row text={SENT} />
        </Chat>
      </App>,
    );
    await expect.poll(() => scene.host.requests).toEqual(["agent-1"]);
    await expectPills("row", ["file:a.ts"]);

    scene.host.answer("agent-1", [skill("deploy")]);
    await expect
      .poll(() => pills("row"), { timeout: 4000 })
      .toEqual(["skill:/deploy", "file:a.ts"]);
  });

  it("stays the same language until the set of names changes", async () => {
    const scene = await createScene();
    scene.host.answer("agent-1", [skill("deploy"), skill("ship")]);
    render(
      <App scene={scene}>
        <Chat>
          <Row text={SENT} />
          <Listing />
        </Chat>
      </App>,
    );
    await expectPills("row", ["skill:/deploy", "file:a.ts"]);
    const loaded = languageOf("row");

    scene.host.answer("agent-1", [skill("ship"), skill("deploy", "Ships it")]);
    await scene.queryClient.invalidateQueries();
    await expect.poll(() => listed?.names).toBe("ship deploy");
    expect(listed?.language).toBe(loaded);

    scene.host.answer("agent-1", [skill("ship")]);
    await scene.queryClient.invalidateQueries();
    await expectPills("row", ["file:a.ts"]);
    expect(languageOf("row")).not.toBe(loaded);
  });

  it("gives a name to Paseo first, then a plugin at the start, and the skill after text", async () => {
    const scene = await createScene();
    installPlugin(scene.host.client);
    scene.host.answer("agent-1", [skill("review")]);
    render(
      <App scene={scene}>
        <Chat>
          <Row name="builtin" text="/clear now" />
          <Row name="start" text="/review this" />
          <Row name="inline" text="then /review this" />
        </Chat>
      </App>,
    );

    await expectPills("builtin", ["command:/clear"]);
    await expectPills("start", ["command:/review"]);
    await expectPills("inline", ["skill:/review"]);
  });

  it("follows the plugin commands of the chat's workspace", async () => {
    const scene = await createScene();
    installPlugin(scene.host.client);
    const app = (workspaceId: string | null) => (
      <App scene={scene}>
        <Chat workspaceId={workspaceId}>
          <Row text="/notes now" />
        </Chat>
      </App>
    );
    const view = render(app(null));
    await expectPills("row", []);

    view.rerender(app(WORKSPACE_ID));
    await expectPills("row", ["command:/notes"]);
  });

  it("gives a composer that mounts later the plugin commands its pills name", async () => {
    const scene = await createScene();
    installPlugin(scene.host.client);
    const app = (composing: boolean) => (
      <App scene={scene}>
        <Chat>
          <Row text="/notes now" />
          {composing ? <ComposerPrompt text="/assign now" /> : null}
        </Chat>
      </App>
    );
    const view = render(app(false));
    await expectPills("row", ["command:/notes"]);

    // `/assign` needs an agent, which the session learns about after the chat mounted.
    const agent = createTestIdleAgent({
      serverId: SERVER_ID,
      id: "agent-1",
      workspaceId: WORKSPACE_ID,
      title: "Agent",
    });
    useSessionStore.getState().setAgents(SERVER_ID, new Map([[agent.id, agent]]));
    view.rerender(app(true));

    // Whatever the menu offers, the prompt shows as a pill.
    await expectPills("composer", offered.includes("assign") ? ["command:/assign"] : []);
  });

  it("never reads one agent's names into another's chat", async () => {
    const scene = await createScene();
    scene.host.answer("agent-1", [skill("deploy")]);
    const app = (agentId: string) => (
      <App scene={scene}>
        <Chat agentId={agentId}>
          <Row name={agentId} text={SENT} />
          <ComposerPrompt agentId={agentId} />
        </Chat>
      </App>
    );
    const view = render(app("agent-1"));
    await expectPills("agent-1", ["skill:/deploy", "file:a.ts"]);
    const previous = languageOf("agent-1");

    rendered = [];
    view.rerender(app("agent-2"));
    await expectPills("agent-2", ["file:a.ts"]);
    expect(languagesOf("agent-2", "composer")).not.toContain(previous);
  });

  /** A tab that is a draft while `draft` is set, and the chat of `agentId` once it is not. */
  function tab(scene: Scene, agentId: string, draft?: { composer: boolean }) {
    return (
      <App scene={scene}>
        <Chat agentId={agentId} enabled={!draft}>
          <Row text={`/clear ${SENT}`} />
          <DraftCreation />
          {draft?.composer ? <ComposerPrompt agentId={agentId} draft={DRAFT} /> : null}
        </Chat>
      </App>
    );
  }

  it("lends a draft's commands to the agent it created until that agent lists its own", async () => {
    const scene = await createScene();
    scene.host.answer("draft", [skill("deploy")]);
    const view = render(tab(scene, "tab-1", { composer: true }));
    // A draft has no agent for Paseo's own commands to run on.
    await expectPills("row", ["skill:/deploy", "file:a.ts"]);
    expect(languageOf("row")).toBe(languageOf("composer"));

    act(() => handOffDraft("agent-2"));
    // The composer can leave before the tab shows the agent.
    view.rerender(tab(scene, "tab-1", { composer: false }));
    view.rerender(tab(scene, "agent-2"));
    await expect.poll(() => scene.host.requests).toEqual(["draft", "agent-2"]);
    await expectPills("row", ["command:/clear", "skill:/deploy", "file:a.ts"]);

    scene.host.answer("agent-2", []);
    await expectPills("row", ["command:/clear", "file:a.ts"]);
  });

  it("lends a draft's commands to no agent the draft did not create", async () => {
    const scene = await createScene();
    scene.host.answer("draft", [skill("deploy")]);
    const view = render(tab(scene, "tab-1", { composer: true }));
    await expectPills("row", ["skill:/deploy", "file:a.ts"]);

    // Showing an agent is not enough: the draft has to name it as the one it created.
    view.rerender(tab(scene, "agent-2"));
    await expectPills("row", ["command:/clear", "file:a.ts"]);

    view.rerender(tab(scene, "tab-1", { composer: true }));
    await expectPills("row", ["skill:/deploy", "file:a.ts"]);
    act(() => handOffDraft("agent-3"));
    view.rerender(tab(scene, "agent-4"));
    await expectPills("row", ["command:/clear", "file:a.ts"]);
  });

  it("reads files only for a draft that cannot list commands yet", async () => {
    const scene = await createScene();
    render(
      <App scene={scene}>
        <Chat agentId="tab-1" enabled={false}>
          <Row text={`/clear ${SENT}`} />
          <ComposerPrompt agentId="tab-1" draft={UNCONFIGURED_DRAFT} />
        </Chat>
      </App>,
    );

    await expectPills("row", ["file:a.ts"]);
    expect(languageOf("row")).toBe(languageOf("composer"));
    expect(scene.host.requests).toEqual([]);
  });

  it("adds no undo step when the commands arrive in a composer", async () => {
    const scene = await createScene();
    render(
      <App scene={scene}>
        <Chat>
          <ComposerPrompt />
        </Chat>
      </App>,
    );
    const editor = element("composer").querySelector<HTMLElement>('[role="textbox"]');
    if (!editor) throw new Error("The composer has no editor");
    await userEvent.click(editor);
    await userEvent.keyboard("go /deploy now");
    await expectPills("composer", []);

    scene.host.answer("agent-1", [skill("deploy")]);
    await expectPills("composer", ["skill:/deploy"]);

    await userEvent.keyboard("{Control>}z{/Control}");
    await expect.poll(() => editor.textContent).toBe("");
  });
});
