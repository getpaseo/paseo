// One staged demo host: an in-process daemon whose agents replay scripts. The store and README
// screenshots both build their scenes on it.
import { mkdir } from "node:fs/promises";
import { DaemonClient } from "../../../packages/server/src/server/test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../../../packages/server/src/server/test-utils/paseo-daemon.js";
import { type AgentScript, ScriptedAgentClient } from "./scripted-agents.mjs";

export interface DemoWorkspace {
  id: string;
  cwd: string;
}

export interface DemoProject {
  id: string;
  directory: string;
}

export type DemoHost = Awaited<ReturnType<typeof startDemoHost>>;

export async function startDemoHost<Provider extends string>(options: {
  home: string;
  port: number;
  appVersion: string;
  providers: readonly Provider[];
  /** Local plugins to install, as directories by plugin ID. */
  plugins: Record<string, string>;
}) {
  // Each host and provider has its own scripts, so the same prompt can appear on two hosts.
  const scripts = new Map<Provider, AgentScript[]>(options.providers.map((name) => [name, []]));
  await mkdir(options.home, { recursive: true });
  const daemon = await createTestPaseoDaemon({
    agentClients: Object.fromEntries(
      [...scripts].map(([name, queue]) => [name, new ScriptedAgentClient(name, queue)]),
    ),
    listen: "127.0.0.1",
    listenPort: options.port,
    paseoHomeRoot: options.home,
    mcpEnabled: false,
    cleanup: false,
    pluginsEnabled: true,
    plugins: Object.fromEntries(
      Object.entries(options.plugins).map(([id, directory]) => [
        id,
        { source: "directory" as const, path: directory, enabled: true },
      ]),
    ),
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: options.appVersion,
  });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  const serverId = client.getLastServerInfoMessage()?.serverId;
  if (!serverId) throw new Error(`The daemon on port ${daemon.port} did not report its server ID`);

  return {
    client,
    serverId,
    port: daemon.port,
    paseoHome: daemon.paseoHome,

    async addProject(directory: string): Promise<DemoProject> {
      const { project, error } = await client.addProject(directory);
      if (!project) throw new Error(`Could not add ${directory}: ${error}`);
      return { id: project.projectId, directory };
    },

    /** Opens a workspace on a new branch from `main`. */
    async worktree(
      project: DemoProject,
      title: string,
      branchName: string,
    ): Promise<DemoWorkspace> {
      const { workspace, error } = await client.createWorkspace({
        title,
        source: {
          kind: "worktree",
          projectId: project.id,
          action: "branch-off",
          baseBranch: "main",
          branchName,
        },
      });
      if (!workspace?.workspaceDirectory) throw new Error(`No workspace for ${title}: ${error}`);
      return { id: workspace.id, cwd: workspace.workspaceDirectory };
    },

    /** Opens a workspace on the project's own checkout. */
    async checkout(project: DemoProject, title: string): Promise<DemoWorkspace> {
      const { workspace, error } = await client.createWorkspace({
        title,
        source: { kind: "directory", path: project.directory, projectId: project.id },
      });
      if (!workspace) throw new Error(`No workspace for ${title}: ${error}`);
      return { id: workspace.id, cwd: project.directory };
    },

    /** Starts an agent that replays the script. */
    async agent(input: {
      provider: Provider;
      workspace: DemoWorkspace;
      title: string;
      script: AgentScript;
      modeId?: string;
      labels?: Record<string, string>;
    }) {
      const queue = scripts.get(input.provider);
      if (!queue) throw new Error(`The host was started without ${input.provider}`);
      queue.push(input.script);
      return client.createAgent({
        provider: input.provider,
        cwd: input.workspace.cwd,
        workspaceId: input.workspace.id,
        title: input.title,
        initialPrompt: input.script.prompt,
        labels: input.labels,
        ...(input.modeId ? { modeId: input.modeId } : {}),
      });
    },

    async stop(): Promise<void> {
      await client.close();
      await daemon.close();
    },
  };
}
