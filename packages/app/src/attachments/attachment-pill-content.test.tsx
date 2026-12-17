import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { getAgentAttachmentPillContent, getForgeItemPillContent } from "./attachment-pill-content";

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
});

describe("forge item pill content", () => {
  const pr = {
    type: "forge_change_request" as const,
    mimeType: "application/paseo-forge-change-request" as const,
    forge: "github",
    number: 164,
    title: "Log user agents",
    url: "https://github.com/DTSL/custom-ua-logger/pull/164",
  };

  it("names the repository of an item linked from another repository", () => {
    expect(
      getAgentAttachmentPillContent({ ...pr, projectPath: "DTSL/custom-ua-logger" }, i18n.t)
        .subtitle,
    ).toBe("custom-ua-logger PR #164");
    expect(
      getForgeItemPillContent({
        kind: "change_request",
        number: 164,
        title: "Log user agents",
        url: pr.url,
        state: "OPEN",
        body: null,
        labels: [],
        projectPath: "DTSL/custom-ua-logger",
      }).subtitle,
    ).toBe("custom-ua-logger PR #164");
  });

  it("keeps the workspace's own items as they were", () => {
    expect(getAgentAttachmentPillContent(pr, i18n.t).subtitle).toBe("PR #164");
  });
});
