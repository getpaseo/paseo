import type { PluginCommands } from "./commands";
import type { InstallHost } from "./operations";

export interface SourceInstallState {
  running: boolean;
  /** Why the last try failed, per host. */
  failures: readonly { serverId: string; error: string }[];
}

type SourceInstallCommands = Pick<PluginCommands, "installSource" | "reportFailures">;

/**
 * Installing a source the user typed. There is no row to report on yet, so whoever is subscribed
 * shows the run and its failures. Once nobody is, the install goes on and a failure is a toast.
 */
export interface SourceInstall {
  getState(): SourceInstallState;
  subscribe(listener: () => void): () => void;
  /**
   * Resolves with the hosts to try again, none when every host has the plugin. Resolves with null
   * when nobody is left watching.
   */
  start(
    commands: SourceInstallCommands,
    source: string,
    targets: readonly InstallHost[],
  ): Promise<readonly string[] | null>;
}

export function createSourceInstall(): SourceInstall {
  let state: SourceInstallState = { running: false, failures: [] };
  const listeners = new Set<() => void>();

  function setState(next: SourceInstallState) {
    state = next;
    for (const listener of listeners) listener();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async start(commands, source, targets) {
      setState({ running: true, failures: [] });
      const outcomes = await commands.installSource(source, targets);
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === "failed" ? [{ serverId: outcome.serverId, error: outcome.error }] : [],
      );
      setState({ running: false, failures });
      if (listeners.size === 0) {
        commands.reportFailures(outcomes);
        return null;
      }
      return failures.map((failure) => failure.serverId);
    },
  };
}
