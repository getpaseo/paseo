import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import photon from "@silvia-odwyer/photon-node";
import { afterEach, describe, expect, it } from "vitest";
import { readImageDimensions } from "./image-dimensions.js";
import { MAX_IMAGE_DIMENSION } from "./preprocess-image.js";

import { MAX_UPLOADED_AUDIO_BYTES } from "../file-upload/index.js";
import {
  AUDIO_INPUT_NOT_ACCEPTED_MESSAGE,
  buildAgentBranchNameSeed,
  buildAgentPrompt,
  promptHasAudio,
  refuseAudioBlock,
  renderPromptAttachmentAsText,
  resolveAgentPrompt,
  splitUploadedMedia,
} from "./prompt-attachments.js";

describe("prompt attachments", () => {
  it("places fork history before the new user prompt", () => {
    const chatHistory = {
      type: "text" as const,
      mimeType: "text/plain",
      contextKind: "chat_history" as const,
      title: "Chat history",
      text: "<chat-history-summary>\nPrevious work\n</chat-history-summary>",
    };
    const issue = {
      type: "github_issue" as const,
      mimeType: "application/github-issue",
      number: 55,
      title: "Issue",
      url: "https://github.com/getpaseo/paseo/issues/55",
    };

    expect(
      buildAgentPrompt(
        "  Take a different approach  ",
        [{ data: "image-data", mimeType: "image/png" }],
        [issue, chatHistory],
      ),
    ).toEqual([
      chatHistory,
      { type: "text", text: "Take a different approach" },
      { type: "image", data: "image-data", mimeType: "image/png" },
      issue,
    ]);
  });

  it("renders github_pr attachments as readable text", () => {
    expect(
      renderPromptAttachmentAsText({
        type: "github_pr",
        mimeType: "application/github-pr",
        number: 123,
        title: "Fix race in worktree setup",
        url: "https://github.com/getpaseo/paseo/pull/123",
        body: "PR body",
        baseRefName: "main",
        headRefName: "fix/worktree-race",
      }),
    ).toContain("GitHub PR #123: Fix race in worktree setup");
  });

  it("renders GitLab change request attachments with MR numbering", () => {
    expect(
      renderPromptAttachmentAsText({
        type: "forge_change_request",
        mimeType: "application/paseo-forge-change-request",
        forge: "gitlab",
        number: 123,
        title: "Fix race in worktree setup",
        url: "https://gitlab.com/getpaseo/paseo/-/merge_requests/123",
        body: "MR body",
        projectPath: "getpaseo/paseo",
        baseRefName: "main",
        headRefName: "fix/worktree-race",
      }),
    ).toContain("GitLab MR !123: Fix race in worktree setup");
  });

  it.each(["base", "uncommitted", "all"] as const)("renders %s reviews", (mode) => {
    expect(
      renderPromptAttachmentAsText({
        type: "review",
        mimeType: "application/paseo-review",
        cwd: "/tmp/repo",
        mode,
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
      }),
    ).toBe(
      [
        `Paseo review attachment (${mode})`,
        "CWD: /tmp/repo",
        "Base: main",
        "",
        "Comment 1: src/index.ts:new:42",
        "Please guard this nullable value.",
        "@@ -40,3 +40,4 @@",
        "  41 41  const before = true;",
        ">  - 42 +const value = maybeNull.name;",
      ].join("\n"),
    );
  });

  it("renders github_issue attachments as readable text", () => {
    expect(
      renderPromptAttachmentAsText({
        type: "github_issue",
        mimeType: "application/github-issue",
        number: 55,
        title: "Issue",
        url: "https://github.com/getpaseo/paseo/issues/55",
      }),
    ).toContain("GitHub Issue #55: Issue");
  });

  it("renders text attachments as their client-provided prompt text", () => {
    expect(
      renderPromptAttachmentAsText({
        type: "text",
        mimeType: "text/plain",
        title: "Browser element",
        text: "<browser-element>button.primary</browser-element>",
      }),
    ).toBe("<browser-element>button.primary</browser-element>");
  });

  it("renders uploaded file attachments as local file references", () => {
    expect(
      renderPromptAttachmentAsText({
        type: "uploaded_file",
        id: "upload_req-upload",
        fileName: "notes.txt",
        mimeType: "text/plain",
        size: 11,
        path: "/tmp/paseo/uploads/upload_req-upload/notes.txt",
      }),
    ).toBe(
      [
        "Uploaded file: notes.txt",
        "Path: /tmp/paseo/uploads/upload_req-upload/notes.txt",
        "MIME: text/plain",
        "Size: 11 bytes",
      ].join("\n"),
    );
  });

  it("returns undefined when firstAgentContext is empty", () => {
    expect(buildAgentBranchNameSeed(undefined)).toBeUndefined();
    expect(buildAgentBranchNameSeed({})).toBeUndefined();
    expect(buildAgentBranchNameSeed({ prompt: "   " })).toBeUndefined();
    expect(buildAgentBranchNameSeed({ attachments: [] })).toBeUndefined();
  });

  it("wraps prompt and rendered attachments as tagged naming input", () => {
    expect(
      buildAgentBranchNameSeed({
        prompt: "Investigate flaky test",
        attachments: [
          {
            type: "github_pr",
            mimeType: "application/github-pr",
            number: 123,
            title: "Fix worktree naming",
            url: "https://github.com/getpaseo/paseo/pull/123",
            baseRefName: "main",
            headRefName: "fix/worktree-naming",
          },
        ],
      }),
    ).toBe(
      "<user-prompt>\nInvestigate flaky test\n</user-prompt>\n\n<attachments>\nGitHub PR #123: Fix worktree naming\nhttps://github.com/getpaseo/paseo/pull/123\nBase: main\nHead: fix/worktree-naming\n</attachments>",
    );
  });
});

