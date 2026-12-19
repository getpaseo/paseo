import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { getAgentAttachmentPillContent } from "./attachment-pill-content";

describe("agent attachment pill content", () => {
  it("presents external resources with their provider identity", () => {
    const content = getAgentAttachmentPillContent(
      {
        type: "text",
        mimeType: "text/plain",
        title: "ENG-123 Plugin attachments",
        text: "Linear issue ENG-123: Plugin attachments",
        externalResource: {
          provider: "linear",
          providerLabel: "Linear issue",
          resourceType: "issue",
          id: "issue-uuid",
          identifier: "ENG-123",
          title: "Plugin attachments",
          url: "https://linear.app/acme/issue/ENG-123/plugin-attachments",
        },
      },
      i18n.t,
    );

    expect(content.title).toBe("Plugin attachments");
    expect(content.subtitle).toBe("Linear issue ENG-123");
  });

  it("labels uploaded audio as audio and other uploads by their type", () => {
    const upload = {
      type: "uploaded_file" as const,
      id: "file-1",
      fileName: "note.m4a",
      mimeType: "audio/mp4",
      size: 2,
      path: "/uploads/note.m4a",
    };

    expect(getAgentAttachmentPillContent({ ...upload, role: "audio" }, i18n.t)).toEqual(
      expect.objectContaining({ title: "note.m4a", subtitle: "Audio · M4A" }),
    );
    expect(getAgentAttachmentPillContent(upload, i18n.t)).toEqual(
      expect.objectContaining({ title: "note.m4a", subtitle: "M4A" }),
    );
  });
});
