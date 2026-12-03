import type { Command } from "commander";
import { once } from "node:events";
import { resolveDaemonConnection } from "../../utils/client.js";
import { startTcpForward } from "./forward-tcp.js";
import {
  connectWorkspaceScriptClient,
  resolveWorkspaceScriptWorkspaceId,
  type WorkspaceScriptCommandOptions,
} from "./shared.js";

interface ForwardOptions extends WorkspaceScriptCommandOptions {
  localPort?: string;
}

export async function runForwardCommand(
  scriptName: string,
  options: ForwardOptions,
  _command: Command,
): Promise<void> {
  const client = await connectWorkspaceScriptClient(options.daemonTarget);
  try {
    const workspaceId = await resolveWorkspaceScriptWorkspaceId(client, options);
    const result = await client.listWorkspaceScripts(workspaceId);
    if (result.error) throw new Error(result.error);
    const script = result.scripts?.find((item) => item.scriptName === scriptName);
    if (!script) throw new Error(`Workspace script '${scriptName}' was not found.`);
    if (script.type !== "service" || !script.port)
      throw new Error(`Workspace script '${scriptName}' has no TCP service port.`);
    if (script.lifecycle !== "running")
      throw new Error(`Start '${scriptName}' with 'paseo script start ${scriptName}' first.`);
    const port = options.localPort === undefined ? script.port : Number(options.localPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("--local-port must be between 1 and 65535.");

    const connection = await resolveDaemonConnection({ target: options.daemonTarget });
    const { openTunnelWireConnection, TunnelMuxClient } =
      await import("@getpaseo/client/node/network-tunnel");
    const { ticket } = await client.createNetworkTunnelTicket();
    const tunnel = new TunnelMuxClient(
      await openTunnelWireConnection({
        target: connection,
        ticket,
        minimumRelaySecurityMode: "protected",
      }),
    );
    try {
      const forward = await startTcpForward(
        tunnel,
        script.port,
        port,
        options.localPort === undefined,
      );
      const abort = new AbortController();
      let unsubscribe = () => {};
      try {
        const label = script.hostname.replace(/\.localhost$/i, "");
        const host =
          label.length <= 243 &&
          label.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))
            ? `${label}.localhost`
            : "127.0.0.1";
        process.stdout.write(
          `Forwarding ${scriptName} → http://${host}:${forward.port}\nPress Ctrl+C to stop.\n`,
        );
        const disconnected = new Promise<Error | undefined>((resolve) => {
          unsubscribe = tunnel.onClose((error) =>
            resolve(error ?? new Error("Network tunnel closed")),
          );
        });
        const signal = abort.signal;
        const failure = await Promise.race([
          disconnected,
          once(process, "SIGINT", { signal }).then(() => undefined),
          once(process, "SIGTERM", { signal }).then(() => undefined),
        ]);
        if (failure) throw failure;
      } finally {
        abort.abort();
        unsubscribe();
        await forward.close();
      }
    } finally {
      tunnel.close();
    }
  } finally {
    await client.close().catch(() => {});
  }
}