describe("resolveAgentPrompt uploaded images", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeHome() {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-prompt-img-")));
    tempDirs.push(home);
    await mkdir(join(home, "uploads", "upload_1"), { recursive: true });
    return home;
  }

  it("resolves uploaded_file attachments with role='image' inside paseoHome/uploads into native image prompt blocks while keeping plain uploaded_file attachments intact", async () => {
    const home = await makeHome();
    const rawBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imagePath = join(home, "uploads", "upload_1", "photo.png");
    await writeFile(imagePath, rawBytes);
    const plainFileAttachment = {
      type: "uploaded_file" as const,
      id: "upload_plain",
      fileName: "report.pdf",
      mimeType: "application/pdf",
      size: 512,
      path: join(home, "uploads", "upload_plain", "report.pdf"),
    };

    const resolved = await resolveAgentPrompt({
      paseoHome: home,
      text: "What is in this image?",
      attachments: [
        plainFileAttachment,
        {
          type: "uploaded_file",
          id: "upload_1",
          fileName: "photo.png",
          mimeType: "image/png",
          size: rawBytes.byteLength,
          path: imagePath,
          role: "image",
        },
      ],
    });

    expect(resolved.prompt).toEqual([
      { type: "text", text: "What is in this image?" },
      {
        type: "image",
        data: rawBytes.toString("base64"),
        mimeType: "image/png",
      },
      plainFileAttachment,
    ]);
    expect(Array.isArray(resolved.prompt) ? Object.keys(resolved.prompt[1]!) : []).toEqual([
      "type",
      "data",
      "mimeType",
    ]);
    expect(resolved.uploadedImages).toEqual([
      {
        id: "upload_1",
        fileName: "photo.png",
        mimeType: "image/png",
        size: rawBytes.byteLength,
        path: imagePath,
      },
    ]);
  });

  it("supports image-only prompts with empty text", async () => {
    const home = await makeHome();
    const rawBytes = Buffer.from("jpeg-bytes");
    const imagePath = join(home, "uploads", "upload_1", "only.jpg");
    await writeFile(imagePath, rawBytes);

    const resolved = await resolveAgentPrompt({
      paseoHome: home,
      text: "   ",
      attachments: [
        {
          type: "uploaded_file",
          id: "upload_1",
          fileName: "only.jpg",
          mimeType: "image/jpeg",
          size: rawBytes.byteLength,
          path: imagePath,
          role: "image",
        },
      ],
    });

    expect(resolved.prompt).toEqual([
      {
        type: "image",
        data: rawBytes.toString("base64"),
        mimeType: "image/jpeg",
      },
    ]);
    expect(resolved.uploadedImages).toEqual([
      {
        id: "upload_1",
        fileName: "only.jpg",
        mimeType: "image/jpeg",
        size: rawBytes.byteLength,
        path: imagePath,
      },
    ]);
  });

  it("rejects path traversal, outside paths, prefix-collision paths, symlinks escaping uploads/, and directories", async () => {
    const home = await makeHome();
    const secretPath = join(home, "local-credential");
    await writeFile(secretPath, "super-secret-token");

    const siblingDir = join(home, "uploads-evil");
    await mkdir(siblingDir, { recursive: true });
    const siblingPath = join(siblingDir, "leak.png");
    await writeFile(siblingPath, "evil");

    const symlinkPath = join(home, "uploads", "upload_1", "escape.png");
    await symlink(secretPath, symlinkPath);

    const baseImage = {
      type: "uploaded_file" as const,
      id: "upload_1",
      fileName: "bad.png",
      mimeType: "image/png",
      size: 16,
      role: "image" as const,
    };

    // 1. ../ traversal out of uploads/
    await expect(
      resolveAgentPrompt({
        paseoHome: home,
        text: "leak",
        attachments: [{ ...baseImage, path: join(home, "uploads", "..", "local-credential") }],
      }),
    ).rejects.toThrow(/outside/i);

    // 2. Direct path outside uploads/
    await expect(
      resolveAgentPrompt({
        paseoHome: home,
        text: "leak",
        attachments: [{ ...baseImage, path: secretPath }],
      }),
    ).rejects.toThrow(/outside/i);

    // 3. Sibling prefix-collision directory (uploads-evil)
    await expect(
      resolveAgentPrompt({
        paseoHome: home,
        text: "leak",
        attachments: [{ ...baseImage, path: siblingPath }],
      }),
    ).rejects.toThrow(/outside/i);

    // 4. Symlink inside uploads/ pointing outside uploads/
    await expect(
      resolveAgentPrompt({
        paseoHome: home,
        text: "leak",
        attachments: [{ ...baseImage, path: symlinkPath }],
      }),
    ).rejects.toThrow(/outside/i);

    // 5. Directory instead of file
    await expect(
      resolveAgentPrompt({
        paseoHome: home,
        text: "dir",
        attachments: [{ ...baseImage, path: join(home, "uploads", "upload_1") }],
      }),
    ).rejects.toThrow(/not a file|regular file/i);
  });

  it("clamps oversized uploaded PNG screenshots under 2000px and corrects mismatched MIME types", async () => {
    const home = await makeHome();
    const raster = new photon.PhotonImage(new Uint8Array(2600 * 1300 * 4).fill(0x80), 2600, 1300);
    let pngBytes: Uint8Array;
    try {
      pngBytes = raster.get_bytes();
    } finally {
      raster.free();
    }
    const imagePath = join(home, "uploads", "upload_1", "retina.jpg");
    await writeFile(imagePath, pngBytes);

    const resolved = await resolveAgentPrompt({
      paseoHome: home,
      text: "Check this screenshot",
      attachments: [
        {
          type: "uploaded_file",
          id: "upload_1",
          fileName: "retina.jpg",
          mimeType: "image/jpeg",
          size: pngBytes.byteLength,
          path: imagePath,
          role: "image",
        },
      ],
    });

    if (!Array.isArray(resolved.prompt)) throw new Error("Expected image prompt blocks");
    const imageBlock = resolved.prompt.find((block) => block.type === "image");
    if (!imageBlock || imageBlock.type !== "image") throw new Error("Expected an image block");
    expect(imageBlock.mimeType).toBe("image/png");
    expect(readImageDimensions(Buffer.from(imageBlock.data, "base64"))).toEqual({
      width: MAX_IMAGE_DIMENSION,
      height: 1000,
    });
    expect(resolved.uploadedImages[0]?.mimeType).toBe("image/png");
  });

  it("keeps the stored file MIME type on uploadedImages when provider clamping re-encodes PNG to JPEG", async () => {
    const home = await makeHome();
    const width = 2000;
    const height = 2000;
    const pixels = new Uint8Array(width * height * 4);
    let seed = 0x12345678;
    for (let i = 0; i < pixels.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pixels[i] = seed & 0xff;
      pixels[i + 1] = (seed >>> 8) & 0xff;
      pixels[i + 2] = (seed >>> 16) & 0xff;
      pixels[i + 3] = 255;
    }
    const raster = new photon.PhotonImage(pixels, width, height);
    let pngBytes: Uint8Array;
    try {
      pngBytes = raster.get_bytes();
    } finally {
      raster.free();
    }
    const imagePath = join(home, "uploads", "upload_1", "noisy.png");
    await writeFile(imagePath, pngBytes);

    const resolved = await resolveAgentPrompt({
      paseoHome: home,
      text: "Check this noisy screenshot",
      attachments: [
        {
          type: "uploaded_file",
          id: "upload_1",
          fileName: "noisy.png",
          mimeType: "image/png",
          size: pngBytes.byteLength,
          path: imagePath,
          role: "image",
        },
      ],
    });

    if (!Array.isArray(resolved.prompt)) throw new Error("Expected image prompt blocks");
    const imageBlock = resolved.prompt.find((block) => block.type === "image");
    if (!imageBlock || imageBlock.type !== "image") throw new Error("Expected an image block");
    expect(imageBlock.mimeType).toBe("image/jpeg");
    expect(resolved.uploadedImages[0]?.mimeType).toBe("image/png");
  });
});

