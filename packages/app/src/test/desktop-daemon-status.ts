import type { DesktopDaemonStatus } from "@/desktop/daemon/desktop-daemon";

/** What the desktop reports of the running daemon it started. A test names what it is about. */
export function desktopDaemonStatus(
  overrides: Partial<DesktopDaemonStatus> = {},
): DesktopDaemonStatus {
  return {
    serverId: "srv_mine",
    status: "running",
    listen: null,
    hostname: null,
    pid: null,
    home: "",
    version: null,
    desktopManaged: true,
    ownedByDesktop: true,
    startedAt: null,
    error: null,
    ...overrides,
  };
}
