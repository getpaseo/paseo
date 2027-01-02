import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as server from "./server/index.js";

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));
const entries = {
  ".": "shared",
  "./server": "server",
  "./server/provider": "server",
  "./server/usage": "server",
  "./server/authentication": "server",
  "./server/acp": "server",
  "./internal/session-search": "server",
  "./internal/lifecycle": "server",
  "./internal/process-backend": "server",
  "./internal/windows-command": "server",
  "./internal/acp-subagents": "server",
  "./client": "client",
  "./client/host": "client",
  "./client/ui": "client",
} as const;
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
// Compatibility entrypoints inherit the boundary of their one re-export target.
const compatibilityEntries = Object.keys(manifest.exports).filter((entry) => {
  const file = path.resolve(sourceDirectory, "..", manifest.exports[entry].source);
  return readFileSync(file, "utf8").startsWith("// COMPAT(");
});
const uiDependency = /^(react(?:-dom|-native)?|use-sync-external-store)(\/|$)/;
const serverModule = /^server\//;
const clientModule = /^client\//;

function resolveLocal(importer: string, specifier: string): string {
  const base = path.resolve(path.dirname(importer), specifier.replace(/\.js$/, ""));
  const candidates = specifier.endsWith(".json") ? [base] : [base + ".ts", base + ".tsx"];
  const result = candidates.find(existsSync);
  if (!result) throw new Error(`Cannot resolve ${specifier} from ${importer}`);
  return result;
}

function boundaryViolations(entry: string, runtime: "shared" | "server" | "client"): string[] {
  const pending = [entry];
  const visited = new Set<string>();
  const violations: string[] = [];
  while (pending.length) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    // Includes type imports, re-exports, import types, and literal dynamic imports.
    const imports = ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles;
    for (const { fileName: specifier } of imports) {
      const label = `${path.relative(sourceDirectory, file)} -> ${specifier}`;
      if (specifier.startsWith(".")) {
        const local = resolveLocal(file, specifier);
        const module = path
          .relative(sourceDirectory, local)
          .replace(/\\/g, "/")
          .replace(/\.tsx?$/, ".js");
        if (runtime !== "client" && clientModule.test(module)) violations.push(label);
        if (runtime !== "server" && serverModule.test(module)) violations.push(label);
        pending.push(local);
      } else if (runtime === "shared") {
        if (
          specifier !== "zod" &&
          specifier !== "@getpaseo/protocol/agent-types" &&
          specifier !== "@getpaseo/protocol/provider-config" &&
          specifier !== "@getpaseo/protocol/daemon-permissions" &&
          specifier !== "@getpaseo/protocol/session-scope"
        )
          violations.push(label);
      } else if (runtime === "server") {
        if (uiDependency.test(specifier) || /^@getpaseo\/plugin\/client(\/|$)/.test(specifier))
          violations.push(label);
      } else if (isBuiltin(specifier) || /^@getpaseo\/plugin\/server(\/|$)/.test(specifier)) {
        violations.push(label);
      }
    }
  }
  return violations;
}

const typeCheckConfigPath = path.resolve(sourceDirectory, "../tsconfig.examples.json");
const typeCheckOptions = ts.parseJsonConfigFileContent(
  ts.readConfigFile(typeCheckConfigPath, ts.sys.readFile).config,
  ts.sys,
  path.dirname(typeCheckConfigPath),
).options;
const typeCheckFile = path.resolve(
  sourceDirectory,
  "../../../plugin-examples/skill-example/client/example.tsx",
);
// Every snippet compiles against the same SDK, library, and dependency declarations. Parsing them
// once keeps each check to the snippet itself; a fresh parse per check can pass the test timeout
// on a slow runner.
const sharedSourceFiles = new Map<string, ts.SourceFile | undefined>();

function typeErrors(code: string): string[] {
  const host = ts.createCompilerHost(typeCheckOptions);
  const getSourceFile = host.getSourceFile;
  host.getSourceFile = (name, language, ...rest) => {
    if (path.resolve(name) === typeCheckFile) return ts.createSourceFile(name, code, language);
    if (!sharedSourceFiles.has(name)) {
      sharedSourceFiles.set(name, getSourceFile.call(host, name, language, ...rest));
    }
    return sharedSourceFiles.get(name);
  };
  host.fileExists = (name) => path.resolve(name) === typeCheckFile || ts.sys.fileExists(name);
  const program = ts.createProgram([typeCheckFile], typeCheckOptions, host);
  return ts
    .getPreEmitDiagnostics(program)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
}
describe("plugin SDK import boundaries", () => {
  it("publishes server capabilities without their Windows implementation helpers", () => {
    expect(Object.keys(server).sort()).toEqual([
      "AuthenticationError",
      "defineAgentTool",
      "execCommand",
      "spawnProcess",
      "terminateProcess",
    ]);
  });

  it("does not export DEFAULT_PLUGIN_RPC_PERMISSIONS from the public root", async () => {
    const root = await import("./index.js");
    expect("DEFAULT_PLUGIN_RPC_PERMISSIONS" in root).toBe(false);
  });

  it("typechecks caller-scoped ctx.paseo, server.paseo, permissions, and access audit hooks", () => {
    expect(
      typeErrors(`
      import { defineRpc, defineSubscription } from "@getpaseo/plugin";
      import type {
        PluginAccount,
        PluginCallOrigin,
        PluginServerContext,
      } from "@getpaseo/plugin/server";
      import { z } from "zod";
      const ping = defineRpc({
        name: "ping",
        permissions: ["workspace.write"],
        input: z.object({}),
        output: z.object({ accountId: z.string(), service: z.boolean() }),
      });
      const events = defineSubscription({
        name: "events",
        permissions: "workspace.read",
        input: z.object({}),
        event: z.object({ sessionId: z.string().optional() }),
      });
      export default function contribute(server: PluginServerContext) {
        void server.paseo.access.accounts.list();
        server.handle(ping, (_input, ctx) => {
          const account: PluginAccount = ctx.account;
          const origin: PluginCallOrigin = ctx.origin;
          void origin;
          void ctx.paseo.agents.list();
          return { accountId: account.id, service: account.service };
        });
        server.handle(events, (_input, ctx) => {
          void ctx.push({ sessionId: ctx.origin.sessionId });
        });
        server.addHook("access.admit.after", async (event, ctx) => {
          if (event.outcome === "rejected") {
            const method: string = event.authMethod;
            void method;
          }
          void ctx.account.id;
          void ctx.origin.transport;
        });
        server.addHook("access.session.close.after", async (event) => {
          void event.sessionId;
          void event.reason;
        });
        server.addHook("access.account.change.after", async (event) => {
          void event.action;
        });
        server.addHook("access.invitation.change.after", async (event) => {
          void event.action;
          void event.invitationId;
          void event.targetAccountId;
        });
        server.addHook("access.policy.change.after", async (event) => {
          void event.previousMode;
          void event.mode;
          void event.relayRequiresAuth;
        });
        server.addHook("access.denied.after", async (event) => {
          void event.operation;
          void event.requirement;
          void event.reason;
        });
        return () => {};
      }
    `),
    ).toEqual([]);
  }, 30_000);

  it("typechecks an async server entry using its host and data directory", () => {
    expect(
      typeErrors(`
      import type {
        PluginServerContribution,
        PluginServerHost,
      } from "@getpaseo/plugin/server";
      const contribute: PluginServerContribution = async (server) => {
        const host: PluginServerHost = server.host;
        const label: string = host.id + host.label + server.dataDir;
        // @ts-expect-error the host identity is read-only
        server.host.id = label;
        // @ts-expect-error the data directory is read-only
        server.dataDir = label;
        return async () => {};
      };
      const synchronous: PluginServerContribution = () => () => {};
      // @ts-expect-error an async entry still resolves to its cleanup
      const withoutCleanup: PluginServerContribution = async () => {};
      export { contribute, synchronous, withoutCleanup };
    `),
    ).toEqual([]);
  }, 30_000);

  it("classifies every published entry", () => {
    expect(Object.keys(manifest.exports).sort()).toEqual(
      [...Object.keys(entries), ...compatibilityEntries].sort(),
    );
  });

  it.each(compatibilityEntries)("%s respects the client boundary", (entry) => {
    expect(
      boundaryViolations(
        path.resolve(sourceDirectory, "..", manifest.exports[entry].source),
        "client",
      ),
    ).toEqual([]);
  });

  it("typechecks a 0.12 reveal-hook consumer without exposing the hook on current UI", () => {
    expect(
      typeErrors(`
      import { useRevealedText, Icon } from "@getpaseo/plugin/client/react-native";
      import { StreamedText } from "@getpaseo/plugin/client/ui";
      // @ts-expect-error the legacy hook is not part of the current UI API
      import { useRevealedText as currentHook } from "@getpaseo/plugin/client/ui";
      import { Text } from "react-native";
      function LegacyRow({ text, phase }: { text: string; phase: "streaming" | "complete" }) {
        const revealed: string = useRevealedText(text, phase);
        return <Text>{revealed}</Text>;
      }
    `),
    ).toEqual([]);
  });

  it.each(Object.entries(entries))(
    "%s respects its %s boundary, including type dependencies",
    (specifier, runtime) => {
      const file = path.resolve(sourceDirectory, "..", manifest.exports[specifier].source);
      expect(boundaryViolations(file, runtime)).toEqual([]);
    },
  );
});

