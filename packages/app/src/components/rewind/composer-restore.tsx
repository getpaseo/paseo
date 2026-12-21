import type { AttachmentMetadata, UserComposerAttachment } from "@/attachments/types";
import type { AgentInputDraft } from "@/composer/draft/input-draft";
import type { UserMessageItem } from "@/types/stream";
import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";

type RewoundMessage = Pick<UserMessageItem, "text" | "attachments"> & {
  images?: AttachmentMetadata[];
};

interface RewindComposerRestoreContextValue {
  completeRewind: (message: RewoundMessage) => void;
}

interface RewindComposerRestoreProviderProps {
  restoreIfEmpty: AgentInputDraft["restoreIfEmpty"];
  onRewindComplete: (restoredComposerText: boolean) => void;
  children: ReactNode;
}

const RewindComposerRestoreContext = createContext<RewindComposerRestoreContextValue | null>(null);

export function composeRewoundAttachments(message: RewoundMessage): UserComposerAttachment[] {
  const attachments: UserComposerAttachment[] = (message.images ?? []).map((metadata) => ({
    kind: "image",
    metadata,
  }));
  for (const attachment of message.attachments ?? []) {
    if (attachment.type === "uploaded_file") {
      attachments.push({ kind: "file", attachment });
    } else {
      attachments.push({ kind: "agent_attachment", attachment });
    }
  }
  return attachments;
}

export function RewindComposerRestoreProvider({
  restoreIfEmpty,
  onRewindComplete,
  children,
}: RewindComposerRestoreProviderProps) {
  const completeRewind = useCallback(
    (message: RewoundMessage) => {
      const restored = restoreIfEmpty({
        text: message.text,
        attachments: composeRewoundAttachments(message),
      });
      onRewindComplete(restored && message.text.length > 0);
    },
    [onRewindComplete, restoreIfEmpty],
  );

  const value = useMemo(() => ({ completeRewind }), [completeRewind]);

  return (
    <RewindComposerRestoreContext.Provider value={value}>
      {children}
    </RewindComposerRestoreContext.Provider>
  );
}

export function useRewindComposerRestore(): RewindComposerRestoreContextValue | null {
  return useContext(RewindComposerRestoreContext);
}
