import { getForgeDefinitionOrNeutral } from "@getpaseo/protocol/forge-manifest";
import type {
  AgentAttachment,
  FirstAgentContext,
  UploadedAudio,
  UploadedFileAttachment,
  UploadedImage,
} from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { readUploadedAudioFile, readUploadedImageFile } from "../file-upload/index.js";
import type { AgentPromptContentBlock, AgentPromptInput } from "./agent-sdk-types.js";
import { sniffRasterMimeType } from "./image-dimensions.js";
import { preprocessImages } from "./preprocess-image.js";

const REVIEW_LINE_MARKERS = { add: "+", remove: "-", context: " " } as const;

export interface ResolvedAgentPrompt {
  prompt: AgentPromptInput;
  /**
   * Timeline metadata for uploaded images and audio files. An audio entry has an `audio/*`
   * MIME type; `splitUploadedMedia` separates them when the user message is recorded.
   */
  uploadedImages: UploadedImage[];
}

export interface PromptAudio {
  data: string;
  mimeType: string;
  fileName?: string;
}

export function isAudioMimeType(mimeType: string): boolean {
  return mimeType.trim().toLowerCase().startsWith("audio/");
}

/** Separates uploaded audio from uploaded images in the shared upload metadata. */
export function splitUploadedMedia(media: readonly UploadedImage[] | undefined): {
  images: UploadedImage[];
  audio: UploadedAudio[];
} {
  const images: UploadedImage[] = [];
  const audio: UploadedAudio[] = [];
  for (const entry of media ?? []) {
    (isAudioMimeType(entry.mimeType) ? audio : images).push(entry);
  }
  return { images, audio };
}

export function promptHasAudio(prompt: AgentPromptInput): boolean {
  return Array.isArray(prompt) && prompt.some((block) => block.type === "audio");
}

export const AUDIO_INPUT_NOT_ACCEPTED_MESSAGE =
  "The selected model does not accept audio. Remove the audio attachment or switch to a model that accepts audio.";

/**
 * For providers that cannot send audio. The agent manager refuses an audio prompt before it
 * reaches them; this keeps a direct caller from having it rendered as text or dropped.
 */
export function refuseAudioBlock(): never {
  throw new Error(AUDIO_INPUT_NOT_ACCEPTED_MESSAGE);
}

export function buildAgentPrompt(
  text: string,
  images?: Array<{ data: string; mimeType: string }>,
  attachments?: AgentAttachment[],
  audio?: PromptAudio[],
): AgentPromptInput {
  const normalized = text.trim();
  const hasImages = (images?.length ?? 0) > 0;
  const hasAudio = (audio?.length ?? 0) > 0;
  const hasAttachments = (attachments?.length ?? 0) > 0;
  if (!hasImages && !hasAudio && !hasAttachments) {
    return normalized;
  }

  const chatHistoryAttachments: AgentAttachment[] = [];
  const otherAttachments: AgentAttachment[] = [];
  for (const attachment of attachments ?? []) {
    if (attachment.type === "text" && attachment.contextKind === "chat_history") {
      chatHistoryAttachments.push(attachment);
    } else {
      otherAttachments.push(attachment);
    }
  }

  const blocks: AgentPromptContentBlock[] = [...chatHistoryAttachments];
  if (normalized.length > 0) {
    blocks.push({ type: "text", text: normalized });
  }
  for (const image of images ?? []) {
    blocks.push({
      type: "image",
      data: image.data,
      mimeType: image.mimeType,
    });
  }
  for (const clip of audio ?? []) {
    blocks.push({
      type: "audio",
      data: clip.data,
      mimeType: clip.mimeType,
      ...(clip.fileName ? { fileName: clip.fileName } : {}),
    });
  }
  blocks.push(...otherAttachments);
  return blocks;
}

function isUploadedImageAttachment(
  attachment: AgentAttachment,
): attachment is UploadedFileAttachment & { role: "image" } {
  return attachment.type === "uploaded_file" && attachment.role === "image";
}

function isUploadedAudioAttachment(
  attachment: AgentAttachment,
): attachment is UploadedFileAttachment & { role: "audio" } {
  return attachment.type === "uploaded_file" && attachment.role === "audio";
}