describe("resolveAgentPrompt uploaded audio", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeHome() {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-prompt-audio-")));
    tempDirs.push(home);
    await mkdir(join(home, "uploads", "upload_a"), { recursive: true });
    return home;
  }

  function audioAttachment(path: string, overrides: { mimeType?: string; size?: number } = {}) {
    return {
      type: "uploaded_file" as const,
      id: "upload_a",
      fileName: "note.m4a",
      mimeType: overrides.mimeType ?? "audio/mp4",
      size: overrides.size ?? 4,
      path,
      role: "audio" as const,
    };
  }

  it("turns an uploaded audio file into an audio block and records it with the uploads", async () => {
    const home = await makeHome();
    const bytes = Buffer.from("m4a!");
    const audioPath = join(home, "uploads", "upload_a", "note.m4a");
    await writeFile(audioPath, bytes);

    const resolved = await resolveAgentPrompt({
      paseoHome: home,
      text: "What word did the audio say?",
      attachments: [audioAttachment(audioPath)],
    });

    expect(resolved.prompt).toEqual([
      { type: "text", text: "What word did the audio say?" },
      {
        type: "audio",
        data: bytes.toString("base64"),
        mimeType: "audio/mp4",
        fileName: "note.m4a",
      },
    ]);
    expect(splitUploadedMedia(resolved.uploadedImages)).toEqual({
      images: [],
      audio: [
        {
          id: "upload_a",
          fileName: "note.m4a",
          mimeType: "audio/mp4",
          size: bytes.byteLength,
          path: audioPath,
        },
      ],
    });
  });

  it("refuses an audio role on a file that is not audio", async () => {
    const home = await makeHome();
    const filePath = join(home, "uploads", "upload_a", "note.m4a");
    await writeFile(filePath, "text");

    await expect(
      resolveAgentPrompt({
        paseoHome: home,
        text: "",
        attachments: [audioAttachment(filePath, { mimeType: "text/plain" })],
      }),
    ).rejects.toThrow("note.m4a is not an audio file (text/plain).");
  });

  it("refuses audio over the audio size limit", async () => {
    const home = await makeHome();
    const audioPath = join(home, "uploads", "upload_a", "note.m4a");
    await writeFile(audioPath, Buffer.alloc(MAX_UPLOADED_AUDIO_BYTES + 1));

    await expect(
      resolveAgentPrompt({ paseoHome: home, text: "", attachments: [audioAttachment(audioPath)] }),
    ).rejects.toThrow(`Uploaded audio file exceeds the ${MAX_UPLOADED_AUDIO_BYTES} byte limit`);
  });

  it("keeps audio outside the uploads directory out of the prompt", async () => {
    const home = await makeHome();
    const outside = join(home, "secret.m4a");
    await writeFile(outside, "m4a!");

    await expect(
      resolveAgentPrompt({ paseoHome: home, text: "", attachments: [audioAttachment(outside)] }),
    ).rejects.toThrow("Uploaded audio file path is outside the uploads directory.");
  });

  it("refuses audio in providers that cannot send it", () => {
    expect(() => refuseAudioBlock()).toThrow(AUDIO_INPUT_NOT_ACCEPTED_MESSAGE);
    expect(promptHasAudio([{ type: "audio", data: "", mimeType: "audio/wav" }])).toBe(true);
    expect(promptHasAudio([{ type: "image", data: "", mimeType: "image/png" }])).toBe(false);
    expect(promptHasAudio("text")).toBe(false);
  });
});
