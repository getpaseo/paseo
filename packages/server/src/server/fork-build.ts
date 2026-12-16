export const DAEMON_FORK_BUILD = "djbclark fork 13";

export function formatDaemonVersionWithForkBuild(daemonVersion: string | undefined): string {
  const trimmed = daemonVersion?.trim();
  if (!trimmed) return "unknown";
  if (trimmed.includes(DAEMON_FORK_BUILD)) return trimmed;
  return `${trimmed} · ${DAEMON_FORK_BUILD}`;
}