async function resolveUploadedAudio(input: {
  paseoHome: string;
  attachment: UploadedFileAttachment & { role: "audio" };
}): Promise<{ clip: PromptAudio; metadata: UploadedAudio }> {
  const { attachment } = input;
  if (!isAudioMimeType(attachment.mimeType)) {
    throw new Error(`${attachment.fileName} is not an audio file (${attachment.mimeType}).`);
  }
  const metadata: UploadedAudio = {
    id: attachment.id,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    size: attachment.size,
    path: attachment.path,
  };
  const file = await readUploadedAudioFile({
    paseoHome: input.paseoHome,
    uploadedAudio: metadata,
  });
  return {
    clip: {
      data: file.bytes.toString("base64"),
      mimeType: attachment.mimeType,
      fileName: attachment.fileName,
    },
    metadata: { ...metadata, size: file.size, path: file.resolvedPath },
  };
}

export async function resolveAgentPrompt(input: {
  paseoHome?: string;
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  logger?: Logger;
}): Promise<ResolvedAgentPrompt> {
  const inlineImages: Array<{ data: string; mimeType: string }> = [...(input.images ?? [])];
  const uploadedImages: UploadedImage[] = [];
  const uploadedImageAttachments: Array<UploadedFileAttachment & { role: "image" }> = [];
  const uploadedAudioAttachments: Array<UploadedFileAttachment & { role: "audio" }> = [];
  const remainingAttachments: AgentAttachment[] = [];
  for (const attachment of input.attachments ?? []) {
    if (isUploadedImageAttachment(attachment)) {
      uploadedImageAttachments.push(attachment);
    } else if (isUploadedAudioAttachment(attachment)) {
      uploadedAudioAttachments.push(attachment);
    } else {
      remainingAttachments.push(attachment);
    }
  }

  const uploadedPayloads: Array<{ data: string; mimeType: string }> = [];
  if (uploadedImageAttachments.length > 0) {
    if (!input.paseoHome) {
      throw new Error("paseoHome is required to resolve uploaded image attachments.");
    }
    for (const attachment of uploadedImageAttachments) {
      const uploadedImage: UploadedImage = {
        id: attachment.id,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        size: attachment.size,
        path: attachment.path,
      };
      const file = await readUploadedImageFile({
        paseoHome: input.paseoHome,
        uploadedImage,
      });
      const storedMimeType = sniffRasterMimeType(file.bytes) ?? attachment.mimeType;
      uploadedPayloads.push({
        data: file.bytes.toString("base64"),
        mimeType: storedMimeType,
      });
      uploadedImages.push({
        ...uploadedImage,
        mimeType: storedMimeType,
        size: file.size,
        path: file.resolvedPath,
      });
    }
  }

  const audio: PromptAudio[] = [];
  const uploadedAudio: UploadedAudio[] = [];
  if (uploadedAudioAttachments.length > 0) {
    if (!input.paseoHome) {
      throw new Error("paseoHome is required to resolve uploaded audio attachments.");
    }
    for (const attachment of uploadedAudioAttachments) {
      const resolved = await resolveUploadedAudio({ paseoHome: input.paseoHome, attachment });
      audio.push(resolved.clip);
      uploadedAudio.push(resolved.metadata);
    }
  }

  const combinedImages = [...inlineImages, ...uploadedPayloads];
  const processedImages =
    combinedImages.length > 0
      ? ((await preprocessImages({ images: combinedImages, logger: input.logger })) ?? [])
      : [];

  return {
    prompt: buildAgentPrompt(input.text, processedImages, remainingAttachments, audio),
    uploadedImages: [...uploadedImages, ...uploadedAudio],
  };
}

