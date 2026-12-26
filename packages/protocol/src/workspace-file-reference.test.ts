import { describe, expect, it } from "vitest";
import {
  workspaceFileReferenceFromAgentAttachment,
  workspaceFileReferencesFromAgentAttachments,
} from "./workspace-file-reference.js";

describe("workspace file timeline metadata", () => {
  it("extracts only the safe path and selection from a workspace file attachment", () => {
    expect(
      workspaceFileReferenceFromAgentAttachment({
        type: "text",
        mimeType: "text/plain",
        title: "app.ts",
        text: "Workspace file: src/app.ts\nLines: 12-24",
      }),
    ).toEqual({
      path: "src/app.ts",
      selection: { kind: "line_range", startLine: 12, endLine: 24 },
    });
  });

  it("does not persist arbitrary text attachment content", () => {
    expect(
      workspaceFileReferencesFromAgentAttachments([
        { type: "text", mimeType: "text/plain", title: "notes.txt", text: "private notes" },
        {
          type: "text",
          mimeType: "text/plain",
          title: "app.ts",
          text: "Workspace file: src/app.ts",
          contextKind: "chat_history",
        },
      ]),
    ).toBeUndefined();
  });
});
