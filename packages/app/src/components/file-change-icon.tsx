import type { ReactElement } from "react";
import { withUnistyles } from "react-native-unistyles";
import ArrowRightLeft from "lucide-react-native/icons/arrow-right-left";
import SquareDot from "lucide-react-native/icons/square-dot";
import SquareMinus from "lucide-react-native/icons/square-minus";
import SquarePlus from "lucide-react-native/icons/square-plus";
import { useTranslation } from "react-i18next";
import type { Theme } from "@/styles/theme";

const ThemedArrowRightLeft = withUnistyles(ArrowRightLeft);
const ThemedSquarePlus = withUnistyles(SquarePlus);
const ThemedSquareMinus = withUnistyles(SquareMinus);
const ThemedSquareDot = withUnistyles(SquareDot);

const successMapping = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const dangerMapping = (theme: Theme) => ({ color: theme.colors.statusDanger });
const warningMapping = (theme: Theme) => ({ color: theme.colors.statusWarning });

const ICON_SIZE = 14;

/**
 * The file's change kind, shown beside its diff stat.
 *
 * The square variants form one aligned visual family for added, deleted, and modified files.
 */
export function FileChangeIcon({
  change,
}: {
  change: "added" | "deleted" | "renamed" | "modified";
}): ReactElement {
  const { t } = useTranslation();

  if (change === "added") {
    return (
      <ThemedSquarePlus
        size={ICON_SIZE}
        uniProps={successMapping}
        accessibilityLabel={t("workspace.git.diff.newFile")}
      />
    );
  }

  if (change === "deleted") {
    return (
      <ThemedSquareMinus
        size={ICON_SIZE}
        uniProps={dangerMapping}
        accessibilityLabel={t("workspace.git.diff.deletedFile")}
      />
    );
  }

  if (change === "renamed") {
    return (
      <ThemedArrowRightLeft
        size={ICON_SIZE}
        uniProps={warningMapping}
        accessibilityLabel={t("workspace.git.diff.renamedFile")}
      />
    );
  }

  return (
    <ThemedSquareDot
      size={ICON_SIZE}
      uniProps={warningMapping}
      accessibilityLabel={t("workspace.git.diff.modifiedFile")}
    />
  );
}