describe("plugin example import boundaries", () => {
  const examples = path.resolve(sourceDirectory, "../../../plugin-examples");
  const files = readdirSync(examples, { recursive: true }).filter(
    (file) => !file.split(path.sep).includes("node_modules") && /(?<!\.test)\.tsx?$/.test(file),
  );
  const owner = (file: string) => {
    const [, directory] = path.relative(examples, file).split(path.sep);
    if (directory?.startsWith("index.client.")) return "client";
    if (directory?.startsWith("index.server.")) return "server";
    return directory;
  };

  it.each(files)("%s respects runtime ownership, including type imports", (relative) => {
    const file = path.join(examples, relative);
    const runtime = owner(file);
    expect(["shared", "client", "server"]).toContain(runtime);
    const violations: string[] = [];
    for (const { fileName: specifier } of ts.preProcessFile(readFileSync(file, "utf8"), true, true)
      .importedFiles) {
      if (specifier.startsWith(".")) {
        const imported = owner(resolveLocal(file, specifier));
        if (imported !== "shared" && imported !== runtime) violations.push(specifier);
      } else if (specifier.startsWith("@getpaseo/plugin")) {
        const entry = specifier.replace("@getpaseo/plugin", ".") as keyof typeof entries;
        if (
          entry === "./client/host" ||
          entry.startsWith("./internal/") ||
          !(entry in entries) ||
          (entries[entry] !== "shared" && entries[entry] !== runtime)
        )
          violations.push(specifier);
      } else if (
        (runtime !== "client" && uiDependency.test(specifier)) ||
        (runtime !== "server" && isBuiltin(specifier))
      ) {
        violations.push(specifier);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("plugin panel SDK boundary", () => {
  it("accepts uniform params and persisted tab state alongside 0.12 panels", () => {
    expect(
      typeErrors(`
      import { type PluginClientContext, type PluginFilePanelProps, type PluginOpenScreenInput, type PluginScreenProps, type PluginWorkspacePanelProps, type PluginAgentPanelProps, type PluginTab, useTabState } from "@getpaseo/plugin/client";
      import { z } from "zod";
      function FilePanel({ params, revision, tab, file, openScreen }: PluginFilePanelProps) {
        const [state, setState] = useTabState(tab, z.object({ view: z.enum(["preview", "source"]) }), { view: "preview" });
        setState({ view: "source" });
        tab.setTitle("Custom file title");
        tab.setTitle(null);
        // @ts-expect-error title override must be a string or null
        tab.setTitle(undefined);
        // @ts-expect-error title override must be a string or null
        tab.setTitle(123);
        tab.setState({ nested: [true, null, 3] });
        const input: PluginOpenScreenInput = { screenId: "details", params: { path: file.path } };
        openScreen(input);
        openScreen({ screenId: "details" });
        // @ts-expect-error openScreen takes { screenId, params? }
        openScreen("details");
        // @ts-expect-error only JSON state crosses the host boundary
        tab.setState(() => {});
        // @ts-expect-error params belong to the opener
        params.path = "other";
        return null;
      }
      function OldWorkspace({ context, workspaceId, openScreen }: PluginWorkspacePanelProps) {
        openScreen({ screenId: "details", params: { workspaceId } });
        return null;
      }
      function OldAgent({ context, workspaceId, agentId, openScreen }: PluginAgentPanelProps) {
        openScreen({ screenId: "details", params: { agentId } });
        return null;
      }
      function Agent({ params, openScreen }: PluginAgentPanelProps) {
        params.agentId.toUpperCase();
        openScreen({ screenId: "details", params: { agentId: params.agentId } });
        return null;
      }
      function Screen({ params, openScreen }: PluginScreenProps) {
        openScreen({ screenId: "other", params: { from: params.from ?? "screen" } });
        // @ts-expect-error screen params must be strings
        openScreen({ screenId: "other", params: { count: 1 } });
        return null;
      }
      function contribute(client: PluginClientContext) {
        client.addScreen({ id: "details", title: "Details", Component: Screen });
        client.addWorkspacePanel({ id: "old-workspace", title: "Old", icon: "File", context: "workspace", Component: OldWorkspace });
        client.addWorkspacePanel({ id: "old-agent", title: "Old", icon: "File", context: "agent", Component: OldAgent });
        client.addWorkspacePanel({ id: "workspace", title: "Workspace", icon: "File", locations: ["explorer"], minWidth: 480, Component: OldWorkspace });
        client.addAgentPanel({ id: "agent", title: "Agent", icon: "File", locations: ["explorer"], minWidth: 520, Component: Agent });
        client.addFilePanel({ id: "pdf", title: "PDF", icon: "File", files: { extensions: ["pdf"] }, minWidth: 480, Component: () => null });
        // @ts-expect-error minWidth must be a number
        client.addWorkspacePanel({ id: "bad-width-ws", title: "Bad", icon: "File", minWidth: "480", Component: OldWorkspace });
        // @ts-expect-error minWidth must be a number
        client.addAgentPanel({ id: "bad-width-agent", title: "Bad", icon: "File", minWidth: "520", Component: Agent });
        // @ts-expect-error minWidth must be a number
        client.addFilePanel({ id: "bad-width-file", title: "Bad", icon: "File", files: { extensions: ["pdf"] }, minWidth: "480", Component: () => null });
      }
    `),
    ).toEqual([]);
  });

  it("infers author-defined params and identity on workspace and agent panels", () => {
    expect(
      typeErrors(`
      import {
        type PluginAgentPanelProps,
        type PluginClientContext,
        type PluginPanelTargetParams,
        type PluginWorkspacePanelProps,
      } from "@getpaseo/plugin/client";
      import { z } from "zod";
      const prSchema = z.object({ prNumber: z.number(), commentId: z.string().optional() });
      function ExternalPrPanel({ params, revision }: PluginWorkspacePanelProps<z.infer<typeof prSchema>>) {
        const pr: number = params.prNumber;
        const comment: string | undefined = params.commentId;
        const rev: number = revision;
        // @ts-expect-error params are read-only
        params.prNumber = 2;
        void rev;
        void comment;
        return null;
      }
      function ExternalAgentReview({ params }: PluginAgentPanelProps<{ file: string; line?: number }>) {
        const agentId: string = params.agentId;
        const file: string = params.file;
        const line: number | undefined = params.line;
        // @ts-expect-error params are read-only
        params.agentId = "other";
        void agentId;
        void file;
        void line;
        return null;
      }
      function MismatchedWorkspace({ params }: PluginWorkspacePanelProps<{ wrong: string }>) {
        void params.wrong;
        return null;
      }
      function contribute(client: PluginClientContext) {
        const targetParams: PluginPanelTargetParams = { a: "x", b: 1, c: undefined };
        void targetParams;
        client.addWorkspacePanel({
          id: "pr",
          title: "PR",
          icon: "GitPullRequest",
          params: prSchema,
          identity: (p) => String(p.prNumber),
          Component: ({ params, revision, tab }) => {
            const n: number = params.prNumber;
            const c: string | undefined = params.commentId;
            const r: number = revision;
            void tab.id;
            void n;
            void c;
            void r;
            return null;
          },
        });
        client.addWorkspacePanel({
          id: "pr-external",
          title: "PR",
          icon: "GitPullRequest",
          params: prSchema,
          Component: ExternalPrPanel,
        });
        client.addAgentPanel({
          id: "agent-review",
          title: "Review",
          icon: "Scan",
          params: z.object({ file: z.string(), line: z.number().optional() }),
          identity: (p) => \`\${p.agentId}:\${p.file}\`,
          Component: ({ params }) => {
            const agentId: string = params.agentId;
            const file: string = params.file;
            const line: number | undefined = params.line;
            void agentId;
            void file;
            void line;
            return null;
          },
        });
        client.addAgentPanel({
          id: "agent-review-external",
          title: "Review",
          icon: "Scan",
          params: z.object({ file: z.string(), line: z.number().optional() }),
          Component: ExternalAgentReview,
        });
        client.addWorkspacePanel({
          id: "nested-bad",
          title: "Bad",
          icon: "File",
          // @ts-expect-error params values must be flat string | number | undefined
          params: z.object({ nested: z.object({ a: z.string() }) }),
          Component: () => null,
        });
        client.addAgentPanel({
          id: "bool-bad",
          title: "Bad",
          icon: "File",
          // @ts-expect-error params values must be flat string | number | undefined
          params: z.object({ flag: z.boolean() }),
          Component: () => null,
        });
        client.addWorkspacePanel({
          id: "mismatched-schema",
          title: "Bad",
          icon: "File",
          params: prSchema,
          // @ts-expect-error Component params must match the registered params schema
          Component: MismatchedWorkspace,
        });
        client.addWorkspacePanel({
          id: "missing-schema",
          title: "Bad",
          icon: "File",
          // @ts-expect-error cannot require custom params without registering a params schema
          Component: MismatchedWorkspace,
        });
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin workspace layout SDK boundary", () => {
  it("lets a panel arrange and read a workspace through one handle", () => {
    expect(
      typeErrors(`
      import {
        PluginWorkspaceUnavailableError,
        useWorkspaceLayout,
        type PluginAgentPanelProps,
        type PluginClientContext,
        type PluginLayoutTab,
        type PluginOpenTabOptions,
        type PluginPane,
        type PluginPanelLocation,
        type PluginPanelTarget,
        type PluginPanelTargetParams,
        type PluginTabLocation,
        type PluginTabPlacement,
        type PluginWorkspaceLayout,
        type PluginWorkspaceLayoutEvent,
        type PluginWorkspaceLayoutState,
      } from "@getpaseo/plugin/client";
      function focusedFile(state: PluginWorkspaceLayoutState): string | null {
        const tab: PluginLayoutTab | undefined = state.tabs.find((entry) => entry.id === state.focusedTabId);
        return tab?.panelId === "paseo/file" ? String(tab.params.path) : null;
      }
      function ReviewPanel({ workspaceId, params }: PluginAgentPanelProps) {
        const layout: PluginWorkspaceLayout = useWorkspaceLayout(workspaceId);
        const path: string | null = useWorkspaceLayout(workspaceId, focusedFile);
        function arrange() {
          const agentParams: PluginPanelTargetParams = { agentId: params.agentId };
          const target: PluginPanelTarget = { panelId: "paseo/agent", params: agentParams };
          const agent: PluginTabLocation = layout.open(target);
          if (!agent.paneId) return;
          const placement: PluginTabPlacement = { type: "split", paneId: agent.paneId, side: "right", size: 0.4 };
          const options: PluginOpenTabOptions = { placement };
          const review = layout.open({ panelId: "review", params: agentParams }, options);
          layout.open({ panelId: "paseo/diff" }, { placement: { type: "pane", paneId: agent.paneId }, intent: "background" });
          layout.open({ panelId: "acme-coverage/report" }, { placement: { type: "beside" }, intent: "new" });
          layout.open({ panelId: "findings" }, { placement: { type: "explorer" }, intent: "reveal" });
          const moved: PluginTabLocation = layout.move(review.tabId, { type: "focused" });
          layout.focus(moved.tabId);
          layout.close(moved.tabId);
          layout.closePane(agent.paneId);
          layout.explorer.show();
          layout.explorer.hide();
          layout.explorer.toggle();
          const stop: () => void = layout.subscribe((event: PluginWorkspaceLayoutEvent) => {
            const type: "changed" = event.type;
          });
          const state = layout.get();
          const pane: PluginPane | undefined = state.panes[0];
          const kind: "main" | "explorer" | undefined = pane?.kind;
          const locations: readonly PluginPanelLocation[] = state.tabs[0]?.locations ?? [];
          // @ts-expect-error reads are not writable
          state.tabs = [];
          // @ts-expect-error the split tree is not exposed
          state.root;
          // @ts-expect-error arranging is not navigating
          layout.navigate();
          // @ts-expect-error placements name places a user can see
          layout.open({ panelId: "findings" }, { placement: { type: "group" } });
          // @ts-expect-error params are strings and numbers
          layout.open({ panelId: "findings", params: { nested: {} } });
        }
        function guarded() {
          try {
            arrange();
          } catch (error) {
            if (!(error instanceof PluginWorkspaceUnavailableError)) throw error;
          }
        }
        return null;
      }
      export default function contribute(client: PluginClientContext) {
        client.addAgentPanel({ id: "review", title: "Review", icon: "File", Component: ReviewPanel });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin workspace layout reach SDK boundary", () => {
  it("reaches the handle from the entry context, workspace and agent commands, and a tab", () => {
    expect(
      typeErrors(`
      import {
        type PluginClientContext,
        type PluginWorkspaceLayout,
        type PluginWorkspacePanelProps,
      } from "@getpaseo/plugin/client";
      function Panel({ tab }: PluginWorkspacePanelProps) {
        const id: string = tab.id;
        // @ts-expect-error the host names the tab
        tab.id = "other";
        return null;
      }
      export default function contribute(client: PluginClientContext) {
        client.addWorkspacePanel({ id: "panel", title: "Panel", icon: "File", Component: Panel });
        const layout: PluginWorkspaceLayout = client.workspaceLayout("workspace-1");
        client.addCommandCenterItem({ id: "workspace", title: "Workspace", icon: "File", context: "workspace",
          onSelect({ workspaceLayout }) { workspaceLayout.open({ panelId: "panel" }); } });
        client.addSlashCommand({ name: "aside", description: "Aside", argumentHint: "<message>", context: "agent",
          async onSubmit({ args, agent, workspace, paseo, workspaceLayout }) {
            const aside = await paseo.workspaces.ref(workspace.id).agents.create({
              config: { provider: \`\${agent.provider}/\${agent.model}\` },
              parent: agent.id,
              prompt: args,
            });
            workspaceLayout.open({ panelId: "paseo/agent", params: { agentId: aside.id } }, { placement: { type: "explorer" } });
          } });
        client.addCommandCenterItem({ id: "global", title: "Global", icon: "File", context: "global",
          onSelect(context) {
            // @ts-expect-error a global command has no workspace to arrange
            context.workspaceLayout;
          } });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin composer SDK boundary", () => {
  it("lets a composer item read and change the composer through typed commands and controls", () => {
    expect(
      typeErrors(`
      import { useComposer, type PluginClientContext } from "@getpaseo/plugin/client";
      import { Action, Select, Toggle } from "@getpaseo/plugin/client/ui";
      function Item() {
        const composer = useComposer();
        const context: "agent" | "draft" | "new-workspace" = composer.context;
        const provider: string | null = composer.agent.provider;
        const flag: boolean = composer.agent.metadata.flag === true;
        // @ts-expect-error reads are not writable
        composer.agent.model = "other";
        composer.setProvider("codex").then(() => composer.setModel("gpt"));
        composer.setOptions({ effort: null });
        composer.setMetadata({ flag: true, stale: null });
        composer.insertText("text");
        composer.focus({ selection: { start: 0, end: composer.prompt.length } }).then(() => composer.focus());
        composer.addAttachment({ sourceId: "issues", item: { id: "1", identifier: "1", title: "t", url: "https://e.com", text: "t", resourceType: "issue" } });
        // @ts-expect-error commands take JSON values
        composer.setMetadata({ fn: () => {} });
        return (
          <>
            <Toggle title="Flag" icon="Flag" value={flag} onValueChange={({ value }: { value: boolean }) => composer.setMetadata({ flag: value })} />
            <Select title="Size" icon="Gauge" value="a" options={[{ value: "a", label: "A" }, { value: "b", label: "B" }]} onValueChange={({ value }: { value: "a" | "b" }) => {}} />
            <Action title="Insert" icon="Plus" onPress={() => composer.setPrompt("")} />
          </>
        );
      }
      export default function contribute(client: PluginClientContext) {
        client.addComposerItem({ id: "item", Component: Item });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin composers by reference SDK boundary", () => {
  it("reaches a running agent's composer from any component and from every command context", () => {
    expect(
      typeErrors(`
      import { useComposers, type PluginClientContext } from "@getpaseo/plugin/client";
      function Button() {
        const [focused] = useComposers({ focused: true });
        const byId = useComposers({ agentId: "agent-1" });
        if (!focused) return null;
        const first: string = byId[0]?.prompt ?? "";
        focused.insertText("text");
        focused.setMetadata({ flag: true });
        // @ts-expect-error a selector names an agent or the focused agent
        useComposers({ active: true });
        // @ts-expect-error focused is true or absent
        useComposers({ focused: false });
        return null;
      }
      export default function contribute(client: PluginClientContext) {
        client.addWorkspacePanel({ id: "panel", title: "P", icon: "File", context: "workspace", Component: Button });
        client.addCommandCenterItem({
          id: "mark",
          title: "Mark",
          icon: "Flag",
          context: "agent",
          async onSelect(context) {
            for (const composer of context.composers({ agentId: context.agent.id })) {
              await composer.setMetadata({ review: true });
            }
          },
        });
        client.addCommandCenterItem({
          id: "global",
          title: "Global",
          icon: "Flag",
          context: "global",
          onSelect: ({ composers }) => composers({ focused: true })[0]?.insertText("x"),
        });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin New workspace SDK boundary", () => {
  it("lets a New workspace item read the setup and change it through typed commands and a Combobox", () => {
    expect(
      typeErrors(`
      import { useNewWorkspace, type PluginClientContext } from "@getpaseo/plugin/client";
      import { Combobox } from "@getpaseo/plugin/client/ui";
      interface Issue { id: string; label: string; branch: string }
      function Item() {
        const newWorkspace = useNewWorkspace();
        const isolation: "local" | "worktree" = newWorkspace.isolation;
        const branch: string | null = newWorkspace.branch;
        const project: string | undefined = newWorkspace.project?.name;
        const host: string = newWorkspace.host.label;
        const base = newWorkspace.baseRef;
        if (base?.type === "branch") { const name: string = base.name; }
        // @ts-expect-error project is read-only
        newWorkspace.project = null;
        // @ts-expect-error host is read-only
        newWorkspace.setHost("other");
        // @ts-expect-error metadata reads are not writable
        newWorkspace.metadata.key = "x";
        newWorkspace.setIsolation("worktree").then(() => newWorkspace.setBaseRef({ type: "branch", name: "main" }));
        newWorkspace.setBranch(null);
        newWorkspace.setMetadata({ issue: "1", stale: null });
        // @ts-expect-error commands take JSON values
        newWorkspace.setMetadata({ fn: () => {} });
        return (
          <Combobox<Issue>
            title="Issue"
            icon="CircleDot"
            value={{ id: "1", label: "One" }}
            search={async ({ query }: { query: string }) => [{ id: query, label: query, branch: "b" }]}
            onSelect={({ item }) => newWorkspace.setBranch(item.branch)}
          />
        );
      }
      export default function contribute(client: PluginClientContext) {
        client.addNewWorkspaceItem({ id: "item", Component: Item });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin agent tools SDK boundary", () => {
  it("lets a session hook attach typed tools without exposing their transport", () => {
    expect(
      typeErrors(`
      import { z } from "zod";
      import {
        defineAgentTool,
        type PluginServerContext,
        type PluginSessionOpenCapabilities,
        type AgentToolResult,
        type AgentToolContext,
        type AgentToolDefinition,
      } from "@getpaseo/plugin/server";
      const tool: AgentToolDefinition = defineAgentTool({
        name: "create_issue",
        description: "Create an issue",
        input: z.object({ title: z.string(), count: z.string().transform(Number) }),
        async execute(input, { agent, paseo, notifications, signal }) {
          const count: number = input.count;
          // @ts-expect-error input is inferred from the schema
          input.missing;
          await notifications.send({
            title: "Issue created",
            body: input.title,
            open: { type: "agent", agentId: agent.id },
          });
          return { text: agent.id + input.title, structuredContent: { count } };
        },
      });
      export default function contribute(server: PluginServerContext) {
        server.addHook("agent.open.before", async ({ request }) => {
          const title: string | null = request.title;
          const capabilities: PluginSessionOpenCapabilities = request.capabilities;
          const toolsCap: boolean = capabilities.tools;
          const disabled: readonly string[] = capabilities.disabledTools;
          const promptCap: boolean = capabilities.appendSystemPrompt;
          const mcpCap: boolean = capabilities.mcpServers;
          void toolsCap;
          void disabled;
          void promptCap;
          void mcpCap;
          // @ts-expect-error capabilities is read-only
          request.capabilities = capabilities;
          // @ts-expect-error capabilities fields are read-only
          request.capabilities.tools = false;
          // @ts-expect-error disabledTools is read-only
          request.capabilities.disabledTools.push("list_agents");
          // @ts-expect-error labels are read-only
          request.labels.x = "changed";
          if (request.labels.x !== "y") return;
          // @ts-expect-error MCP servers use the same typed transport config as saved servers
          request.mcpServers.invalid = { type: "http", url: 42 };
          return { ...request, tools: [...request.tools, tool], mcpServers: {
            ...request.mcpServers, company: { type: "http", url: "https://tools.example.com/mcp" },
          } };
        });
        server.addHook("agent.open.before", async ({ request }) => {
          const background: boolean = request.background;
          if (background) return;
          // A hook written before background, metadata, and capabilities returns its own object without them.
          return {
            agentId: request.agentId, workspaceId: request.workspaceId, provider: request.provider,
            cwd: request.cwd, reason: request.reason, purpose: request.purpose, title: request.title,
            labels: request.labels, tools: request.tools, env: request.env,
            mcpServers: request.mcpServers,
          };
        });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("lifecycle hook SDK types", () => {
  it("infers payloads and replacement requests and requires async handlers and new names", () => {
    expect(
      typeErrors(`
      import type { PluginServerContext, PluginHooks, PluginHookPayload, PluginHookResult, PluginLaunchWrap, PluginArchiveWarning } from "@getpaseo/plugin/server";
      import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
      export default function contribute(server: PluginServerContext) {
        server.addHook("worktree.create.before", async ({ request }) => {
          if (request.kind === "checkout-branch") {
            // @ts-expect-error Branch checkout has no branch-off base.
            request.baseRef;
          } else {
            const base: string = request.baseRef;
          }
          const branch: string = request.branch;
          // @ts-expect-error Repository identity is read-only.
          request.repoRoot = "/other";
          // @ts-expect-error Source checkout identity is read-only.
          request.sourceCheckout = "/other";
          if (request.kind === "checkout-change-request") {
            const number: number = request.changeRequestNumber;
          }
          return { ...request, branch: "feature", baseRef: "main", slug: "feature", path: "/work/feature" };
        });
        server.addHook("worktree.create.before", async () => {});
        server.addHook("worktree.create.after", async ({ worktree }) => {
          const path: string = worktree.path;
          const branch: string = worktree.branch;
          const source: string = worktree.sourceCheckout;
          const untrusted: boolean = worktree.untrusted;
          void path;
          void branch;
          void source;
          void untrusted;
          // @ts-expect-error Trust status is read-only.
          worktree.untrusted = false;
          // @ts-expect-error Worktree facts have no workspace identity.
          worktree.workspaceId;
        });
        server.addHook("workspace.create.after", async ({ workspace }) => {
          const untrusted: boolean = workspace.untrusted;
          void untrusted;
          // @ts-expect-error Trust status is read-only.
          workspace.untrusted = false;
        });
        server.addHook("workspace.archive.after", async ({ workspace }) => {
          const untrusted: boolean = workspace.untrusted;
          void untrusted;
          // @ts-expect-error Trust status is read-only.
          workspace.untrusted = false;
        });
        server.addHook("workspace.archive.before", async ({ workspace }, { signal }) => {
          const cwd: string = workspace.cwd;
          if (signal.aborted || cwd === "/") return;
          const warning: PluginArchiveWarning = { message: "Preview is live.", code: "preview.live" };
          return { warnings: [warning] };
        });
        server.addHook("workspace.archive.before", async () => {});
        // @ts-expect-error A warning needs a message.
        server.addHook("workspace.archive.before", async () => ({ warnings: [{ code: "preview.live" }] }));
        // @ts-expect-error The archive check reports warnings; it has no request to replace.
        server.addHook("workspace.archive.before", async ({ request }) => request);
        server.addHook("workspace.create.before", async ({ request }) => ({ ...request, title: "Changed" }));
        server.addHook("workspace.create.before", async () => {});
        server.addHook("agent.open.before", async () => {});
        server.addHook("agent.open.before", async ({ request }) => {
          const { metadata, ...withoutMetadata } = request;
          return withoutMetadata;
        });
        server.addHook("agent.create.before", async ({ request }) => {
          const workspace: string | null = request.workspaceId;
          // @ts-expect-error The agent's workspace is read-only.
          request.workspaceId = "wks_other";
        });
        // Results built before workspaceId existed still typecheck; the daemon keeps the id.
        server.addHook("agent.create.before", async ({ request }) => ({ config: request.config, env: request.env }));
        server.before("agent.create", ({ request }) => ({ config: request.config, env: request.env }));
        server.addHook("terminal.create.before", async ({ request }) => {
          const source: "client" | "agent" | "script" | "worktree" = request.source;
          const input: string | null = request.input;
          const program: string | null = request.command;
          // @ts-expect-error The terminal's workspace is read-only.
          request.workspaceId = "wks_other";
          // @ts-expect-error The terminal's program is read-only; return a wrap instead.
          request.command = "/usr/bin/other";
          const wrap: PluginLaunchWrap = ["/usr/bin/sandbox", "--workspace", request.workspaceId];
          return { ...request, env: { A: "1" }, wrap };
        });
        server.addHook("command.run.before", async ({ request }) => {
          const workspace: string | null = request.workspaceId;
          const purpose: "setup" | "teardown" | "port" = request.purpose;
          const runsPortScript: boolean = request.purpose === "port";
          // @ts-expect-error A command's purpose is read-only.
          request.purpose = "setup";
          // @ts-expect-error The configured command is read-only; return a wrap instead.
          request.command = "wrapper " + request.command;
          return { ...request, wrap: ["/usr/bin/sandbox"] };
        });
        server.addHook("agent.open.before", async ({ request }) => ({
          ...request,
          wrap: ["/usr/bin/sandbox", "--workspace", request.workspaceId ?? "none"],
        }));
        server.addHook("agent.turn.after", async (event, { paseo, signal }) => {
          const { agent, outcome } = event;
          const kind: "completed" | "failed" | "canceled" = outcome.kind;
          // @ts-expect-error Turn payloads carry no history; read it from the agent's timeline.
          event.timeline;
          const turn = await paseo.agents
            .ref(agent.id)
            .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
          const items: readonly AgentTimelineItem[] = turn.entries
            .filter((entry) => entry.turnId === event.turnId)
            .map(({ item }) => item);
          // @ts-expect-error Notification payloads have no creation request.
          outcome.request;
        });
        // @ts-expect-error Async handlers are required even for notifications.
        server.addHook("agent.turn.before", () => {});
        // @ts-expect-error Legacy names are only accepted by deprecated registration methods.
        server.addHook("agent.session_open", async () => {});
        // @ts-expect-error Unknown names fail typechecking.
        server.addHook("nonsense", async () => {});
        // @ts-expect-error A prepare handler must return the whole request or undefined.
        server.addHook("agent.create.before", async () => ({ invalid: true }));
        server.before("agent.session_open", ({ request }) => request);
        server.before("agent.session_open", ({ request }) => ({
          agentId: request.agentId, workspaceId: request.workspaceId, provider: request.provider,
          cwd: request.cwd, reason: request.reason, purpose: request.purpose, title: request.title,
          labels: request.labels, metadata: request.metadata, tools: request.tools, env: request.env,
          mcpServers: request.mcpServers,
        }));
        server.on("agent.turn_ended", () => {});
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("workspace archive SDK boundary", () => {
  it("archives with options, reports warnings, and keeps the positional request id", () => {
    expect(
      typeErrors(`
      import type { PaseoApi, PaseoArchiveWarning, PaseoWorkspaceArchiveResult } from "@getpaseo/client";
      async function archive(paseo: PaseoApi, forwardedRequestId?: string) {
        const result: PaseoWorkspaceArchiveResult = await paseo.workspaces.archive("wks", {
          force: true,
          requestId: "archive-1",
        });
        const warnings: PaseoArchiveWarning[] | undefined = result.warnings;
        const message: string | undefined = warnings?.[0]?.message;
        const plugin: { id: string; name: string } | undefined = warnings?.[0]?.plugin;
        await paseo.workspaces.archive("wks");
        await paseo.workspaces.archive("wks", {});
        await paseo.workspaces.ref("wks").archive({ force: true });
        // Deprecated: a positional request id keeps compiling.
        await paseo.workspaces.archive("wks", "archive-2");
        await paseo.workspaces.ref("wks").archive("archive-3");
        // Deprecated: an optional request id forwarded from a caller keeps compiling.
        await paseo.workspaces.archive("wks", forwardedRequestId);
        await paseo.workspaces.ref("wks").archive(forwardedRequestId);
        await paseo.workspaces.ref("wks").archive();
        // @ts-expect-error force is a boolean
        await paseo.workspaces.archive("wks", { force: "yes" });
        void message;
        void plugin;
      }
      void archive;
    `),
    ).toEqual([]);
  });
});

describe("agent session reload SDK boundary", () => {
  it("exposes reload separately from snapshot refresh", () => {
    expect(
      typeErrors(`
      import { type PluginServerContext } from "@getpaseo/plugin/server";
      import { type PaseoAgentRefetchResult } from "@getpaseo/client";
      async function reload(server: PluginServerContext, paseo: import("@getpaseo/client").PaseoApi) {
        const agent = paseo.agents.ref("chosen-agent");
        const read: PaseoAgentRefetchResult | null = await agent.refresh("read-snapshot");
        const reopened: PaseoAgentRefetchResult | null = await agent.reload({ requestId: "reload-session" });
        await agent.send("Answer decision", { activeTurnBehavior: "queue" });
        await agent.reload();
        // @ts-expect-error reload options can grow without a positional signature change
        await agent.reload("reload-session");
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin subscription SDK boundary", () => {
  it("types contracts, overloaded handlers, the client hook, and the client entry handle", () => {
    expect(
      typeErrors(`
      import { defineRpc, defineSubscription, type PluginCleanup, type SubscriptionEvent, type SubscriptionInput } from "@getpaseo/plugin";
      import type { PluginClientContext } from "@getpaseo/plugin/client";
      import { useRpc, useSubscription } from "@getpaseo/plugin/client";
      import type { PluginServerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
      import { z } from "zod";
      const diffWatch = defineSubscription({
        name: "diff.watch",
        input: z.object({ a: z.string(), b: z.string() }),
        event: z.object({ path: z.string(), status: z.enum(["added", "modified", "deleted"]) }),
      });
      const frames = defineSubscription({
        name: "screen.capture",
        input: z.object({ display: z.number() }),
        event: z.union([z.instanceof(Uint8Array), z.object({ type: z.literal("resized"), width: z.number() })]),
      });
      const thumbnail = defineRpc({ name: "thumbnail.render", input: z.object({ path: z.string() }), output: z.instanceof(Uint8Array) });
      const input: SubscriptionInput<typeof diffWatch> = { a: "main", b: "HEAD" };
      const event: SubscriptionEvent<typeof diffWatch> = { path: "a.ts", status: "added" };
      function server(server: PluginServerContext) {
        server.handle(diffWatch, ({ a, b }, { push, signal, paseo }: PluginSubscriptionContext<SubscriptionEvent<typeof diffWatch>>) => {
          const pushed: Promise<void> = push({ path: a + b, status: "modified" });
          // @ts-expect-error events follow the contract
          void push({ path: 1, status: "modified" });
          signal.addEventListener("abort", () => undefined, { once: true });
        });
        server.handle(diffWatch, () => {
          const cleanup: PluginCleanup = () => undefined;
          return cleanup;
        });
        server.handle(diffWatch, async () => {
          return async () => undefined;
        });
        server.handle(frames, async (_input, { push }) => {
          await push(new Uint8Array(4));
          await push({ type: "resized", width: 2 });
        });
        server.handle(thumbnail, ({ path }) => new Uint8Array(path.length));
        // @ts-expect-error subscription handlers receive push, not an output
        server.handle(diffWatch, () => ({ path: "a", status: "added" as const }) as unknown as number);
        // @ts-expect-error async subscription handlers cannot resolve to a non-cleanup value
        server.handle(diffWatch, async () => 123);
      }
      function Panel() {
        const state = useSubscription(diffWatch, { a: "main", b: "HEAD" }, (change) => {
          const status: "added" | "modified" | "deleted" = change.status;
        });
        if (state.status === "error") state.error.message;
        // @ts-expect-error the hook has no ready state, only live
        if (state.status === "ready") return null;
        useSubscription(frames, { display: 1 }, (event) => {
          if (event instanceof Uint8Array) event.byteLength;
          else event.width;
        });
        const render = useRpc(thumbnail);
        void render({ path: "x" }).then((png: Uint8Array) => png.byteLength);
        return null;
      }
      function client(client: PluginClientContext) {
        const controller = new AbortController();
        const remover = client.subscribe(diffWatch, { a: "main", b: "HEAD" }, (change) => change.path, { signal: controller.signal });
        const ready: Promise<void> = remover.ready;
        const released: Promise<void> = remover.release();
        remover();
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("sidebar data SDK boundary", () => {
  it("keeps a project's kind non-null while a workspace may have no project", () => {
    expect(
      typeErrors(`
      import type { PluginProjectSnapshot, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
      function read(project: PluginProjectSnapshot, workspace: PluginWorkspaceSnapshot) {
        const kind: "git" | "non_git" | "directory" = project.kind;
        const workspaceProjectKind: PluginProjectSnapshot["kind"] | null = workspace.projectKind;
        // @ts-expect-error a project always has a kind
        const missing: PluginProjectSnapshot["kind"] = null;
        void kind; void workspaceProjectKind; void missing;
      }
    `),
    ).toEqual([]);
  });

  it("accepts references and preserves string-id panel consumers", () => {
    expect(
      typeErrors(`
      import { useWorkspace, useAgent, usePaseo, type PluginClientContext, type PluginSidebarViewProps, type WorkspaceRef, type AgentRef, useProject, useTerminal, useWorkspaces, useAgents, useProjects, useTerminals, type ProjectRef, type TerminalRef, type Query, type Group } from "@getpaseo/plugin/client";
      import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
      function Panel({ workspace, agent }: { workspace: WorkspaceRef; agent: AgentRef }) {
        const snapshot: PluginWorkspaceSnapshot | null = useWorkspace(workspace);
        const workspaceIssues: unknown = snapshot?.metadata.issues;
        void workspaceIssues;
        if (snapshot) {
          const owner: ProjectRef | null = snapshot.project;
          const projectFields: [string | null, string | null, string | null, "git" | "non_git" | "directory" | null] = [snapshot.projectId, snapshot.projectDisplayName, snapshot.projectRootPath, snapshot.projectKind];
          // @ts-expect-error a workspace may belong to no project
          const projectKey: string = snapshot.project.key;
          void owner; void projectFields; void projectKey;
        }
        const ownedBy: readonly WorkspaceRef[] = useWorkspaces({ where: item => item.project?.key === "project-key" });
        void ownedBy;
        const title: string | null = useWorkspace("workspace", item => item.name);
        const status = useAgent(agent, item => ({ status: item.status }), (a, b) => a?.status === b?.status);
        const agentSnapshot = useAgent(agent);
        const custom = useWorkspace(workspace, undefined, (a, b) => a?.name === b?.name);
        const workspaces: readonly WorkspaceRef[] = useWorkspaces({ orderBy: "name" });
        const groups: readonly Group<AgentRef>[] = useAgents({ groupBy: item => item.status });
        const projects: readonly ProjectRef[] = useProjects({ hosts: [workspace.hostId] });
        const terminals: readonly TerminalRef[] = useTerminals();
        const paseo = usePaseo();
        void paseo.workspaces.ref(workspace).setPinned(true);
        void paseo.workspaces.ref(workspace).setLabel("Later", { assigned: true });
        void paseo.workspaces.ref(workspace).setMetadata({ issues: ["https://github.com/getpaseo/paseo/issues/1"], body: null });
        void paseo.workspaces.ref("old-id").setTitle("Title");
        if (projects[0]) { paseo.projects.ref(projects[0]).open(); void paseo.projects.ref(projects[0]).createWorkspace(); }
        if (terminals[0]) { paseo.terminals.ref(terminals[0]).focus(); void paseo.terminals.ref(terminals[0]).kill(); }
        void paseo.agents.ref(agent);
        if (projects[0]) useProject(projects[0], item => item.displayName);
        if (terminals[0]) useTerminal(terminals[0]);
        function View(props: PluginSidebarViewProps) {
          props.navigation.openWorkspace(workspace);
          props.navigation.openAgent(agent);
          props.dismiss();
          return null;
        }
        function contribute(client: PluginClientContext) {
          client.addSidebarView({ id: "workspaces", title: "Workspaces", Component: View });
        }
        const query: Query<PluginWorkspaceSnapshot> = { hosts: [workspace.hostId], orderBy: ["name", "desc"] };
        return null;
      }
    `),
    ).toEqual([]);
  });
});

describe("worktree manager SDK boundary", () => {
  it("types create, remove, and restore handlers with discriminated results and cleanup", () => {
    expect(
      typeErrors(`
      import type {
        PluginServerContext,
        WorktreeManagerRegistration,
        PluginWorktreeCreateInput,
        PluginWorktreeCreateResult,
        PluginWorktreeRemoveRequest,
        PluginWorktreeRemoveResult,
        PluginWorktreeRestoreRequest,
        PluginWorktreeRestoreResult,
      } from "@getpaseo/plugin/server";

      export default function contribute(server: PluginServerContext) {
        const manager: WorktreeManagerRegistration = {
          async create(request: PluginWorktreeCreateInput, { paseo, signal }) {
            const untrusted: boolean = request.untrusted;
            const headSha: string | undefined = request.headSha;
            void headSha;
            // @ts-expect-error untrusted is read-only
            request.untrusted = true;
            // @ts-expect-error headSha is read-only
            request.headSha = "deadbeef";
            if (request.kind === "branch-off") {
              const start: string = request.startPoint ?? request.baseRef;
              // @ts-expect-error startPoint is read-only
              request.startPoint = "other";
              if (!start || untrusted) return;
            }
            if (signal.aborted) return;
            void paseo;
            const result: PluginWorktreeCreateResult = { type: "created", path: request.path };
            return result;
          },
          async remove(request: PluginWorktreeRemoveRequest, { signal }) {
            const reason: "archive" | "rollback" = request.reason;
            const force: boolean = request.force;
            const untrusted: boolean = request.untrusted;
            // @ts-expect-error remove request fields are read-only
            request.path = "/other";
            if (!reason || !force || untrusted || signal.aborted) return;
            const result: PluginWorktreeRemoveResult = { type: "removed" };
            return result;
          },
          async restore(request: PluginWorktreeRestoreRequest) {
            const untrusted: boolean = request.untrusted;
            void untrusted;
            if (request.target.type === "commit") return;
            if (request.target.type === "from-base") {
              const base: string = request.target.baseRef;
              void base;
            }
            const result: PluginWorktreeRestoreResult = { type: "restored", path: request.path };
            return result;
          },
        };
        const dispose: () => void = server.registerWorktreeManager(manager);
        server.registerWorktreeManager({
          // @ts-expect-error create result requires discriminant
          async create() {
            return { path: "/tmp/wt" };
          },
        });
        return dispose;
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin attachments and tool call images SDK boundary", () => {
  it("types binary attachments.saveImage on server and provider contexts and ToolCallImage on tool_call items", () => {
    expect(
      typeErrors(`
      import type {
        PluginAttachments,
        PluginServerContext,
        SavePluginImageInput,
        SavedPluginImage,
      } from "@getpaseo/plugin/server";
      import type {
        PluginAttachments as ProviderPluginAttachments,
        ProviderConnectRequest,
        ProviderRegistration,
        ProviderTimelineItem,
        SavePluginImageInput as ProviderSavePluginImageInput,
        SavedPluginImage as ProviderSavedPluginImage,
        ToolCallImage,
      } from "@getpaseo/plugin/server/provider";

      export async function saveFromServer(server: PluginServerContext): Promise<SavedPluginImage> {
        const attachments: PluginAttachments = server.attachments;
        const input: SavePluginImageInput = {
          data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
          mimeType: "image/png",
        };
        // @ts-expect-error attachments handle is read-only
        server.attachments = attachments;
        // @ts-expect-error data must be raw Uint8Array bytes, never a base64 string
        await attachments.saveImage({ data: "iVBORw0KGgo=", mimeType: "image/png" });
        return await attachments.saveImage(input);
      }

      export function createProvider(): ProviderRegistration {
        return {
          id: "image-example",
          label: "Image Example",
          async connect(request: ProviderConnectRequest) {
            const attachments: ProviderPluginAttachments | undefined = request.attachments;
            const input: ProviderSavePluginImageInput = {
              data: new Uint8Array([1, 2, 3]),
              mimeType: "image/webp",
            };
            const saved: ProviderSavedPluginImage | undefined = await attachments?.saveImage(input);
            // @ts-expect-error request.attachments is read-only
            request.attachments = attachments;
            const image: ToolCallImage = {
              source: saved?.path ?? "/tmp/example.webp",
              mimeType: saved?.mimeType,
              alt: "Preview",
            };
            const validItem: ProviderTimelineItem = {
              id: "call-1",
              type: "tool_call",
              callId: "call-1",
              name: "screenshot",
              status: "completed",
              error: null,
              detail: { type: "read", filePath: image.source },
              images: [image],
            };
            const invalidInlineItem: ProviderTimelineItem = {
              id: "call-2",
              type: "tool_call",
              callId: "call-2",
              name: "screenshot",
              status: "completed",
              error: null,
              detail: { type: "read", filePath: "/tmp/example.png" },
              // @ts-expect-error inline base64 variants are not part of ToolCallImage
              images: [{ type: "inline", data: "AAAA", mimeType: "image/png" }],
            };
            void validItem;
            void invalidInlineItem;
            return {
              version: 1,
              capabilities: [],
              async send() {},
              onEvent() {
                return () => {};
              },
              async close() {},
            };
          },
        };
      }
    `),
    ).toEqual([]);
  }, 30_000);
});

describe("plugin notifications SDK boundary", () => {
  it("types server notification sends and client tap handlers with capabilities and cleanup", () => {
    expect(
      typeErrors(`
      import type {
        PluginServerContext,
        PluginNotifications,
        PluginNotificationSendInput,
        PluginNotificationSendResult,
        PluginNotificationOpenTarget,
      } from "@getpaseo/plugin/server";
      import type {
        PluginClientContext,
        PluginHostNavigationActions,
        PluginNotificationOpenContext,
        PluginNotificationOpenEvent,
        PluginNotificationOpenHandler,
      } from "@getpaseo/plugin/client";

      export async function sendFromServer(server: PluginServerContext) {
        const notifications: PluginNotifications = server.notifications;
        const target: PluginNotificationOpenTarget = {
          type: "screen",
          screenId: "details",
          params: { id: "42" },
        };
        const input: PluginNotificationSendInput = {
          title: "Build failed",
          body: "Check the logs",
          key: "build:42",
          open: target,
          data: { buildId: 42, ok: false, tags: ["ci"] },
        };
        const result: PluginNotificationSendResult = await notifications.send(input);
        if (result.status === "sent") {
          const id: string = result.notificationId;
          void id;
        }
        if (result.status === "suppressed") {
          const reason: "focused" = result.reason;
          void reason;
          // @ts-expect-error a suppressed notification has no notificationId
          void result.notificationId;
        }
        await server.notifications.send({
          title: "Agent ready",
          body: "Done",
          open: { type: "agent", agentId: "agent-1" },
        });
        await server.notifications.send({
          title: "Workspace ready",
          body: "Done",
          open: { type: "workspace", workspaceId: "ws-1" },
        });
        // @ts-expect-error data must be JSON values
        await server.notifications.send({ title: "Bad", body: "Bad", data: { fn: () => {} } });
        // @ts-expect-error open target requires a known type discriminant
        await server.notifications.send({ title: "Bad", body: "Bad", open: { type: "unknown" } });
      }

      export function contributeClient(client: PluginClientContext) {
        const handler: PluginNotificationOpenHandler = (context: PluginNotificationOpenContext) => {
          const navigation: PluginHostNavigationActions = context.navigation;
          void navigation;
          const event: PluginNotificationOpenEvent = context.event;
          const kind: "opened" = event.type;
          const id: string = event.notificationId;
          void kind;
          void id;
          // @ts-expect-error event fields are read-only
          event.notificationId = "other";
          if (event.data) {
            // @ts-expect-error event data record is read-only
            event.data.extra = "nope";
          }
          if (typeof event.data?.agentId === "string") {
            context.navigation.openAgent({ agentId: event.data.agentId, focusHost: true });
          } else if (typeof event.data?.workspaceId === "string") {
            context.navigation.openWorkspace({ workspaceId: event.data.workspaceId });
          } else {
            context.openScreen({ screenId: "main", params: { from: "notification" } });
          }
        };
        const cleanup = client.onNotificationOpen(handler);
        return cleanup;
      }
    `),
    ).toEqual([]);
  });
});

describe("tunnel provider SDK boundary", () => {
  it("types tunnel provider registration, status union, lifecycle events, and cleanup", () => {
    expect(
      typeErrors(`
      import type {
        PluginServerContext,
        TunnelEvent,
        TunnelOpenContext,
        TunnelProviderRegistration,
        TunnelProviderStatus,
        TunnelStability,
        TunnelStatusContext,
        TunnelTarget,
      } from "@getpaseo/plugin/server";

      export default function contribute(server: PluginServerContext) {
        const provider: TunnelProviderRegistration = {
          id: "acme-tunnel",
          label: "Acme Tunnel",
          description: "Expose local HTTP targets through Acme.",
          docsUrl: "https://example.com/docs/tunnel",
          async status({ paseo, signal }: TunnelStatusContext): Promise<TunnelProviderStatus> {
            void paseo;
            if (signal.aborted) {
              return {
                status: "unavailable",
                reason: "Probe aborted",
                installUrl: "https://example.com/install",
                fixHint: "Retry the probe.",
              };
            }
            return { status: "available", detail: "v1.0.0" };
          },
          async open(target: TunnelTarget, { paseo, signal, report }: TunnelOpenContext) {
            const id: string = target.id;
            const host: string = target.host;
            const port: number = target.port;
            const label: string | undefined = target.label;
            const slug: string | undefined = target.slug;
            void [id, host, port, label, slug, paseo];
            // @ts-expect-error target fields are read-only
            target.port = 8080;
            const stability: TunnelStability = "ephemeral";
            const connecting: TunnelEvent = { type: "connecting" };
            const ready: TunnelEvent = {
              type: "ready",
              url: "https://demo.example.com",
              stability,
            };
            const reconnecting: TunnelEvent = { type: "reconnecting", reason: "network changed" };
            const error: TunnelEvent = { type: "error", message: "dropped", recoverable: true };
            const closed: TunnelEvent = { type: "closed", reason: "aborted" };
            report(connecting);
            report(ready);
            report(reconnecting);
            report(error);
            report(closed);
            // @ts-expect-error ready event requires a url
            report({ type: "ready" });
            // @ts-expect-error status requires a valid discriminant
            const badStatus: TunnelProviderStatus = { available: true };
            void badStatus;
            void signal;
          },
        };
        const dispose: () => void = server.registerTunnelProvider(provider);
        return dispose;
      }
    `),
    ).toEqual([]);
  });
});

describe("provider icon SDK boundary", () => {
  it("exposes ProviderIcon and PluginProviderIconProps from client UI and client types", () => {
    expect(
      typeErrors(`
      import type {
        PluginClientContext,
        PluginProviderIconProps,
        PluginSurfaceProps,
      } from "@getpaseo/plugin/client";
      import {
        Icon,
        ProviderIcon,
        type PluginProviderIconProps as UiProviderIconProps,
      } from "@getpaseo/plugin/client/ui";

      function Surface({ host, theme }: PluginSurfaceProps) {
        const explicit: PluginProviderIconProps = {
          provider: "codex",
          hostId: host.id,
          size: 18,
          color: theme.colors.foreground,
        };
        const implicit: UiProviderIconProps = {
          provider: "claude",
        };
        return (
          <>
            <Icon name="Settings" size={18} color={theme.colors.foreground} />
            <ProviderIcon {...explicit} />
            <ProviderIcon {...implicit} />
            {/* @ts-expect-error provider is required */}
            <ProviderIcon hostId={host.id} />
            {/* @ts-expect-error hostId must be a string when passed */}
            <ProviderIcon provider="codex" hostId={123} />
          </>
        );
      }

      export default function contribute(client: PluginClientContext) {
        client.addScreen({ id: "main", title: "Main", Component: Surface });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("agent chat SDK boundary", () => {
  it("exposes AgentChat and its props from client UI", () => {
    expect(
      typeErrors(`
      import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
      import {
        AgentChat,
        type AgentChatComposer,
        type AgentChatProps,
      } from "@getpaseo/plugin/client/ui";

      const plain: AgentChatComposer = { controls: "none", placeholder: "Message this agent" };

      function Screen({ host, params }: PluginScreenProps) {
        const props: AgentChatProps = { agentId: params.agentId ?? "", hostId: host.id };
        return (
          <>
            <AgentChat {...props} />
            <AgentChat agentId="agent-1" composer={plain} />
            <AgentChat agentId="agent-1" composer={{ controls: "all" }} />
            <AgentChat agentId="agent-1" composer={false} testID="chat" />
            {/* @ts-expect-error agentId is required */}
            <AgentChat hostId={host.id} />
            {/* @ts-expect-error composer is false or options, never true */}
            <AgentChat agentId="agent-1" composer={true} />
            {/* @ts-expect-error controls is "all" or "none" */}
            <AgentChat agentId="agent-1" composer={{ controls: "some" }} />
          </>
        );
      }

      export default function contribute(client: PluginClientContext) {
        client.addScreen({ id: "main", title: "Main", Component: Screen });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("ACP session observer SDK boundary", () => {
  it("exposes createSessionObserver and AcpSessionObserver types without breaking root invariants", () => {
    expect(
      typeErrors(`
      import {
        runAcpProvider,
        type AcpSessionObserver,
        type AcpSessionObserverContext,
        type AcpSessionObserverEvent,
        type AcpTransformer,
      } from "@getpaseo/plugin/server/acp";

      const transformer: AcpTransformer = {
        createSessionObserver(context: AcpSessionObserverContext): AcpSessionObserver {
          const childOpened: AcpSessionObserverEvent = {
            type: "session.opened",
            sessionId: "child-1",
            parentSessionId: context.sessionId,
            toolCallId: "call-1",
            capabilities: [],
            restoration: "parent",
            cwd: context.cwd,
            title: context.nativeSessionId,
          };
          context.emit(childOpened);
          // @ts-expect-error observer session.opened must set restoration: "parent"
          context.emit({ type: "session.opened", sessionId: "c", parentSessionId: context.sessionId, capabilities: [], restoration: "core", cwd: context.cwd });
          // @ts-expect-error observer session.opened requires parentSessionId
          context.emit({ type: "session.opened", sessionId: "c", capabilities: [], restoration: "parent", cwd: context.cwd });
          return {
            onToolCall(snapshot) {
              void snapshot.id;
            },
            onTurnEnd(outcome) {
              void outcome.state;
            },
            async onReady() {},
            async onClose() {},
          };
        },
      };

      void runAcpProvider({
        id: "acp-subsession",
        label: "ACP Subsession",
        command: ["agent", "acp"],
        transformers: [transformer],
      });
    `),
    ).toEqual([]);
  });
});

describe("ACP transformer SDK boundary", () => {
  it("types toolCallTimeline returning an AcpToolCallTimelineResult or undefined", () => {
    expect(
      typeErrors(`
      import type {
        AcpToolCallContext,
        AcpToolCallSnapshot,
        AcpToolCallTimelineResult,
        AcpTransformer,
      } from "@getpaseo/plugin/server/acp";

      function mapSteps(
        call: AcpToolCallSnapshot,
        context: AcpToolCallContext,
      ): AcpToolCallTimelineResult | undefined {
        if (call.name !== "update_steps") return undefined;
        if (call.status === "in_progress" && context.previous === undefined) return { items: [] };
        return {
          items: [
            {
              type: "todo",
              id: "acp-plan",
              items: [{ text: call.title, completed: call.status === "completed" }],
            },
          ],
        };
      }

      const valid: AcpTransformer = {
        toolCallTimeline: mapSteps,
      };

      const invalidBareItem: AcpTransformer = {
        // @ts-expect-error toolCallTimeline must return { items } or undefined, not a bare item
        toolCallTimeline() {
          return {
            type: "todo",
            id: "acp-plan",
            items: [{ text: "Step", completed: false }],
          };
        },
      };

      const invalidBareArray: AcpTransformer = {
        // @ts-expect-error toolCallTimeline must return { items } or undefined, not a bare array
        toolCallTimeline() {
          return [];
        },
      };

      const invalidItem: AcpTransformer = {
        // @ts-expect-error toolCallTimeline items must be ProviderTimelineItem
        toolCallTimeline() {
          return { items: [{ type: "not_a_timeline_item" }] };
        },
      };

      const invalidPrimitive: AcpTransformer = {
        // @ts-expect-error toolCallTimeline cannot return a primitive
        toolCallTimeline() {
          return 42;
        },
      };

      void [valid, invalidBareItem, invalidBareArray, invalidItem, invalidPrimitive];
    `),
    ).toEqual([]);
  });
});

describe("composer pill item SDK boundary", () => {
  it("types addComposerPillItem, PluginComposerPillItemProps, and ComposerPill", () => {
    expect(
      typeErrors(`
      import type {
        PluginClientContext,
        PluginComposerPillItemContribution,
        PluginComposerPillItemProps,
        PluginComposerPillPopoverProps,
        PluginPopoverProps,
        PluginSidebarItemProps,
      } from "@getpaseo/plugin/client";
      import { ComposerPill, type ComposerPillProps } from "@getpaseo/plugin/client/ui";
      import { Text } from "react-native";

      function Details({ theme, close, openScreen }: PluginPopoverProps) {
        openScreen({ screenId: "main", params: { from: "pill" } });
        close();
        return <Text style={{ color: theme.colors.foreground }}>Details</Text>;
      }

      function Scoped({ workspaceId, agentId, close }: PluginComposerPillPopoverProps) {
        close();
        return <Text>{\`\${workspaceId}:\${agentId}\`}</Text>;
      }

      function SidebarEntry({ openPopover }: PluginSidebarItemProps) {
        // @ts-expect-error a sidebar item has no workspace or agent to hand its popover
        openPopover(Scoped);
        openPopover(Details);
        return null;
      }
      void SidebarEntry;

      function InboxPill({ workspaceId, agentId, openPopover, openScreen }: PluginComposerPillItemProps) {
        const props: ComposerPillProps = {
          icon: "Inbox",
          label: \`\${workspaceId}:\${agentId}\`,
          title: "Open inbox",
          disabled: false,
          async onPress() {
            openPopover(Details);
            openPopover(Scoped);
          },
        };
        if (workspaceId === "hidden") return null;
        if (workspaceId === "screen") {
          return <ComposerPill icon="ExternalLink" label="Screen" onPress={() => openScreen({ screenId: "main" })} />;
        }
        return <ComposerPill {...props} />;
      }

      export default function contribute(client: PluginClientContext) {
        const contribution: PluginComposerPillItemContribution = {
          id: "inbox",
          title: "Inbox",
          Component: InboxPill,
        };
        const remove: () => void = client.addComposerPillItem(contribution);
        // @ts-expect-error title is required on composer pill item contribution
        client.addComposerPillItem({ id: "missing-title", Component: InboxPill });
        // @ts-expect-error label is required on ComposerPill
        void (<ComposerPill icon="Inbox" onPress={() => {}} />);
        // @ts-expect-error onPress is required on ComposerPill
        void (<ComposerPill icon="Inbox" label="Inbox" />);
        return remove;
      }
    `),
    ).toEqual([]);
  });
});

describe("HtmlFrame SDK boundary", () => {
  it("exposes HtmlFrame and its evolvable event, CSP, and handle contracts from client UI", () => {
    expect(
      typeErrors(`
      import { useRef } from "react";
      import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
      import {
        HtmlFrame,
        type HtmlFrameContentHeightEvent,
        type HtmlFrameCsp,
        type HtmlFrameErrorEvent,
        type HtmlFrameHandle,
        type HtmlFrameProps,
      } from "@getpaseo/plugin/client/ui";

      function Surface(_props: PluginSurfaceProps) {
        const ref = useRef<HtmlFrameHandle>(null);
        const csp: HtmlFrameCsp = {
          resourceDomains: ["https://cdn.jsdelivr.net/npm/"],
          connectDomains: ["https://api.example.com", "wss://live.example.com"],
        };
        const onContentHeight = (event: HtmlFrameContentHeightEvent) => {
          const px: number = event.height;
          void px;
        };
        const onError = (event: HtmlFrameErrorEvent) => {
          if (event.type === "csp") {
            const list: "resourceDomains" | "connectDomains" = event.list;
            const entry: string | undefined = event.entry;
            void [list, entry];
          } else if (event.type === "message") {
            const direction: "inbound" | "outbound" = event.direction;
            void direction;
          } else if (
            event.type === "script" ||
            event.type === "navigation" ||
            event.type === "load"
          ) {
            const text: string = event.message;
            void text;
          }
        };
        const props: HtmlFrameProps = {
          html: "<p>hi</p>",
          csp,
          autoHeight: { min: 80, max: 600 },
          onContentHeight,
          onError,
          onMessage: (message) => {
            ref.current?.postMessage({ ack: message });
          },
        };
        return (
          <>
            <HtmlFrame ref={ref} {...props} />
            <HtmlFrame html="<p>fixed</p>" height={240} />
            <HtmlFrame html="<p>fill</p>" fill />
            {/* @ts-expect-error html is required */}
            <HtmlFrame height={200} />
            {/* @ts-expect-error onError receives a discriminated event object, not a bare string */}
            <HtmlFrame html="<p>x</p>" onError={(message: string) => void message} />
            {/* @ts-expect-error onContentHeight receives an object with height, not a bare number */}
            <HtmlFrame html="<p>x</p>" onContentHeight={(height: number) => void height} />
          </>
        );
      }

      export default function contribute(client: PluginClientContext) {
        client.addScreen({ id: "main", title: "Main", Component: Surface });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin actions and shortcuts SDK boundary", () => {
  it("lets a plugin add actions and keybindings, handle them in scopes, and show their keys", () => {
    expect(
      typeErrors(`
      import {
        useActionHandler,
        useActionScope,
        type PluginActionContribution,
        type PluginActionEvent,
        type PluginActionScope,
        type PluginClientContext,
        type PluginCommandCenterActionItem,
        type PluginCommandCenterItemContribution,
        type PluginKeybindingContribution,
        type PluginWorkspacePanelProps,
      } from "@getpaseo/plugin/client";
      import { Shortcut, type ShortcutProps } from "@getpaseo/plugin/client/ui";
      import { useState } from "react";
      import { Pressable, Text, TextInput, View } from "react-native";

      function DecisionList({ active }: { active: boolean }) {
        const [index, setIndex] = useState(0);
        const scope: PluginActionScope | null = useActionScope("list", { active });
        useActionHandler("decision.next", (event: PluginActionEvent) => {
          if (event.action !== "decision.next") return { handled: false };
          setIndex(index + 1);
        }, { scope });
        return <TextInput placeholder={String(index)} />;
      }

      function DecisionPanel({ theme }: PluginWorkspacePanelProps) {
        const [canSubmit] = useState(true);
        useActionScope("decision");
        useActionHandler("decision.submit", async () => {}, { enabled: canSubmit });
        const badge: ShortcutProps = { action: "decision.submit" };
        return (
          <View>
            <DecisionList active />
            <Pressable onPress={() => {}}>
              <Text style={{ color: theme.colors.foreground }}>Submit</Text>
              <Shortcut {...badge} />
            </Pressable>
          </View>
        );
      }

      export default function contribute(client: PluginClientContext) {
        const open: PluginActionContribution = {
          id: "open",
          title: "Open Inbox",
          icon: "Inbox",
          context: "global",
          run: ({ openScreen }) => openScreen({ screenId: "inbox" }),
        };
        const removers: Array<() => void> = [
          client.addAction(open),
          client.addAction({ id: "decision.next", title: "Next decision", context: "global" }),
          client.addAction({
            id: "decision.submit",
            title: "Submit decision",
            context: "workspace",
            async run({ workspace, workspaceLayout }) {
              workspaceLayout.open({ panelId: workspace.id });
            },
          }),
          client.addAction({
            id: "agent.summarize",
            title: "Summarize agent",
            context: "agent",
            run: ({ agent }) => void agent.id,
          }),
        ];
        const binding: PluginKeybindingContribution = { action: "open", combo: "Mod+Shift+I" };
        const row: PluginCommandCenterActionItem = { id: "next", action: "decision.next" };
        // Items written before action rows keep their title.
        const command: PluginCommandCenterItemContribution = {
          id: "legacy",
          title: " Legacy ",
          icon: "Inbox",
          context: "global",
          onSelect() {},
        };
        void command.title.trim();
        removers.push(
          client.addKeybinding(binding),
          client.addKeybinding({ action: "decision.next", combo: "J", when: { scope: "list" } }),
          client.addKeybinding({ id: "decision.next-arrow", action: "decision.next", combo: "ArrowDown", when: { scope: "list" } }),
          client.addCommandCenterItem({ id: "open-inbox", action: "open", keywords: ["decisions"] }),
          client.addCommandCenterItem(row),
          client.addWorkspacePanel({ id: "decisions", title: "Decisions", icon: "Inbox", Component: DecisionPanel }),
        );
        // @ts-expect-error a global action's run receives no workspace
        client.addAction({ id: "bad", title: "Bad", context: "global", run: ({ workspace }) => void workspace });
        // @ts-expect-error an action declares where it runs
        client.addAction({ id: "no-context", title: "No context" });
        // @ts-expect-error a keybinding names the action it runs
        client.addKeybinding({ combo: "K" });
        // @ts-expect-error SDK v1 bindings take only a scope condition
        client.addKeybinding({ action: "open", combo: "K", when: { editable: false } });
        // @ts-expect-error Shortcut names an action
        void (<Shortcut />);
        return () => {
          for (const remove of removers) remove();
        };
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin chat footer item SDK boundary", () => {
  it("exposes addChatFooterItem with identity, host props, and openScreen", () => {
    expect(
      typeErrors(`
      import {
        useAgent,
        type PluginChatFooterItemContribution,
        type PluginChatFooterItemProps,
        type PluginClientContext,
      } from "@getpaseo/plugin/client";
      import { Pressable, Text } from "react-native";

      function AgentFooter(props: PluginChatFooterItemProps) {
        const { agentId, host, theme, layout, openScreen } = props;
        const title = useAgent(agentId, (entry) => entry.title);
        const id: string = agentId;
        const hostId: string = host.id;
        const compact: boolean = layout.compact;
        // @ts-expect-error activeCalls is not exposed on PluginChatFooterItemProps
        void props.activeCalls;
        void id;
        void hostId;
        void compact;
        // @ts-expect-error openScreen takes { screenId, params? }
        openScreen("inbox");
        return (
          <Pressable onPress={() => openScreen({ screenId: "inbox", params: { agentId } })}>
            <Text style={{ color: theme.colors.foreground }}>{title ?? agentId}</Text>
          </Pressable>
        );
      }

      export default function contribute(client: PluginClientContext) {
        const contribution: PluginChatFooterItemContribution = {
          id: "questions",
          Component: AgentFooter,
        };
        const remove = client.addChatFooterItem(contribution);
        // @ts-expect-error id is required
        client.addChatFooterItem({ Component: AgentFooter });
        // @ts-expect-error Component is required
        client.addChatFooterItem({ id: "missing-component" });
        return remove;
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin user message action SDK boundary", () => {
  it("hands the message to isVisible and, with the agent context, to onPress", () => {
    expect(
      typeErrors(`
      import type { PluginClientContext, PluginUserMessage } from "@getpaseo/plugin/client";

      export default function contribute(client: PluginClientContext) {
        const seen: PluginUserMessage[] = [];
        const remove = client.addUserMessageAction({
          id: "again",
          title: "Use again",
          icon: "RotateCw",
          isVisible: ({ agentId, message }) => agentId !== "" && message.author !== undefined,
          async onPress({ agent, message, composers }) {
            seen.push(message);
            const id: string = message.messageId;
            const sentAt: Date = message.sentAt;
            const clientId: string | undefined = message.clientMessageId;
            void [id, sentAt, clientId, composers({ agentId: agent.id })];
            // @ts-expect-error the message is read-only
            message.text = "changed";
          },
        });
        // @ts-expect-error onPress is required
        client.addUserMessageAction({ id: "again", title: "Use again", icon: "RotateCw" });
        return remove;
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin chat surface workspace SDK boundary", () => {
  it("gives chat footers and timeline renderers an optional workspaceId", () => {
    expect(
      typeErrors(`
      import type {
        PluginChatFooterItemProps,
        PluginTimelineItemProps,
      } from "@getpaseo/plugin/client";

      export function read(footer: PluginChatFooterItemProps, row: PluginTimelineItemProps) {
        const footerWorkspace: string | undefined = footer.workspaceId;
        const rowWorkspace: string | undefined = row.workspaceId;
        // @ts-expect-error older apps and unlinked agents pass no workspaceId
        const footerRequired: string = footer.workspaceId;
        // @ts-expect-error older apps and unlinked agents pass no workspaceId
        const rowRequired: string = row.workspaceId;
        void [footerWorkspace, rowWorkspace, footerRequired, rowRequired];
      }
    `),
    ).toEqual([]);
  });

  it("gives timeline renderers an optional openScreen", () => {
    expect(
      typeErrors(`
      import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";

      export function open({ openScreen }: PluginTimelineItemProps) {
        openScreen?.({ screenId: "details", params: { from: "timeline" } });
        // @ts-expect-error older apps pass no openScreen
        openScreen({ screenId: "details" });
        // @ts-expect-error openScreen takes { screenId, params? }
        openScreen?.("details");
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin Markdown workspace SDK boundary", () => {
  it("names a Markdown workspace by ID or reference, never by directory", () => {
    expect(
      typeErrors(`
      import { useWorkspace, type AgentRef, type WorkspaceRef } from "@getpaseo/plugin/client";
      import { Markdown, type MarkdownProps } from "@getpaseo/plugin/client/ui";

      export function Notes({ workspace, agent }: { workspace: WorkspaceRef; agent: AgentRef }) {
        const props: MarkdownProps = { children: "#12", workspace };
        const directory = useWorkspace(workspace, item => item.directory);
        return (
          <>
            <Markdown {...props} />
            <Markdown>inherited</Markdown>
            <Markdown workspace="workspace-1">by ID</Markdown>
            <Markdown workspace={workspace}>by reference</Markdown>
            {/* @ts-expect-error another entity's reference names no workspace */}
            <Markdown workspace={agent}>agent</Markdown>
            {/* @ts-expect-error a bare host and ID pair is not a reference */}
            <Markdown workspace={{ hostId: "host", id: "workspace-1" }}>pair</Markdown>
            {/* @ts-expect-error Paseo resolves the directory itself */}
            <Markdown workspaceRoot={directory}>root</Markdown>
          </>
        );
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin host navigation SDK boundary", () => {
  it("gives every host-scoped surface the same optional navigation", () => {
    expect(
      typeErrors(`
      import type {
        PluginAgentPanelProps,
        PluginButtonContentProps,
        PluginChatFooterItemProps,
        PluginComposerPillItemProps,
        PluginComposerPillPopoverProps,
        PluginFilePanelProps,
        PluginPopoverProps,
        PluginScreenProps,
        PluginSettingsScreenContribution,
        PluginSidebarItemProps,
        PluginSurfaceProps,
        PluginTimelineItemProps,
        PluginWorkspacePanelProps,
      } from "@getpaseo/plugin/client";
      // @ts-expect-error PluginSurfaceProps is the one public name for the shared shape
      import type { PluginNavigableHostProps } from "@getpaseo/plugin/client";
      import type { ComponentProps } from "react";

      type Navigation = PluginSurfaceProps["navigation"];
      type Equal<A, B> =
        (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
      type Expect<T extends true> = T;
      type SettingsProps = ComponentProps<PluginSettingsScreenContribution["Component"]>;

      export type SameNavigation = [
        Expect<Equal<PluginScreenProps["navigation"], Navigation>>,
        Expect<Equal<SettingsProps["navigation"], Navigation>>,
        Expect<Equal<PluginWorkspacePanelProps["navigation"], Navigation>>,
        Expect<Equal<PluginAgentPanelProps["navigation"], Navigation>>,
        Expect<Equal<PluginFilePanelProps["navigation"], Navigation>>,
        Expect<Equal<PluginPopoverProps["navigation"], Navigation>>,
        Expect<Equal<PluginComposerPillPopoverProps["navigation"], Navigation>>,
        Expect<Equal<PluginComposerPillItemProps["navigation"], Navigation>>,
        Expect<Equal<PluginSidebarItemProps["navigation"], Navigation>>,
        Expect<Equal<PluginChatFooterItemProps["navigation"], Navigation>>,
        Expect<Equal<PluginTimelineItemProps["navigation"], Navigation>>,
        Expect<Equal<PluginButtonContentProps["navigation"], Navigation>>,
      ];

      export function open({ navigation }: PluginSurfaceProps) {
        navigation?.openAgent({ agentId: "agent" });
        navigation?.openWorkspace({ workspaceId: "workspace", focusHost: true });
        navigation?.openBrowser?.({ url: "https://paseo.sh", workspaceId: "workspace" });
        // @ts-expect-error older apps pass no navigation
        navigation.openAgent({ agentId: "agent" });
      }
    `),
    ).toEqual([]);
  });
});

describe("sidebarView controller SDK boundary", () => {
  it("types scoped client.sidebarView controller methods and cleanup", () => {
    expect(
      typeErrors(`
      import type { PluginCleanup } from "@getpaseo/plugin";
      import type {
        PluginClientContext,
        PluginSidebarViewController,
      } from "@getpaseo/plugin/client";

      export default function contribute(client: PluginClientContext) {
        const controller: PluginSidebarViewController = client.sidebarView;
        const active: boolean = controller.isActive("agents");
        const selected: Promise<void> = controller.select("agents");
        const restored: Promise<void> = controller.selectDefault();
        const toggled: Promise<void> = controller.toggle("agents");
        const unsubscribe: PluginCleanup = controller.subscribe(() => {});
        void [active, selected, restored, toggled];
        // @ts-expect-error sidebarView is readonly
        client.sidebarView = controller;
        // @ts-expect-error selectDefault takes no arguments
        void controller.selectDefault("agents");
        return () => {
          unsubscribe();
        };
      }
    `),
    ).toEqual([]);
  });
});

describe("theme fontSize SDK boundary", () => {
  it("exposes PluginFontSizes and optional theme.fontSize matching PluginTheme", () => {
    expect(
      typeErrors(`
      import type { PluginFontSizes, PluginTheme } from "@getpaseo/plugin";
      import type { PluginClientContext, PluginScreenProps, PluginSidebarViewProps } from "@getpaseo/plugin/client";

      function readSizes(theme: PluginTheme): number {
        const fontSize: PluginFontSizes | undefined = theme.fontSize;
        if (!fontSize) return 14;
        const sum =
          fontSize.sm +
          fontSize.base +
          fontSize.lg +
          fontSize.xl +
          fontSize["2xl"] +
          fontSize["3xl"] +
          fontSize["4xl"] +
          fontSize.content +
          fontSize.code;
        // @ts-expect-error fontSize tokens are readonly
        fontSize.base = 20;
        // @ts-expect-error xs is not part of PluginFontSizes
        void fontSize.xs;
        return sum;
      }

      function Screen({ theme }: PluginScreenProps) {
        void readSizes(theme);
        return null;
      }

      function Sidebar({ theme }: PluginSidebarViewProps) {
        void readSizes(theme);
        return null;
      }

      export default function contribute(client: PluginClientContext) {
        client.addScreen({ id: "main", title: "Main", Component: Screen });
        client.addSidebarView({ id: "view", title: "View", Component: Sidebar });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("theme appearance SDK boundary", () => {
  it("exposes an optional readonly theme.appearance matching theme contributions", () => {
    expect(
      typeErrors(`
      import type { PluginTheme, PluginThemeContribution } from "@getpaseo/plugin";

      export function read(theme: PluginTheme) {
        const appearance: PluginThemeContribution["appearance"] | undefined = theme.appearance;
        // @ts-expect-error older apps pass no appearance
        const required: PluginThemeContribution["appearance"] = theme.appearance;
        // @ts-expect-error appearance is readonly
        theme.appearance = "dark";
        void [appearance, required];
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin agent snapshot SDK boundary", () => {
  it("types usage, session metrics and pending permissions from the shared entry", () => {
    expect(
      typeErrors(`
      import type {
        AgentMetric,
        AgentMetricTone,
        AgentPermissionRequest,
        AgentPermissionResponse,
        AgentUsage,
        PluginAgentSnapshot,
      } from "@getpaseo/plugin";

      export function read(agent: PluginAgentSnapshot) {
        const usage: Readonly<AgentUsage> | null = agent.lastUsage;
        const metrics: readonly Readonly<AgentMetric>[] = agent.sessionMetrics;
        const tone: AgentMetricTone | undefined = metrics[0]?.tone;
        type Pending = PluginAgentSnapshot["pendingPermissions"][number];
        const pending: readonly Pending[] = agent.pendingPermissions;
        // A helper typed for snapshot requests also takes the ones hooks and streams deliver.
        const fromHook = (request: AgentPermissionRequest): Pending => request;
        const response: AgentPermissionResponse = { behavior: "allow" };
        // @ts-expect-error an agent that has reported no usage has none
        const required: Readonly<AgentUsage> = agent.lastUsage;
        // @ts-expect-error snapshot fields are readonly
        agent.sessionMetrics = [];
        // @ts-expect-error the pending permission list is readonly
        agent.pendingPermissions.push(pending[0]!);
        void [usage, tone, pending, fromHook, response, required];
      }
    `),
    ).toEqual([]);
  });

  it("types a pending permission request as readonly at every level", () => {
    expect(
      typeErrors(`
      import type { AgentPermissionResponse, PluginAgentSnapshot } from "@getpaseo/plugin";

      export function answer(agent: PluginAgentSnapshot): AgentPermissionResponse {
        const request = agent.pendingPermissions[0]!;
        // @ts-expect-error actions cannot be sorted in place
        request.actions?.sort((a, b) => a.label.localeCompare(b.label));
        // @ts-expect-error an action cannot be relabelled
        request.actions![0]!.label = "Other";
        const sorted = [...(request.actions ?? [])].sort((a, b) => a.label.localeCompare(b.label));
        return {
          behavior: "allow",
          selectedActionId: sorted[0]?.id,
          updatedInput: request.input,
          updatedPermissions: [...(request.suggestions ?? [])],
        };
      }
    `),
    ).toEqual([]);
  });
});

describe("project icon SDK boundary", () => {
  it("exposes ProjectIcon and ProjectIconProps from client UI", () => {
    expect(
      typeErrors(`
      import type { PluginClientContext, PluginSidebarViewProps, ProjectRef } from "@getpaseo/plugin/client";
      import { ProjectIcon, type ProjectIconProps } from "@getpaseo/plugin/client/ui";

      function Sidebar({ navigation }: PluginSidebarViewProps) {
        const project: ProjectRef = {
          kind: "project",
          key: '["host-a","proj-1"]',
          hostId: "host-a",
          id: "proj-1",
        };
        const fullProps: ProjectIconProps = {
          project,
          size: 20,
          displayName: "Demo",
          testID: "demo-project-icon",
        };
        return (
          <>
            <ProjectIcon project={project} />
            <ProjectIcon {...fullProps} />
            {/* @ts-expect-error project is required */}
            <ProjectIcon size={16} />
            {/* @ts-expect-error project must be a ProjectRef */}
            <ProjectIcon project="proj-1" />
          </>
        );
      }

      export default function contribute(client: PluginClientContext) {
        void navigationRefCheck;
        client.addSidebarView({ id: "projects", title: "Projects", Component: Sidebar });
        return () => {};
      }
      function navigationRefCheck() {}
    `),
    ).toEqual([]);
  });
});

describe("usage source SDK boundary", () => {
  it("accepts UsageSourceRegistration with and without optional locatorEnvKeys", () => {
    expect(
      typeErrors(`
      import { z } from "zod";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import type { UsageSourceRegistration } from "@getpaseo/plugin/server/usage";

      export default function contribute(server: PluginServerContext) {
        const legacy: UsageSourceRegistration = {
          id: "legacy-usage",
          label: "Legacy",
          providers: ["acme"],
          input: z.object({}),
          discover: async () => [],
          fetch: async () => ({ status: "available", windows: [] }),
        };
        server.registerUsageSource(legacy);
        server.registerUsageSource({
          id: "declared-usage",
          label: "Declared",
          provider: "acme",
          providers: ["acme"],
          locatorEnvKeys: ["ACME_CONFIG_DIR"] as const,
          input: z.object({}),
          discover: async () => [],
          fetch: async () => ({ status: "available", windows: [] }),
        });
        server.registerUsageSource({
          id: "bad-locator-keys",
          label: "Bad",
          // @ts-expect-error locatorEnvKeys must be string[]
          locatorEnvKeys: [123],
          input: z.object({}),
          discover: async () => [],
          fetch: async () => ({ status: "available", windows: [] }),
        });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("sidebar footer icon SDK boundary", () => {
  it("requires addSidebarFooterIcon and types SidebarFooterIcon with PluginIcon, label, and badge tone", () => {
    expect(
      typeErrors(`
      import type {
        PluginClientContext,
        PluginIconProps,
        PluginSidebarItemProps,
      } from "@getpaseo/plugin/client";
      import {
        SidebarFooterIcon,
        type SidebarFooterIconBadge,
        type SidebarFooterIconBadgeTone,
        type SidebarFooterIconProps,
      } from "@getpaseo/plugin/client/ui";

      function CustomGlyph({ size, color }: PluginIconProps) {
        void [size, color];
        return null;
      }

      function InboxIcon({ currentScreen, openScreen }: PluginSidebarItemProps) {
        const tone: SidebarFooterIconBadgeTone = "warning";
        const badge: SidebarFooterIconBadge = { text: "3", tone };
        const fullProps: SidebarFooterIconProps = {
          icon: "Inbox",
          label: "Review queue",
          active: currentScreen?.screenId === "inbox",
          badge,
          onPress: () => openScreen({ screenId: "inbox" }),
        };
        return <SidebarFooterIcon {...fullProps} />;
      }

      function SvgAlertIcon({ openPopover }: PluginSidebarItemProps) {
        return (
          <SidebarFooterIcon
            icon={{ svg: '<svg viewBox="0 0 24 24"></svg>' }}
            badge={{ text: "!", tone: "danger", accessibilityLabel: "1 error" }}
            onPress={() => openPopover(() => null)}
          />
        );
      }

      function CustomGlyphIcon() {
        return (
          <SidebarFooterIcon
            icon={CustomGlyph}
            badge={{ text: "2", tone: "default" }}
            onPress={() => {}}
          />
        );
      }

      function AccentBellIcon() {
        return (
          <SidebarFooterIcon
            icon="Bell"
            badge={{ text: "1", tone: "accent" }}
            onPress={() => {}}
          />
        );
      }

      function InvalidFooterIcons() {
        return (
          <>
            {/* @ts-expect-error invalid badge tone */}
            <SidebarFooterIcon icon="Bell" badge={{ text: "1", tone: "info" }} onPress={() => {}} />
            {/* @ts-expect-error icon is required */}
            <SidebarFooterIcon onPress={() => {}} />
            {/* @ts-expect-error onPress is required */}
            <SidebarFooterIcon icon="Bell" />
          </>
        );
      }
      void InvalidFooterIcons;

      export default function contribute(client: PluginClientContext) {
        // Required on PluginClientContext (must be directly callable without optional chaining).
        const stopInbox = client.addSidebarFooterIcon({
          id: "inbox",
          title: "Inbox",
          Component: InboxIcon,
        });
        const stopSvg = client.addSidebarFooterIcon({
          id: "svg-alert",
          title: "Alert",
          Component: SvgAlertIcon,
        });
        const stopCustom = client.addSidebarFooterIcon({
          id: "custom-glyph",
          title: "Custom",
          Component: CustomGlyphIcon,
        });
        const stopBell = client.addSidebarFooterIcon({
          id: "bell",
          title: "Bell",
          Component: AccentBellIcon,
        });
        return () => {
          stopBell();
          stopCustom();
          stopSvg();
          stopInbox();
        };
      }
    `),
    ).toEqual([]);
  });
});

describe("authentication SDK boundary (Phase 1B)", () => {
  it("supports login-only sources, isLocalClient, env_override, copy_command, and credentialBindingKey", () => {
    expect(
      typeErrors(`
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import type { AuthenticationSource, AuthFlowContext, AuthStatus, AuthAction } from "@getpaseo/plugin/server/authentication";

      export default function contribute(server: PluginServerContext) {
        const loginOnly: AuthenticationSource = {
          id: "login-only",
          label: "Login only",
          credentialBindingKey: "shared-store:/tmp/store",
          methods: [{ id: "cli", label: "CLI" }],
          async status(): Promise<AuthStatus> {
            return { status: "connected", via: "env_override", envKey: "DEMO_TOKEN" };
          },
          async authenticate(_methodId: string, flow: AuthFlowContext) {
            const local: boolean = flow.isLocalClient;
            // @ts-expect-error isLocalClient is readonly
            flow.isLocalClient = false;
            const actions: AuthAction[] = [
              { type: "copy_command", command: "demo login", label: "Run login command" },
            ];
            flow.publish({ message: local ? "Local" : "Remote", actions });
            await flow.commit(async () => {});
          },
          async disconnect() {},
        };
        server.registerAuthenticationSource(loginOnly);
        // @ts-expect-error credential requires acquire
        const invalidCredentialOnly: AuthenticationSource<{ key: string }> = {
          id: "bad-cred-only",
          label: "Bad",
          credential: { id: "demo.key", schema: { parseAsync: async (v: unknown) => v } as never },
          methods: [{ id: "cli", label: "CLI" }],
          async status() {
            return { status: "sign_in_required", reason: "missing" };
          },
          async authenticate() {},
          async disconnect() {},
        };
        // @ts-expect-error acquire requires credential
        const invalidAcquireOnly: AuthenticationSource<{ key: string }> = {
          id: "bad-acquire-only",
          label: "Bad",
          async acquire() {
            return { status: "unavailable" as const, message: "missing" };
          },
          methods: [{ id: "cli", label: "CLI" }],
          async status() {
            return { status: "sign_in_required", reason: "missing" };
          },
          async authenticate() {},
          async disconnect() {},
        };
        void invalidCredentialOnly;
        void invalidAcquireOnly;
        server.registerProvider({
          id: "login-only-provider",
          label: "Login-only provider",
          authentication: { sourceId: "login-only" },
          async connect() {
            throw new Error("unused");
          },
        });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("provider instance SDK boundary", () => {
  it("lets an author declare settings and resolve an instance", () => {
    expect(
      typeErrors(`
      import { z } from "zod";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import type {
        ProviderConfigField,
        ProviderInstanceContext,
        ProviderInstanceHooks,
        ResolvedProviderInstance,
      } from "@getpaseo/plugin/server/provider";

      import { DirectoryFieldValueSchema, type DirectoryFieldValue } from "@getpaseo/plugin";
      const choice: DirectoryFieldValue = DirectoryFieldValueSchema.parse({ mode: "managed" });
      const settings = z.object({ credentialSource: z.enum(["login", "api_key"]), baseUrl: z.string().optional() });
      type Settings = z.infer<typeof settings>;

      const fields: ProviderConfigField[] = [
        { type: "directory", key: "home", label: "Home" },
        { type: "select", key: "credentialSource", label: "Sign-in", default: "login", options: [{ value: "login", label: "Login" }, { value: "api_key", label: "API key" }] },
        { type: "text", key: "baseUrl", label: "Base URL", visibleWhen: { key: "credentialSource", equals: "api_key" } },
        { type: "secret", key: "apiKey", label: "API key", required: true, visibleWhen: { key: "credentialSource", equals: ["api_key"] } },
        { type: "toggle", key: "share", label: "Share", default: false },
        // @ts-expect-error options belong to select fields
        { type: "text", key: "bad", label: "Bad", options: [] },
      ];

      const hooks: ProviderInstanceHooks<Settings> = {
        instanceSettings: { fields, schema: settings },
        resolveInstance(ctx: ProviderInstanceContext<Settings>): ResolvedProviderInstance {
          const dir: string | undefined = ctx.directories.home?.path;
          const key: string | undefined = ctx.secrets.apiKey;
          // @ts-expect-error a secret may be missing
          const unchecked: string = ctx.secrets.apiKey;
          void unchecked;
          // @ts-expect-error contexts are read-only
          ctx.id = "other";
          return {
            env: { TOOL_HOME: dir ?? "", TOOL_KEY: key ?? "" },
            unsetEnv: ["TOOL_TOKEN"],
            args: ["--home", dir ?? ""],
          };
        },
        async prepareInstance() {},
        async cleanupInstance(_ctx, resolved: ResolvedProviderInstance) {
          void resolved.env;
        },
        signInCommand: (ctx) => (ctx.directories.home?.path ? ["tool", "login"] : undefined),
      };

      export default function contribute(server: PluginServerContext) {
        server.registerProvider({
          id: "tool",
          label: "Tool",
          command: ["tool"],
          instance: hooks,
          async connect() {
            throw new Error("unused");
          },
        });
        // @ts-expect-error instances add arguments to the provider's command, so it needs one
        server.registerProvider({
          id: "no-command",
          label: "No command",
          instance: hooks,
          async connect() {
            throw new Error("unused");
          },
        });
        return () => {};
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin Markdown matcher SDK boundary", () => {
  it("accepts a matcher whose press narrows by context", () => {
    expect(
      typeErrors(`
      import type { PluginCleanup } from "@getpaseo/plugin";
      import { type PluginClientContext, type PluginMarkdownMatcherContribution, type PluginMarkdownMatcherPressContext, type PluginMarkdownMatcherStyle } from "@getpaseo/plugin/client";
      const style: PluginMarkdownMatcherStyle = { color: "statusWarning", backgroundColor: "surface2", underline: true };
      // @ts-expect-error colors are theme color names
      const literal: PluginMarkdownMatcherStyle = { color: "#ff0000" };
      function press(context: PluginMarkdownMatcherPressContext) {
        const text: string = context.match.text;
        context.openScreen({ screenId: "issue", params: { id: text } });
        if (context.context === "global") {
          // @ts-expect-error a global press has no workspace
          context.workspace;
          return;
        }
        context.workspaceLayout.open({ panelId: "issue" });
        context.workspace.id.toUpperCase();
        if (context.context === "agent") context.agent.id.toUpperCase();
      }
      export default function contribute(client: PluginClientContext) {
        const contribution: PluginMarkdownMatcherContribution = { id: "issue", pattern: /\\bENG-\\d+\\b/, style, onPress: press };
        const remove: PluginCleanup = client.addMarkdownMatcher(contribution);
        client.addMarkdownMatcher({ id: "async", pattern: /\\bOPS-\\d+\\b/, async onPress() {} });
        // @ts-expect-error a pattern is a RegExp
        client.addMarkdownMatcher({ id: "text", pattern: "OPS", onPress: press });
        // @ts-expect-error a matcher does something when pressed
        client.addMarkdownMatcher({ id: "inert", pattern: /\\bOPS\\b/ });
        return remove;
      }
    `),
    ).toEqual([]);
  });
});

describe("plugin code block renderer SDK boundary", () => {
  it("narrows a renderer's input by where the Markdown is shown", () => {
    expect(
      typeErrors(`
      import type { PluginCleanup } from "@getpaseo/plugin";
      import type {
        PluginClientContext,
        PluginCodeBlockContext,
        PluginCodeBlockRendererContribution,
        PluginCodeBlockRenderInput,
      } from "@getpaseo/plugin/client";
      import { Text } from "react-native";

      function describePlace(input: PluginCodeBlockRenderInput): string {
        const fence: string = input.code + input.language;
        const phase: "streaming" | "complete" = input.phase;
        const closed: boolean = input.closed;
        const messagePhase: "streaming" | "complete" = input.messagePhase;
        const look: string = input.theme.colors.foreground + input.host.id + input.layout.platform;
        if (input.context === "agent") return input.workspaceId.concat(input.agentId);
        if (input.context === "workspace") {
          // @ts-expect-error a workspace's Markdown names no agent
          input.agentId;
          return input.workspaceId.concat(fence, phase, String(closed), messagePhase, look);
        }
        // @ts-expect-error host-wide Markdown names no workspace
        input.workspaceId;
        const context: "global" = input.context;
        return context;
      }

      export default function contribute(client: PluginClientContext) {
        const renderer: PluginCodeBlockRendererContribution = {
          id: "table",
          languages: ["csv"] as const,
          render: (input) =>
            input.phase === "streaming" ? null : <Text>{describePlace(input)}</Text>,
        };
        const cleanup: PluginCleanup = client.addCodeBlockRenderer(renderer);
        client.addCodeBlockRenderer({ id: "skip", languages: ["csv"], render: () => undefined });
        // @ts-expect-error render returns an element, null or undefined
        client.addCodeBlockRenderer({ id: "text", languages: ["csv"], render: () => "text" });
        // @ts-expect-error render is synchronous
        client.addCodeBlockRenderer({ id: "later", languages: ["csv"], render: async () => null });
        const global: PluginCodeBlockContext = { context: "global" };
        // @ts-expect-error an agent context names its workspace and agent
        const unnamed: PluginCodeBlockContext = { context: "agent" };
        return cleanup;
      }
    `),
    ).toEqual([]);
  }, 30_000);
});

/** Type source shared by the fixtures that prove a public union carries no wire keys. */
const LEAKED_KEYS_HELPER = `// Collected per variant: a key on any one member of the union is a leak.
      type Leaked<U, K extends PropertyKey> = U extends unknown ? Extract<keyof U, K> : never;`;

describe("plugin usage SDK boundary", () => {
  it("types usage listing for client and server plugins with one selector and no wire fields", () => {
    expect(
      typeErrors(`
      import type { PaseoApi, PaseoUsageListOptions, PaseoUsageReportEntry } from "@getpaseo/client";
      import { usePaseo } from "@getpaseo/plugin/client";
      import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

      ${LEAKED_KEYS_HELPER}
      type Listed = Awaited<ReturnType<PaseoApi["usage"]["list"]>>;
      const resultIsWireFree: [Leaked<Listed, "requestId">] extends [never] ? true : false = true;
      // @ts-expect-error control: the result does have this key, and the check sees it
      const control: [Leaked<Listed, "reports">] extends [never] ? true : false = true;

      async function read(paseo: PaseoApi) {
        const options: PaseoUsageListOptions = { forceRefresh: true, requestId: "r", timeoutMs: 1 };
        const { reports }: { reports: PaseoUsageReportEntry[] } = await paseo.usage.list(options);
        await paseo.usage.list({ agentId: "agent" });
        await paseo.usage.list({
          reportIds: ["codex"],
          onReport: (entry: PaseoUsageReportEntry) => entry.report.status,
        });
        // @ts-expect-error a list selects by agent or by report ID, not both
        await paseo.usage.list({ agentId: "agent", reportIds: ["codex"] });
        return reports.map((entry) => {
          const status: "available" | "unavailable" | "error" | "not_fetched" = entry.report.status;
          return status;
        });
      }

      export function contribute(server: PluginServerContext, context: PluginHandlerContext) {
        return [read(server.paseo), read(context.paseo), read(usePaseo())];
      }
    `),
    ).toEqual([]);
  }, 30_000);
});

describe("plugin project management SDK boundary", () => {
  it("types project add, rename and remove for client and server plugins without wire fields", () => {
    expect(
      typeErrors(`
      import type {
        PaseoApi,
        PaseoProject,
        PaseoProjectRemoveBlockedWorkspace,
        PaseoProjectRemoveOptions,
        PaseoProjectRemoveResult,
      } from "@getpaseo/client";
      import { usePaseo } from "@getpaseo/plugin/client";
      import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

      ${LEAKED_KEYS_HELPER}
      type Envelope = "requestId" | "projectId" | "accepted" | "error";
      type Renamed = Awaited<ReturnType<PaseoApi["projects"]["rename"]>>;
      type Removed = Awaited<ReturnType<PaseoApi["projects"]["remove"]>>;
      const resultsAreWireFree: [
        Leaked<PaseoProjectRemoveResult | Renamed | Removed, Envelope>,
      ] extends [never]
        ? true
        : false = true;
      // @ts-expect-error control: only one variant has this key, and the check still sees it
      const control: [Leaked<Removed, "blocked">] extends [never]
        ? true
        : false = true;

      async function manage(paseo: PaseoApi) {
        const project: PaseoProject = await paseo.projects.add("/repo", { timeoutMs: 1_000 });
        const renamed: { customName: string | null } = await paseo.projects.rename(
          project.projectId,
          null,
        );
        const options: PaseoProjectRemoveOptions = { force: false, requestId: "r", timeoutMs: 1 };
        const result: PaseoProjectRemoveResult = await paseo.projects.remove(
          project.projectId,
          options,
        );
        const removed: string[] = result.removedWorkspaceIds;
        // @ts-expect-error only a blocked removal carries warnings
        result.blocked;
        if (result.status === "blocked") {
          const blocked: PaseoProjectRemoveBlockedWorkspace[] = result.blocked;
          const archived: string[] = result.removedWorkspaceIds;
          return [renamed, archived, blocked.flatMap((entry) => entry.warnings[0].message)];
        }
        return [renamed, removed];
      }

      export function contribute(server: PluginServerContext, context: PluginHandlerContext) {
        return [manage(server.paseo), manage(context.paseo), manage(usePaseo())];
      }
    `),
    ).toEqual([]);
  }, 30_000);
});

describe("plugin workspace management SDK boundary", () => {
  it("types attention, recovery, labels and scripts for client and server plugins without wire fields", () => {
    expect(
      typeErrors(`
      import type {
        PaseoApi,
        PaseoArchivedWorkspace,
        PaseoWorkspaceLabel,
        PaseoWorkspaceLabelsSubscription,
        PaseoWorkspaceLabelUpdate,
        PaseoWorkspaceRecoveryState,
        PaseoWorkspaceScript,
      } from "@getpaseo/client";
      import { usePaseo } from "@getpaseo/plugin/client";
      import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

      ${LEAKED_KEYS_HELPER}
      type WireField = "kind" | "sync" | "seq" | "subscriptionId" | "generation" | "requestId";
      const updateIsWireFree: [Leaked<PaseoWorkspaceLabelUpdate, WireField>] extends [never]
        ? true
        : false = true;
      // @ts-expect-error control: only one variant has this key, and the check still sees it
      const control: [Leaked<PaseoWorkspaceLabelUpdate, "previousName">] extends [never]
        ? true
        : false = true;

      async function manage(paseo: PaseoApi) {
        const workspace = paseo.workspaces.ref("wks");
        await workspace.clearAttention();
        await workspace.markUnread({ requestId: "unread", timeoutMs: 1_000 });
        const recovery: PaseoWorkspaceRecoveryState = await workspace.inspectRecovery();
        if (recovery.kind === "recoverable") await workspace.restore();
        const scripts: PaseoWorkspaceScript[] = await workspace.scripts.list();
        const started: PaseoWorkspaceScript = await workspace.scripts.start("web");
        const stopped: PaseoWorkspaceScript = await workspace.scripts.stop("web");
        const page = await paseo.workspaces.listArchived({ limit: 10 });
        const archived: PaseoArchivedWorkspace[] = page.workspaces;

        const catalog = await paseo.workspaces.labels.list();
        const labels: PaseoWorkspaceLabel[] = catalog.labels;
        // @ts-expect-error sync metadata stays inside the client
        catalog.sync;
        await workspace.setLabel("Needs approval", { assigned: true, color: "amber" });
        // @ts-expect-error colors come from the label palette
        await workspace.setLabel("Needs approval", { assigned: true, color: "chartreuse" });
        const subscription: PaseoWorkspaceLabelsSubscription = paseo.workspaces.labels.subscribe(
          (update) => {
            if (update.type === "upsert") update.label.color.concat(update.previousName ?? "");
            else if (update.type === "remove") update.name.trim();
            else if (update.type === "subscription_restored") update.labels.map((l) => l.name);
            else update.error.trim();
          },
        );
        await subscription.ready;
        await subscription.release();
        subscription();
        const renamed = await paseo.workspaces.labels.update({ name: "a", newName: "b" });
        const label: PaseoWorkspaceLabel = renamed.label;
        const { affectedWorkspaceCount } = await paseo.workspaces.labels.inspectDelete("b");
        if (affectedWorkspaceCount === 0) await paseo.workspaces.labels.delete("b");
      }

      function Panel() {
        void manage(usePaseo());
        return null;
      }

      function fromHandler(context: PluginHandlerContext) {
        return manage(context.paseo);
      }

      export default function contribute(server: PluginServerContext) {
        void manage(server.paseo);
        return () => {};
      }
    `),
    ).toEqual([]);
  }, 30_000);
});

describe("plugin terminal stream SDK boundary", () => {
  it("types terminal rename and streaming for client and server plugins without the wire slot", () => {
    expect(
      typeErrors(`
      import type {
        PaseoApi,
        PaseoTerminalStreamEvent,
        PaseoTerminalSubscription,
      } from "@getpaseo/client";
      import { usePaseo } from "@getpaseo/plugin/client";
      import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

      ${LEAKED_KEYS_HELPER}
      type WireField = "slot" | "subscriptionId" | "terminalId" | "opcode" | "payload";
      const eventIsWireFree: [Leaked<PaseoTerminalStreamEvent, WireField>] extends [never]
        ? true
        : false = true;
      type ReplayEvent = Extract<PaseoTerminalStreamEvent, { type: "replay" }>["replay"];
      const replayIsWireFree: [Leaked<ReplayEvent, WireField>] extends [never] ? true : false = true;
      // @ts-expect-error control: only one variant has this key, and the check still sees it
      const control: [Leaked<PaseoTerminalStreamEvent, "data">] extends [never] ? true : false = true;

      async function drive(paseo: PaseoApi) {
        const terminal = paseo.terminals.ref("term");
        await terminal.rename("build", { requestId: "rename", timeoutMs: 1_000 });
        const title: string | undefined = terminal.current()?.title;
        const stream: PaseoTerminalSubscription = terminal.subscribe(
          (event) => {
            if (event.type === "output") {
              const bytes: Uint8Array = event.data;
              // @ts-expect-error the stream slot stays inside the client
              event.slot;
              return bytes;
            }
            if (event.type === "replay") return event.replay.type;
            return event.error;
          },
          { restore: { mode: "live" }, signal: new AbortController().signal, requestId: "stream" },
        );
        await stream.ready;
        await stream.release();
        stream();
        return title;
      }

      export function contribute(server: PluginServerContext, context: PluginHandlerContext) {
        return [drive(server.paseo), drive(context.paseo), drive(usePaseo())];
      }
    `),
    ).toEqual([]);
  }, 30_000);
});

describe("plugin schedules SDK boundary", () => {
  it("types schedules for client and server plugins without the self target or wire fields", () => {
    expect(
      typeErrors(`
      import type {
        PaseoAgentConfig,
        PaseoApi,
        PaseoSchedule,
        PaseoScheduleCadence,
        PaseoScheduleCreateOptions,
        PaseoScheduleRun,
        PaseoScheduleSummary,
        PaseoScheduleTarget,
        PaseoScheduleUpdateOptions,
      } from "@getpaseo/client";
      import { usePaseo } from "@getpaseo/plugin/client";
      import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

      ${LEAKED_KEYS_HELPER}
      type WireField = "type" | "scheduleId" | "id" | "timeout";
      const createIsWireFree: [Leaked<PaseoScheduleCreateOptions, WireField>] extends [never]
        ? true
        : false = true;
      const updateIsWireFree: [Leaked<PaseoScheduleUpdateOptions, WireField>] extends [never]
        ? true
        : false = true;
      // @ts-expect-error control: the check sees a key the options do have
      const keyControl: [Leaked<PaseoScheduleCreateOptions, "prompt">] extends [never]
        ? true
        : false = true;

      type NewAgent = Extract<PaseoScheduleTarget, { type: "new-agent" }>["config"];
      type DroppedField = "model" | "providerOptions" | "featureValues" | "toolPolicy";
      const configIsWireFree: [NonNullable<NewAgent[DroppedField]>] extends [never]
        ? true
        : false = true;
      // @ts-expect-error control: a supported field holds a value
      const fieldControl: [NonNullable<NewAgent["modeId"]>] extends [never] ? true : false = true;

      const noSelf: [Extract<PaseoScheduleTarget, { type: "self" }>] extends [never]
        ? true
        : false = true;
      // @ts-expect-error control: a supported target is found
      const targetControl: [Extract<PaseoScheduleTarget, { type: "agent" }>] extends [never]
        ? true
        : false = true;

      // Schedules stored by older clients can still hold a rolling interval.
      const stored: PaseoScheduleCadence = { type: "every", everyMs: 60_000 };
      const cron = { type: "cron", expression: "0 9 * * *" } as const;

      declare const agentConfig: PaseoAgentConfig;
      declare const portableConfig: Omit<PaseoAgentConfig, "toolPolicy" | "featureValues">;

      async function automate(paseo: PaseoApi) {
        const created: PaseoScheduleSummary = await paseo.schedules.create({
          prompt: "Triage new issues",
          cadence: cron,
          target: {
            type: "new-agent",
            config: { provider: "codex/gpt-5.5", cwd: "/repo", options: { service_tier: "fast" } },
          },
          timeoutMs: 1_000,
        });
        await paseo.schedules.create({
          prompt: "p",
          cadence: cron,
          target: { type: "new-agent", config: { ...portableConfig, cwd: "/repo" } },
        });
        await paseo.schedules.create({
          prompt: "p",
          cadence: cron,
          // @ts-expect-error a schedule cannot apply a tool policy, so a whole agent config is refused
          target: { type: "new-agent", config: { ...agentConfig, cwd: "/repo" } },
        });
        await paseo.schedules.create({
          prompt: "p",
          cadence: cron,
          // @ts-expect-error the self target belongs to agent tools
          target: { type: "self", agentId: "a" },
        });
        await paseo.schedules.create({
          prompt: "p",
          cadence: cron,
          target: {
            type: "new-agent",
            // @ts-expect-error the model is part of provider
            config: { provider: "codex/gpt-5.5", cwd: "/repo", model: "gpt-5.5" },
          },
        });
        await paseo.schedules.create({
          prompt: "p",
          // @ts-expect-error new schedules take cron
          cadence: { type: "every", everyMs: 60_000 },
          target: { type: "agent", agentId: "a" },
        });

        const updated: PaseoSchedule = await paseo.schedules.update(created.id, {
          cadence: cron,
          newAgentConfig: { provider: "claude/opus", modeId: null },
        });
        // @ts-expect-error new cadences take cron
        await paseo.schedules.update(updated.id, { cadence: stored });
        await paseo.schedules.update(updated.id, {
          // @ts-expect-error an update cannot change provider options
          newAgentConfig: { options: { service_tier: "fast" } },
        });

        const listed: PaseoScheduleSummary[] = await paseo.schedules.list();
        // @ts-expect-error summaries carry no run history
        listed[0].runs;
        const found: PaseoSchedule | null = await paseo.schedules.inspect(created.id);
        const runs: PaseoScheduleRun[] = await paseo.schedules.logs(created.id);
        const paused: PaseoScheduleSummary = await paseo.schedules.pause(created.id);
        const resumed: PaseoScheduleSummary = await paseo.schedules.resume(created.id);
        const ran: PaseoSchedule = await paseo.schedules.runOnce(created.id, { timeoutMs: 1 });
        await paseo.schedules.delete(created.id);
        return [found, runs, paused, resumed, ran];
      }

      export function contribute(server: PluginServerContext, context: PluginHandlerContext) {
        return [automate(server.paseo), automate(context.paseo), automate(usePaseo())];
      }
    `),
    ).toEqual([]);
  }, 30_000);
});

describe("plugin agent attention SDK boundary", () => {
  it("types attention events for client and server plugins without notification or wire fields", () => {
    expect(
      typeErrors(`
      import type {
        PaseoAgentAttentionEvent,
        PaseoAgentAttentionSubscription,
        PaseoApi,
      } from "@getpaseo/client";
      import { usePaseo } from "@getpaseo/plugin/client";
      import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

      ${LEAKED_KEYS_HELPER}
      type WireField = "shouldNotify" | "notification" | "subscriptionId" | "payload";
      const eventIsWireFree: [Leaked<PaseoAgentAttentionEvent, WireField>] extends [never]
        ? true
        : false = true;
      // @ts-expect-error control: only one variant has this key, and the check still sees it
      const control: [Leaked<PaseoAgentAttentionEvent, "agentId">] extends [never]
        ? true
        : false = true;

      async function watch(paseo: PaseoApi) {
        const subscription: PaseoAgentAttentionSubscription = paseo.agents.subscribeAttention(
          (event) => {
            if (event.type === "error") return event.error.trim();
            const reason: "finished" | "error" | "permission" = event.reason;
            return [event.agentId, event.timestamp, reason];
          },
        );
        await subscription.ready;
        await subscription.release();
        subscription();
      }

      export function contribute(server: PluginServerContext, context: PluginHandlerContext) {
        return [watch(server.paseo), watch(context.paseo), watch(usePaseo())];
      }
    `),
    ).toEqual([]);
  }, 30_000);
});

describe("plugin provider session import SDK boundary", () => {
  it("types listing and import for client and server plugins without wire or legacy fields", () => {
    expect(
      typeErrors(`
      import type {
        PaseoAgentHandle,
        PaseoAgentImportOptions,
        PaseoApi,
        PaseoRecentProviderSession,
        PaseoRecentProviderSessionsOptions,
        PaseoRecentProviderSessionsResult,
      } from "@getpaseo/client";
      import { usePaseo } from "@getpaseo/plugin/client";
      import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

      ${LEAKED_KEYS_HELPER}
      type WireField = "type" | "payload" | "sessionId" | "provider";
      type Public =
        | PaseoAgentImportOptions
        | PaseoRecentProviderSession
        | PaseoRecentProviderSessionsOptions
        | PaseoRecentProviderSessionsResult;
      const typesAreWireFree: [Leaked<Public, WireField>] extends [never] ? true : false = true;
      // @ts-expect-error control: only one member has this key, and the check still sees it
      const control: [Leaked<Public, "entries">] extends [never] ? true : false = true;

      const session = { providerId: "codex", providerHandleId: "thread", cwd: "/repo" };

      async function bring(paseo: PaseoApi) {
        const listed: PaseoRecentProviderSessionsResult =
          await paseo.agents.listRecentProviderSessions({ providers: ["codex"], query: "login" });
        const handle: PaseoAgentHandle = await paseo.agents.import(session);
        await paseo.agents.import({ ...session, workspaceId: "wks" });
        await paseo.agents.import({ ...session, newWorkspace: true });
        // @ts-expect-error an import targets an existing workspace or a new one, not both
        await paseo.agents.import({ ...session, workspaceId: "wks", newWorkspace: true });
        // @ts-expect-error the host requires cwd
        await paseo.agents.import({ providerId: "codex", providerHandleId: "thread" });
        // @ts-expect-error the legacy session form is not exposed
        await paseo.agents.import({ provider: "codex", sessionId: "thread", cwd: "/repo" });
        return [listed.entries.map((entry) => entry.providerHandleId), handle.id];
      }

      export function contribute(server: PluginServerContext, context: PluginHandlerContext) {
        return [bring(server.paseo), bring(context.paseo), bring(usePaseo())];
      }
    `),
    ).toEqual([]);
  }, 30_000);
});

describe("plugin menu UI SDK boundary", () => {
  it("types ContextMenu and DropdownMenu with lazy MenuEntry builders", () => {
    expect(
      typeErrors(`
      import {
        ContextMenu,
        DropdownMenu,
        Icon,
        type ContextMenuProps,
        type DropdownMenuProps,
        type MenuEntry,
      } from "@getpaseo/plugin/client/ui";
      import { Pressable, Text, View } from "react-native";

      const CustomIcon = ({ size, color }: { size: number; color: string }) => {
        void size;
        void color;
        return null;
      };

      function WorkspaceRow({ pinned, onPin, onArchive }: { pinned: boolean; onPin(): void; onArchive(): Promise<void> }) {
        const getItems = (): readonly MenuEntry[] => [
          { kind: "label", id: "section-actions", title: "Workspace" },
          { kind: "item", id: "pin", title: "Pin", icon: "Pin", checked: pinned, onPress: onPin },
          {
            kind: "menu",
            id: "more",
            title: "More",
            icon: { svg: "<svg viewBox='0 0 16 16'></svg>" },
            items: [
              { kind: "item", id: "custom", title: "Custom icon", icon: CustomIcon, disabled: false, visible: true, onPress() {} },
            ],
          },
          { kind: "separator", id: "sep-danger" },
          { kind: "item", id: "archive", title: "Archive", icon: "Archive", tone: "danger", onPress: onArchive },
        ];

        const contextProps: ContextMenuProps = {
          title: "My workspace",
          items: getItems,
          disabled: false,
          children: <Text>Row</Text>,
        };
        const dropdownProps: DropdownMenuProps = {
          title: "My workspace",
          items: getItems,
          disabled: false,
          children: <Icon name="Ellipsis" size={14} />,
        };
        void contextProps;
        void dropdownProps;

        return (
          <View>
            <ContextMenu title="My workspace" items={getItems}>
              <View>
                <Text>Row</Text>
                <DropdownMenu title="My workspace" items={getItems}>
                  <Pressable accessibilityLabel="More actions">
                    <Icon name="Ellipsis" size={14} />
                  </Pressable>
                </DropdownMenu>
              </View>
            </ContextMenu>
            {/* @ts-expect-error items must be a lazy builder function, not an eager array */}
            <ContextMenu items={[{ kind: "item", id: "bad", title: "Bad", onPress() {} }]}>
              <Text>Bad</Text>
            </ContextMenu>
            {/* @ts-expect-error items must be a lazy builder function, not an eager array */}
            <DropdownMenu items={[{ kind: "item", id: "bad", title: "Bad", onPress() {} }]}>
              <Text>Bad</Text>
            </DropdownMenu>
            {/* @ts-expect-error tone must be default or danger */}
            <ContextMenu items={() => [{ kind: "item", id: "bad-tone", title: "Bad", tone: "warning", onPress() {} }]}>
              <Text>Bad tone</Text>
            </ContextMenu>
          </View>
        );
      }

      export { WorkspaceRow };
    `),
    ).toEqual([]);
  }, 30_000);
});

describe("provider subsession lifecycle SDK boundary", () => {
  it("types session.subsession.lifecycle, session.opened subagent fields, session.updated, and AcpClientCapabilitiesOptions.subagents", () => {
    expect(
      typeErrors(`
      import {
        PROVIDER_CAPABILITIES,
        parseProviderEvent,
        type ProviderCapability,
        type ProviderEvent,
      } from "@getpaseo/plugin/server/provider";
      import { runAcpProvider, type AcpOptions } from "@getpaseo/plugin/server/acp";

      const capability: ProviderCapability = "session.subsession.lifecycle";
      const hasCapability: boolean = PROVIDER_CAPABILITIES.includes(capability);

      const openedWithLifecycle: ProviderEvent = {
        type: "session.opened",
        sessionId: "root-1:worker-1",
        subagentId: "worker-1",
        parentSessionId: "root-1",
        toolCallId: "call-1",
        status: "completed",
        subtitle: "State unknown",
        capabilities: ["session.subsession"],
        restoration: "parent",
        title: "Researcher",
        description: "Inspect docs",
        cwd: "/repo",
      };

      const openedLegacy: ProviderEvent = {
        type: "session.opened",
        sessionId: "worker-legacy",
        parentSessionId: "root-1",
        capabilities: [],
        restoration: "parent",
        cwd: "/repo",
      };

      const updated: ProviderEvent = {
        type: "session.updated",
        sessionId: "root-1:worker-1",
        title: "Updated title",
        description: null,
        cwd: "/repo/sub",
        toolCallId: "call-2",
        subtitle: null,
        status: "running",
      };

      const badStatus: ProviderEvent = {
        type: "session.updated",
        sessionId: "root-1:worker-1",
        // @ts-expect-error status must be one of the four provider subsession statuses
        status: "unknown",
      };

      const acpOptionsOptIn: AcpOptions = { clientCapabilities: { subagents: true } };
      const acpOptionsOptOut: AcpOptions = { clientCapabilities: { subagents: false } };
      const badAcpOptions: AcpOptions = {
        clientCapabilities: {
          // @ts-expect-error subagents must be a boolean when provided
          subagents: "yes",
        },
      };

      void runAcpProvider({
        id: "acp-v1",
        label: "ACP v1",
        command: ["agent", "acp"],
        acpOptions: acpOptionsOptIn,
      });

      void [
        hasCapability,
        parseProviderEvent(openedWithLifecycle),
        parseProviderEvent(openedLegacy),
        parseProviderEvent(updated),
        badStatus,
        acpOptionsOptOut,
        badAcpOptions,
      ];
    `),
    ).toEqual([]);
  }, 30_000);
});
