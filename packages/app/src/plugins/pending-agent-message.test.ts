import { beforeEach, describe, expect, it, vi } from "vitest";
import { persistAttachmentFromDataUrl } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { showDaemonSentAgentMessage, updateShownAgentMessage } from "@/composer/submission/writer";
import { showPluginPendingAgentMessage } from "./pending-agent-message";

vi.mock("@/attachments/service", () => ({ persistAttachmentFromDataUrl: vi.fn() }));
vi.mock("@/composer/submission/writer", () => ({
  showDaemonSentAgentMessage: vi.fn(),
  updateShownAgentMessage: vi.fn(),
}));

const persistMock = vi.mocked(persistAttachmentFromDataUrl);
const showMock = vi.mocked(showDaemonSentAgentMessage);
const updateMock = vi.mocked(updateShownAgentMessage);
const stored = (id: string): AttachmentMetadata => ({
  id,
  mimeType: "image/png",
  storageType: "web-indexeddb",
  storageKey: id,
  createdAt: 1,
});
const file = {
  type: "uploaded_file" as const,
  id: "file-1",
  fileName: "spec.pdf",
  mimeType: "application/pdf",
  size: 3,
  path: "/host/files/spec.pdf",
};

describe("showPluginPendingAgentMessage", () => {
  beforeEach(() => {
    persistMock.mockReset();
    showMock.mockReset();
    updateMock.mockReset();
  });

  it("shows text/files immediately, attaches persisted images, and skips failed image writes", async () => {
    let finish!: (m: AttachmentMetadata) => void;
    persistMock.mockReturnValueOnce(
      new Promise((r) => {
        finish = r;
      }),
    );
    const showing = showPluginPendingAgentMessage({
      serverId: "host-1",
      agentId: "agent-1",
      message: {
        clientMessageId: "message-1",
        text: "Do the work",
        images: [{ data: "aGk=", mimeType: "image/png" }],
        attachments: [file],
      },
    });
    expect(showMock).toHaveBeenCalledWith(
      "host-1",
      "agent-1",
      expect.objectContaining({
        clientMessageId: "message-1",
        text: "Do the work",
        attachments: [file],
      }),
    );
    expect(showMock.mock.calls[0]?.[2]).not.toHaveProperty("images");
    finish(stored("image-1"));
    await showing;
    expect(updateMock).toHaveBeenCalledWith(
      "host-1",
      "agent-1",
      expect.objectContaining({
        clientMessageId: "message-1",
        images: [stored("image-1")],
        attachments: [file],
      }),
    );

    updateMock.mockReset();
    persistMock.mockRejectedValueOnce(new Error("quota")).mockResolvedValueOnce(stored("image-2"));
    await showPluginPendingAgentMessage({
      serverId: "host-1",
      agentId: "agent-1",
      message: {
        clientMessageId: "message-1",
        text: "Do the work",
        images: [
          { data: "YQ==", mimeType: "image/png" },
          { data: "Yg==", mimeType: "image/png" },
        ],
      },
    });
    expect(updateMock.mock.calls[0]?.[2].images).toEqual([stored("image-2")]);

    updateMock.mockReset();
    persistMock.mockRejectedValueOnce(new Error("quota"));
    await showPluginPendingAgentMessage({
      serverId: "host-1",
      agentId: "agent-1",
      message: {
        clientMessageId: "message-2",
        text: "Do more",
        images: [{ data: "YQ==", mimeType: "image/png" }],
      },
    });
    expect(updateMock).not.toHaveBeenCalled();
  });
});
