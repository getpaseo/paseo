import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { defineRpc } from "@getpaseo/plugin";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createPluginFileTransfer } from "./file-transfer";
import { pickDeviceFile } from "./pick-device-file";
import { createMutableServerChannel } from "./server-channel";

vi.mock("./pick-device-file", () => ({ pickDeviceFile: vi.fn() }));

const rpc = defineRpc({
  name: "test.import",
  input: z.instanceof(Uint8Array),
  output: z.string(),
});

it.each([true, false])(
  "rechecks the active transport after reading a device file (protected=%s)",
  async (protectedConnection) => {
    const oldClient = { canSendSensitiveFiles: true, invokePluginRpc: vi.fn() };
    const replacement = {
      canSendSensitiveFiles: protectedConnection,
      invokePluginRpc: vi.fn(async () => "ok"),
    };
    const channel = createMutableServerChannel("host", oldClient as unknown as DaemonClient);
    const transfer = createPluginFileTransfer(channel, "example", new AbortController().signal);
    const bytes = new Uint8Array([123]);
    vi.mocked(pickDeviceFile).mockResolvedValueOnce({
      name: "selected",
      size: 1,
      async read() {
        channel.setClient(replacement as unknown as DaemonClient);
        return bytes;
      },
    });
    const file = await transfer.pick();
    if (!file) throw new Error("Expected a file handle");
    const sending = transfer.send(file, rpc);
    if (protectedConnection) {
      await expect(sending).resolves.toBe("ok");
      expect(replacement.invokePluginRpc).toHaveBeenCalledOnce();
    } else {
      await expect(sending).rejects.toThrow("protected connection");
      expect(replacement.invokePluginRpc).not.toHaveBeenCalled();
    }
    expect(oldClient.invokePluginRpc).not.toHaveBeenCalled();
    expect(bytes[0]).toBe(0);
    channel.dispose();
  },
);
