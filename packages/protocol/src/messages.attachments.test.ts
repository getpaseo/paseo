import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  AgentCreateRequestSchema,
  AgentForkContextRequestMessageSchema,
  AgentForkContextResponseMessageSchema,
  AgentTimelineItemPayloadSchema,
  CreateAgentRequestMessageSchema,
  CreatePaseoWorktreeRequestSchema,
  SendAgentMessageRequestSchema,
  SendAgentMessageSchema,
  WorkspaceInitialAgentSchema,
} from "./messages.js";

describe("shared messages attachments", () => {
  it("preserves an optional timeline cursor on fork-context messages", () => {
    const boundaryCursor = { epoch: "timeline-1", seq: 42 };
    const request = AgentForkContextRequestMessageSchema.parse({
      type: "agent.fork_context.request",
      agentId: "agent-1",
      requestId: "fork-1",
      boundaryCursor,
    });
    const response = AgentForkContextResponseMessageSchema.parse({
      type: "agent.fork_context.response",
      payload: {
        requestId: "fork-1",
        agentId: "agent-1",
        attachment: null,
        itemCount: 2,
        boundaryMessageId: null,
        boundaryCursor,
        error: null,
      },
    });

    expect(request.boundaryCursor).toEqual(boundaryCursor);
    expect(response.payload.boundaryCursor).toEqual(boundaryCursor);
  });

  it("accepts a legacy fork-context response without a timeline cursor", () => {
    expect(
      AgentForkContextResponseMessageSchema.parse({
        type: "agent.fork_context.response",
        payload: {
          requestId: "fork-1",
          agentId: "agent-1",
          attachment: null,
          itemCount: 2,
          boundaryMessageId: "assistant-1",
          error: null,
        },
      }).payload.boundaryCursor,
    ).toBeUndefined();
  });

  it("carries a fork's copied messages, its source, and the fork marker", () => {
    const inheritedCursor = { epoch: "timeline-1", seq: 4 };
    const response = AgentForkContextResponseMessageSchema.parse({
      type: "agent.fork_context.response",
      payload: {
        requestId: "fork-1",
        agentId: "agent-1",
        attachment: null,
        itemCount: 2,
        boundaryMessageId: null,
        inheritedItems: [
          { type: "user_message", text: "Hi" },
          { type: "assistant_message", text: "Hello!" },
        ],
        inheritedCursor,
        error: null,
      },
    });
    expect(response.payload.inheritedItems).toHaveLength(2);
    expect(response.payload.inheritedCursor).toEqual(inheritedCursor);

    const forkSource = { agentId: "agent-1", cursor: inheritedCursor };
    const request = CreateAgentRequestMessageSchema.parse({
      type: "create_agent_request",
      requestId: "create-1",
      config: { provider: "claude", cwd: "/tmp/repo" },
      attachments: [
        {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          text: "<chat-history-summary></chat-history-summary>",
          forkSource,
        },
      ],
    });
    expect(request.attachments?.[0]).toMatchObject({ contextKind: "chat_history", forkSource });

    const marker = AgentTimelineItemPayloadSchema.parse({
      type: "provider_switch",
      fromProvider: "claude",
      toProvider: "claude",
      context: { includedItems: 2, truncated: false, charCount: 8, budgetChars: 8 },
      fork: { sourceAgentId: "agent-1" },
    });
    expect(marker).toMatchObject({ fork: { sourceAgentId: "agent-1" } });
  });

  it("keeps valid review attachments", () => {
    const parsed = SendAgentMessageRequestSchema.parse({
      type: "send_agent_message_request",
      requestId: "req-review",
      agentId: "agent-1",
      text: "Please address these comments",
      attachments: [
        {
          type: "review",
          mimeType: "application/paseo-review",
          cwd: "/tmp/repo",
          mode: "base",
          baseRef: "main",
          comments: [
            {
              filePath: "src/index.ts",
              side: "new",
              lineNumber: 42,
              body: "Please guard this nullable value.",
              context: {
                hunkHeader: "@@ -40,3 +40,4 @@",
                targetLine: {
                  oldLineNumber: null,
                  newLineNumber: 42,
                  type: "add",
                  content: "const value = maybeNull.name;",
                },
                lines: [
                  {
                    oldLineNumber: 41,
                    newLineNumber: 41,
                    type: "context",
                    content: "const before = true;",
                  },
                  {
                    oldLineNumber: null,
                    newLineNumber: 42,
                    type: "add",
                    content: "const value = maybeNull.name;",
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    expect(parsed.attachments).toEqual([
      {
        type: "review",
        mimeType: "application/paseo-review",
        cwd: "/tmp/repo",
        mode: "base",
        baseRef: "main",
        comments: [
          {
            filePath: "src/index.ts",
            side: "new",
            lineNumber: 42,
            body: "Please guard this nullable value.",
            context: {
              hunkHeader: "@@ -40,3 +40,4 @@",
              targetLine: {
                oldLineNumber: null,
                newLineNumber: 42,
                type: "add",
                content: "const value = maybeNull.name;",
              },
              lines: [
                {
                  oldLineNumber: 41,
                  newLineNumber: 41,
                  type: "context",
                  content: "const before = true;",
                },
                {
                  oldLineNumber: null,
                  newLineNumber: 42,
                  type: "add",
                  content: "const value = maybeNull.name;",
                },
              ],
            },
          },
        ],
      },
    ]);
  });

  it("drops malformed review attachments while keeping valid attachments", () => {
    const parsed = SendAgentMessageRequestSchema.parse({
      type: "send_agent_message_request",
      requestId: "req-bad-review",
      agentId: "agent-1",
      text: "Review",
      attachments: [
        {
          type: "review",
          mimeType: "application/paseo-review",
          cwd: "/tmp/repo",
          mode: "uncommitted",
          comments: [
            {
              filePath: "src/index.ts",
              side: "new",
              lineNumber: "42",
              body: "This line number is malformed.",
              context: {
                hunkHeader: "@@ -40,3 +40,4 @@",
                targetLine: {
                  oldLineNumber: null,
                  newLineNumber: 42,
                  type: "add",
                  content: "const value = maybeNull.name;",
                },
                lines: [],
              },
            },
          ],
        },
        {
          type: "github_issue",
          mimeType: "application/github-issue",
          number: 55,
          title: "Improve startup error details",
          url: "https://github.com/getpaseo/paseo/issues/55",
        },
      ],
    });

    expect(parsed.attachments).toEqual([
      {
        type: "github_issue",
        mimeType: "application/github-issue",
        number: 55,
        title: "Improve startup error details",
        url: "https://github.com/getpaseo/paseo/issues/55",
      },
    ]);
  });

  it("keeps known attachments and drops unknown create-agent attachments", () => {
    const parsed = CreateAgentRequestMessageSchema.parse({
      type: "create_agent_request",
      requestId: "req-1",
      config: {
        provider: "codex",
        cwd: "/tmp/repo",
      },
      initialPrompt: "Review this PR",
      attachments: [
        {
          type: "github_pr",
          mimeType: "application/github-pr",
          number: 123,
          title: "Fix race in worktree setup",
          url: "https://github.com/getpaseo/paseo/pull/123",
          body: "Body",
          baseRefName: "main",
          headRefName: "fix/worktree-race",
        },
        {
          type: "future_attachment",
          mimeType: "application/future",
          foo: "bar",
        },
      ],
    });

    expect(parsed.attachments).toEqual([
      {
        type: "github_pr",
        mimeType: "application/github-pr",
        number: 123,
        title: "Fix race in worktree setup",
        url: "https://github.com/getpaseo/paseo/pull/123",
        body: "Body",
        baseRefName: "main",
        headRefName: "fix/worktree-race",
      },
    ]);
  });

  it("keeps known attachments and drops unknown send-message attachments", () => {
    const parsed = SendAgentMessageRequestSchema.parse({
      type: "send_agent_message_request",
      requestId: "req-2",
      agentId: "agent-1",
      text: "Review",
      attachments: [
        {
          type: "github_issue",
          mimeType: "application/github-issue",
          number: 55,
          title: "Improve startup error details",
          url: "https://github.com/getpaseo/paseo/issues/55",
          body: "Body",
        },
        {
          type: "future_attachment",
          mimeType: "application/future",
          foo: "bar",
        },
      ],
    });

    expect(parsed.attachments).toEqual([
      {
        type: "github_issue",
        mimeType: "application/github-issue",
        number: 55,
        title: "Improve startup error details",
        url: "https://github.com/getpaseo/paseo/issues/55",
        body: "Body",
      },
    ]);
  });

  it("keeps known text attachment context kinds and ignores future ones", () => {
    const parsed = SendAgentMessageRequestSchema.parse({
      type: "send_agent_message_request",
      requestId: "req-text-context",
      agentId: "agent-1",
      text: "Continue",
      attachments: [
        {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          title: "Chat history",
          text: "Earlier context",
        },
        {
          type: "text",
          mimeType: "text/plain",
          contextKind: "future_context",
          title: "Future context",
          text: "Future client hint",
        },
      ],
    });

    expect(parsed.attachments).toEqual([
      {
        type: "text",
        mimeType: "text/plain",
        contextKind: "chat_history",
        title: "Chat history",
        text: "Earlier context",
      },
      {
        type: "text",
        mimeType: "text/plain",
        title: "Future context",
        text: "Future client hint",
      },
    ]);
  });

  it("preserves neutral external-resource presentation on text attachments", () => {
    const parsed = SendAgentMessageRequestSchema.parse({
      type: "send_agent_message_request",
      requestId: "req-external-resource",
      agentId: "agent-1",
      text: "Implement this",
      attachments: [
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
      ],
    });

    expect(parsed.attachments).toEqual([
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
    ]);
  });

  it("keeps known firstAgentContext attachments and drops unknown ones", () => {
    const parsed = CreatePaseoWorktreeRequestSchema.parse({
      type: "create_paseo_worktree_request",
      requestId: "req-3",
      cwd: "/tmp/repo",
      firstAgentContext: {
        prompt: "Investigate flaky test",
        attachments: [
          {
            type: "github_pr",
            mimeType: "application/github-pr",
            number: 99,
            title: "Fork-safe PR checkout",
            url: "https://github.com/getpaseo/paseo/pull/99",
          },
          {
            type: "future_attachment",
            mimeType: "application/future",
            foo: "bar",
          },
        ],
      },
    });

    expect(parsed.firstAgentContext?.attachments).toEqual([
      {
        type: "github_pr",
        mimeType: "application/github-pr",
        number: 99,
        title: "Fork-safe PR checkout",
        url: "https://github.com/getpaseo/paseo/pull/99",
      },
    ]);
    expect(parsed.firstAgentContext?.prompt).toBe("Investigate flaky test");
  });

  it("parses worktree-create payloads without a firstAgentContext", () => {
    const parsed = CreatePaseoWorktreeRequestSchema.parse({
      type: "create_paseo_worktree_request",
      requestId: "req-4",
      cwd: "/tmp/repo",
    });

    expect(parsed).toEqual({
      type: "create_paseo_worktree_request",
      requestId: "req-4",
      cwd: "/tmp/repo",
    });
  });

  it("accepts and strips create-worktree intent fields compatibly", () => {
    const parsed = CreatePaseoWorktreeRequestSchema.parse({
      type: "create_paseo_worktree_request",
      requestId: "req-5",
      cwd: "/tmp/repo",
      action: "checkout",
      refName: "feature/ref-picker",
      githubPrNumber: 42,
      futureField: "ignored",
    });

    expect(parsed).toEqual({
      type: "create_paseo_worktree_request",
      requestId: "req-5",
      cwd: "/tmp/repo",
      action: "checkout",
      refName: "feature/ref-picker",
      githubPrNumber: 42,
    });
  });

  it("accepts optional create-agent git intent fields and strips unknown git fields", () => {
    const parsed = CreateAgentRequestMessageSchema.parse({
      type: "create_agent_request",
      requestId: "req-6",
      config: {
        provider: "codex",
        cwd: "/tmp/repo",
      },
      attachments: [],
      git: {
        createWorktree: true,
        worktreeSlug: "review-42",
        action: "checkout",
        refName: "head-ref",
        githubPrNumber: 42,
        futureGitField: "ignored",
      },
    });

    expect(parsed.git).toEqual({
      createWorktree: true,
      worktreeSlug: "review-42",
      action: "checkout",
      refName: "head-ref",
      githubPrNumber: 42,
    });
  });

  it("preserves optional role='image' on uploaded_file attachments and stays wire-compatible with v0.1.91-v0.18.1 daemons", () => {
    const uploadedImageAttachment = {
      type: "uploaded_file" as const,
      id: "upload_abc",
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
      size: 4096,
      path: "/home/user/.paseo/uploads/upload_abc/photo.jpg",
      role: "image" as const,
    };

    const sendReq = SendAgentMessageRequestSchema.parse({
      type: "send_agent_message_request",
      requestId: "req-img",
      agentId: "agent-1",
      text: "Inspect this photo",
      attachments: [uploadedImageAttachment],
    });
    expect(sendReq.attachments).toEqual([uploadedImageAttachment]);

    const legacySend = SendAgentMessageSchema.parse({
      type: "send_agent_message",
      agentId: "agent-1",
      text: "Inspect this photo",
      attachments: [uploadedImageAttachment],
    });
    expect(legacySend.attachments).toEqual([uploadedImageAttachment]);

    const createReq = CreateAgentRequestMessageSchema.parse({
      type: "create_agent_request",
      requestId: "req-create-img",
      config: { provider: "claude", cwd: "/tmp/repo" },
      attachments: [uploadedImageAttachment],
    });
    expect(createReq.attachments).toEqual([uploadedImageAttachment]);

    const agentCreateReq = AgentCreateRequestSchema.parse({
      type: "agent.create.request",
      requestId: "req-agent-create-img",
      config: { provider: "claude", cwd: "/tmp/repo" },
      attachments: [uploadedImageAttachment],
    });
    expect(agentCreateReq.attachments).toEqual([uploadedImageAttachment]);

    const workspaceAgent = WorkspaceInitialAgentSchema.parse({
      config: { provider: "claude", cwd: "/tmp/repo" },
      attachments: [uploadedImageAttachment],
    });
    expect(workspaceAgent.attachments).toEqual([uploadedImageAttachment]);

    // Older daemons (v0.1.91 through v0.18.1) parse uploaded_file without the optional role field:
    // Zod strips only the unknown role hint and preserves the complete uploaded_file attachment.
    const legacyUploadedFileSchema = z.object({
      type: z.literal("uploaded_file"),
      id: z.string(),
      fileName: z.string(),
      mimeType: z.string(),
      size: z.number().int().nonnegative(),
      path: z.string(),
    });
    expect(legacyUploadedFileSchema.parse(sendReq.attachments?.[0])).toEqual({
      type: "uploaded_file",
      id: "upload_abc",
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
      size: 4096,
      path: "/home/user/.paseo/uploads/upload_abc/photo.jpg",
    });
  });

  it("preserves optional uploaded images on user_message timeline items and stays optional", () => {
    const uploadedImage = {
      id: "upload_abc",
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
      size: 4096,
      path: "/home/user/.paseo/uploads/upload_abc/photo.jpg",
    };

    const withImages = AgentTimelineItemPayloadSchema.parse({
      type: "user_message",
      text: "Look",
      messageId: "msg-1",
      clientMessageId: "client-1",
      images: [uploadedImage],
    });
    expect(withImages).toEqual({
      type: "user_message",
      text: "Look",
      messageId: "msg-1",
      clientMessageId: "client-1",
      images: [uploadedImage],
    });

    const withoutImages = AgentTimelineItemPayloadSchema.parse({
      type: "user_message",
      text: "Plain text",
    });
    expect(withoutImages).toEqual({
      type: "user_message",
      text: "Plain text",
    });
  });
});
