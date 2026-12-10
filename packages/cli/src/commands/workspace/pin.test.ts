import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkspaceCommand } from "./index.js";
import { runPinCommand } from "./pin.js";

const setWorkspacePinned = vi.fn(async (_workspaceId: string, pinned: boolean) => ({
  pinnedAt: pinned ? "2026-01-01T00:00:00.000Z" : null,
}));
const getLastServerInfoMessage = vi.fn(() => ({ features: { workspacePinning: true } }));
const close = vi.fn(async () => undefined);

vi.mock("../../utils/client.js", () => ({
  buildDaemonConnectionCommandError: vi.fn(({ error }: { error: unknown }) => error),
  connectToDaemon: vi.fn(async () => ({ setWorkspacePinned, getLastServerInfoMessage, close })),
}));

const daemonTarget = { kind: "instance" as const, home: "/tmp/workspace-pin-test" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("workspace pin", () => {
  it("is registered with an --unpin option", () => {
    const pin = createWorkspaceCommand().commands.find((command) => command.name() === "pin");

    expect(pin?.options.map((option) => option.long)).toContain("--unpin");
  });

  it("pins a workspace", async () => {
    const result = await runPinCommand("ws-1", { daemonTarget }, {} as never);

    expect(setWorkspacePinned).toHaveBeenCalledWith("ws-1", true);
    expect(result.data).toEqual({
      workspaceId: "ws-1",
      pinned: true,
      pinnedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(close).toHaveBeenCalled();
  });

  it("unpins a workspace", async () => {
    const result = await runPinCommand("ws-1", { daemonTarget, unpin: true }, {} as never);

    expect(setWorkspacePinned).toHaveBeenCalledWith("ws-1", false);
    expect(result.data).toEqual({ workspaceId: "ws-1", pinned: false, pinnedAt: null });
  });

  it("reports a rejected pin", async () => {
    setWorkspacePinned.mockRejectedValueOnce(new Error("Workspace not found"));

    await expect(runPinCommand("missing", { daemonTarget }, {} as never)).rejects.toEqual({
      code: "WORKSPACE_PIN_FAILED",
      message: "Workspace not found",
    });
    expect(close).toHaveBeenCalled();
  });

  it("asks for a host update on a daemon without pinning", async () => {
    getLastServerInfoMessage.mockReturnValueOnce({ features: { workspacePinning: false } });

    await expect(runPinCommand("ws-1", { daemonTarget }, {} as never)).rejects.toMatchObject({
      code: "DAEMON_UPDATE_REQUIRED",
    });
    expect(setWorkspacePinned).not.toHaveBeenCalled();
  });
});
