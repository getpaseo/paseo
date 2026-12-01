import { useCallback, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Alert } from "@/components/ui/alert";
import { liveUpdateFollow } from "./native.android";
import { sameTarget, type FollowTarget } from "./model";

export function LiveUpdateMenuItem(target: FollowTarget) {
  const { t } = useTranslation();
  const snapshot = useSyncExternalStore(liveUpdateFollow.subscribe, liveUpdateFollow.getSnapshot);
  const following = sameTarget(snapshot.target, target);
  const pending = following && snapshot.pending;
  const select = useCallback(() => {
    if (following) void liveUpdateFollow.stop();
    else void liveUpdateFollow.start(target);
  }, [following, target]);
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