export function renderPromptAttachmentAsText(attachment: AgentAttachment): string {
  switch (attachment.type) {
    case "forge_change_request": {
      return renderChangeRequestAttachment({
        forge: attachment.forge,
        number: attachment.number,
        title: attachment.title,
        url: attachment.url,
        body: attachment.body,
        projectPath: attachment.projectPath,
        baseRefName: attachment.baseRefName,
        headRefName: attachment.headRefName,
      });
    }
    // COMPAT(githubAttachmentKinds): render legacy wire attachments until
    // 2027-01-17, when supported client and daemon floors are >= v0.2.0.
    case "github_pr": {
      return renderChangeRequestAttachment({
        forge: "github",
        number: attachment.number,
        title: attachment.title,
        url: attachment.url,
        body: attachment.body,
        baseRefName: attachment.baseRefName,
        headRefName: attachment.headRefName,
      });
    }
    case "forge_issue": {
      return renderIssueAttachment({
        forge: attachment.forge,
        number: attachment.number,
        title: attachment.title,
        url: attachment.url,
        body: attachment.body,
        projectPath: attachment.projectPath,
      });
    }
    // COMPAT(githubAttachmentKinds): render legacy wire attachments until
    // 2027-01-17, when supported client and daemon floors are >= v0.2.0.
    case "github_issue": {
      return renderIssueAttachment({
        forge: "github",
        number: attachment.number,
        title: attachment.title,
        url: attachment.url,
        body: attachment.body,
      });
    }
    case "text": {
      return attachment.text;
    }
    case "review": {
      const lines = [`Paseo review attachment (${attachment.mode})`, `CWD: ${attachment.cwd}`];
      if (attachment.baseRef) {
        lines.push(`Base: ${attachment.baseRef}`);
      }
      attachment.comments.forEach((comment, index) => {
        lines.push(
          "",
          `Comment ${index + 1}: ${comment.filePath}:${comment.side}:${comment.lineNumber}`,
          comment.body,
          comment.context.hunkHeader,
        );
        const target = comment.context.targetLine;
        for (const line of comment.context.lines) {
          const isTarget =
            line.oldLineNumber === target.oldLineNumber &&
            line.newLineNumber === target.newLineNumber &&
            line.type === target.type &&
            line.content === target.content;
          const prefix = isTarget ? "> " : "  ";
          const oldLn = padLineNumber(line.oldLineNumber);
          const newLn = padLineNumber(line.newLineNumber);
          lines.push(`${prefix}${oldLn} ${newLn} ${REVIEW_LINE_MARKERS[line.type]}${line.content}`);
        }
      });
      return lines.join("\n");
    }
    case "uploaded_file": {
      return [
        `Uploaded file: ${attachment.fileName}`,
        `Path: ${attachment.path}`,
        `MIME: ${attachment.mimeType}`,
        `Size: ${attachment.size} bytes`,
      ].join("\n");
    }
    default:
      throw new Error("unreachable");
  }
}

function renderChangeRequestAttachment(input: {
  forge: string;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
  baseRefName?: string | null;
  headRefName?: string | null;
}): string {
  const lines = [
    `${formatForgeLabel(input.forge)} ${formatChangeRequestAbbrev(input.forge)} ${formatChangeRequestNumber(input.forge, input.number)}: ${input.title}`,
    input.url,
  ];
  if (input.projectPath) {
    lines.push(`Project: ${input.projectPath}`);
  }
  if (input.baseRefName) {
    lines.push(`Base: ${input.baseRefName}`);
  }
  if (input.headRefName) {
    lines.push(`Head: ${input.headRefName}`);
  }
  if (input.body) {
    lines.push("", input.body);
  }
  return lines.join("\n");
}

function renderIssueAttachment(input: {
  forge: string;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
}): string {
  const lines = [
    `${formatForgeLabel(input.forge)} Issue ${formatIssueNumber(input.forge, input.number)}: ${input.title}`,
    input.url,
  ];
  if (input.projectPath) {
    lines.push(`Project: ${input.projectPath}`);
  }
  if (input.body) {
    lines.push("", input.body);
  }
  return lines.join("\n");
}

function formatForgeLabel(forge: string): string {
  return getForgeDefinitionOrNeutral(forge).displayName;
}

function formatChangeRequestAbbrev(forge: string): string {
  return getForgeDefinitionOrNeutral(forge).changeRequestAbbrev;
}

function formatChangeRequestNumber(forge: string, number: number): string {
  return `${getForgeDefinitionOrNeutral(forge).changeRequestNumberPrefix}${number}`;
}

function formatIssueNumber(forge: string, number: number): string {
  return `${getForgeDefinitionOrNeutral(forge).issueNumberPrefix}${number}`;
}

function padLineNumber(lineNumber: number | null): string {
  return (lineNumber?.toString() ?? "-").padStart(2);
}

export type WorkspaceNamingContext = FirstAgentContext & { imageCount?: number };

export function buildAgentBranchNameSeed(
  firstAgentContext:
    | { prompt?: string; imageCount?: number; attachments?: readonly AgentAttachment[] }
    | undefined,
): string | undefined {
  if (!firstAgentContext) {
    return undefined;
  }
  const parts: string[] = [];
  const prompt = firstAgentContext.prompt?.trim();
  if (prompt) {
    parts.push(["<user-prompt>", prompt, "</user-prompt>"].join("\n"));
  }
  const renderedAttachments: string[] = [];
  const { imageCount } = firstAgentContext;
  if (imageCount) {
    renderedAttachments.push(
      imageCount === 1 ? "1 image attachment" : String(imageCount) + " image attachments",
    );
  }
  for (const attachment of firstAgentContext.attachments ?? []) {
    const rendered = renderPromptAttachmentAsText(attachment).trim();
    if (rendered) {
      renderedAttachments.push(rendered);
    }
  }
  if (renderedAttachments.length > 0) {
    parts.push(["<attachments>", renderedAttachments.join("\n\n"), "</attachments>"].join("\n"));
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}
