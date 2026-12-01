import { useCallback, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenuItem, useDropdownMenuClose } from "@/components/ui/dropdown-menu";
import { Alert } from "@/components/ui/alert";
import { liveUpdateFollow } from "./native.android";
import { sameTarget, type FollowTarget } from "./model";

export function LiveUpdateMenuItem({
  onComplete,
  ...target
}: FollowTarget & { onComplete?: () => void }) {
  const { t } = useTranslation();
  const closeMenu = useDropdownMenuClose();
  const snapshot = useSyncExternalStore(liveUpdateFollow.subscribe, liveUpdateFollow.getSnapshot);
  const following = sameTarget(snapshot.target, target);
  const pending = following && snapshot.pending;
  const select = useCallback(async () => {
    if (following) await liveUpdateFollow.stop();
    else await liveUpdateFollow.start(target);
    if (!liveUpdateFollow.getSnapshot().error) {
      closeMenu();
      onComplete?.();
    }
  }, [following, target, closeMenu, onComplete]);
  return (
    <>
      <DropdownMenuItem
        onSelect={select}
        closeOnSelect={false}
        disabled={snapshot.pending}
        status={pending ? "pending" : "idle"}
        description={t("liveUpdates.hint")}
        testID={`follow-task-${target.agentId}`}
      >
        {following ? t("liveUpdates.stop") : t("liveUpdates.follow")}
      </DropdownMenuItem>
      {snapshot.error ? <Alert variant="error" description={snapshot.error} /> : null}
    </>
  );
}
