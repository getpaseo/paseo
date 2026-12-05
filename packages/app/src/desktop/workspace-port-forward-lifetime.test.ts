import { expect, it } from "vitest";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { createWorkspacePortForwardLifetime } from "./workspace-port-forward-lifetime";

const script: WorkspaceDescriptor["scripts"][number] = {
  scriptName: "web",
  type: "service",
  hostname: "web",
  localProxyUrl: null,
  proxyUrl: null,
  lifecycle: "running",
  health: "healthy",
  port: 3000,
  terminalId: "terminal",
  exitCode: null,
};

it("prunes stopped services, removed workspaces, and the old route when the connection changes", () => {
  const workspace = { serverId: "host", workspaceId: "workspace" };
  const scope = { ...workspace, connectionId: "direct" };
  const calls: unknown[] = [];
  const lifetime = createWorkspacePortForwardLifetime((requestScope, endpoints) => {
    calls.push({ scope: requestScope, endpoints });
  });

  lifetime.update({ scope, scripts: undefined });
  expect(calls).toEqual([]);
  lifetime.update({ scope, scripts: [script] });
  lifetime.update({ scope, scripts: [{ ...script, lifecycle: "stopped" }] });
  lifetime.update({ scope, scripts: [script] });
  lifetime.update({ scope, scripts: undefined });
  lifetime.update({ scope, scripts: undefined });
  lifetime.update({ scope, scripts: [script] });
  lifetime.update({ scope: { ...scope, connectionId: "routed" }, scripts: [script] });
  lifetime.close();

  const keeping = { scope: workspace, endpoints: [{ terminalId: "terminal", port: 3000 }] };
  const pruning = { scope: workspace, endpoints: [] };
  expect(calls).toEqual([keeping, pruning, keeping, pruning, keeping, pruning, keeping, pruning]);
});
