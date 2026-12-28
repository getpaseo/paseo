import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ActionToast } from "@/components/ui/action-toast";
import { useToast } from "@/contexts/toast-context";
import { GitOperationError } from "@/git/actions-store";
import { useGitErrorLogStore } from "./log-store";

/** Long enough to read the message and reach for the log. */
const LOG_TOAST_DURATION_MS = 10_000;

interface LogToastProps {
  message: string;
  output: string;
  onViewLog: (output: string) => void;
}

function LogToast({ message, output, onViewLog }: LogToastProps) {
  const { t } = useTranslation();
  const handleViewLog = useCallback(() => onViewLog(output), [onViewLog, output]);
  return (
    <ActionToast
      message={message}
      actionLabel={t("workspace.git.actions.log.view")}
      actionTestID="git-error-toast-view-log"
      onAction={handleViewLog}
    />
  );
}

/**
 * One sentence for the toast. The host words the failures it recognizes; any other arrives as the
 * command and everything it printed, which is the log's to show.
 */
function headlineFor(message: string, fallback: string): string {
  return message.includes("\n") ? fallback : message;
}

/** Toasts a failed Git action, with View Log when Git printed something. */
export function useGitErrorToast(): (error: unknown, fallback: string) => void {
  const toast = useToast();
  const openLog = useGitErrorLogStore((state) => state.open);
  const dismissRef = useRef<(() => void) | null>(null);
  const viewLog = useCallback(
    (output: string) => {
      dismissRef.current?.();
      openLog(output);
    },
    [openLog],
  );

  return useCallback(
    (error: unknown, fallback: string) => {
      const message = error instanceof Error ? error.message : fallback;
      const output = error instanceof GitOperationError ? error.output?.trimEnd() : undefined;
      if (!output) {
        toast.error(message);
        return;
      }
      dismissRef.current = toast.show(
        <LogToast message={headlineFor(message, fallback)} output={output} onViewLog={viewLog} />,
        { variant: "error", layout: "action", durationMs: LOG_TOAST_DURATION_MS },
      );
    },
    [toast, viewLog],
  );
}
