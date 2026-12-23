import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import Download from "lucide-react-native/icons/download";
import Monitor from "lucide-react-native/icons/monitor";
import { StyleSheet } from "react-native-unistyles";
import { DockerIcon } from "@/components/icons/docker-icon";
import { NpmIcon } from "@/components/icons/npm-icon";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "@/components/ui/external-link";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { isNative } from "@/constants/platform";
import { getAddHostCapabilities } from "@/hosts/add-host";
import { openExternalUrl } from "@/utils/open-external-url";
import { CommandBlock } from "./command-block";
import {
  DOWNLOAD_URL,
  INSTALL_METHODS,
  installSteps,
  type InstallMethod,
  type InstallStep,
} from "./model";

/** How to get Paseo running on a computer: one tab per way to install it. */
export function InstallGuide() {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<InstallMethod>("npm");
  const options = useMemo<SegmentedControlOption<InstallMethod>[]>(
    () => [
      { value: "npm", label: "npm", icon: NpmIcon, testID: "welcome-install-npm" },
      { value: "docker", label: "Docker", icon: DockerIcon, testID: "welcome-install-docker" },
      {
        value: "desktop",
        label: t("onboarding.install.desktop.label"),
        icon: MonitorIcon,
        testID: "welcome-install-desktop",
      },
    ],
    [t],
  );
  return (
    <View style={styles.guide}>
      <SegmentedControl
        options={options}
        value={selected}
        onValueChange={setSelected}
        fill="content"
        testID="welcome-install-methods"
      />
      <View style={styles.panels}>
        {INSTALL_METHODS.map((method, index) => (
          <InstallPanel key={method} method={method} index={index} active={method === selected} />
        ))}
      </View>
    </View>
  );
}

function MonitorIcon({ color, size }: { color: string; size: number }) {
  return <Monitor color={color} size={size} />;
}

/**
 * Every panel stays laid out on top of the others, so the guide is as tall as its tallest tab and
 * nothing below it moves when the user switches.
 */
function InstallPanel({
  method,
  index,
  active,
}: {
  method: InstallMethod;
  index: number;
  active: boolean;
}) {
  const steps = installSteps(method, {
    canScan: getAddHostCapabilities().scan,
    onPhone: isNative,
  });
  return (
    <View
      style={[styles.panel(index), !active && styles.panelHidden]}
      testID={`welcome-install-steps-${method}`}
      aria-hidden={!active}
      accessibilityElementsHidden={!active}
      importantForAccessibility={active ? "auto" : "no-hide-descendants"}
    >
      {steps.map((step, stepIndex) => (
        <Step
          key={step.textKey}
          step={step}
          number={stepIndex + 1}
          testID={`welcome-install-${method}-${stepIndex + 1}`}
        />
      ))}
    </View>
  );
}

function Step({ step, number, testID }: { step: InstallStep; number: number; testID: string }) {
  const { t } = useTranslation();
  const { detail } = step;
  const label = step.mentionsKey ? t(step.mentionsKey) : undefined;
  return (
    <View style={styles.step}>
      <Text style={styles.stepNumber}>{number}</Text>
      <View style={styles.stepBody}>
        <View style={styles.stepLine}>
          <Text style={styles.stepText}>{t(step.textKey, { label })}</Text>
          {detail?.kind === "guide" ? (
            <ExternalLink
              href={detail.href}
              label={t("onboarding.install.docker.guide")}
              testID={`${testID}-guide`}
            />
          ) : null}
        </View>
        {detail?.kind === "copy" ? (
          <CommandBlock text={detail.text} copies={detail.copies} testID={testID} />
        ) : null}
        {detail?.kind === "download" ? <DownloadButton /> : null}
      </View>
    </View>
  );
}

function DownloadButton() {
  const { t } = useTranslation();
  const open = useCallback(() => {
    void openExternalUrl(DOWNLOAD_URL);
  }, []);
  return (
    <Button
      variant="outline"
      leftIcon={Download}
      onPress={open}
      style={styles.download}
      accessibilityRole="link"
      testID="welcome-install-download"
    >
      {t("onboarding.install.desktop.download")}
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  guide: {
    gap: theme.spacing[6],
  },
  panels: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  // The panels are a row, each as wide as the guide, and each shifts back over the first one. A
  // negative margin would stack them too, but Yoga keeps its old width when the window resizes.
  panel: (index: number) => ({
    width: "100%",
    flexShrink: 0,
    left: `${index * -100}%`,
    gap: theme.spacing[4],
  }),
  panelHidden: {
    opacity: 0,
    pointerEvents: "none",
    // Takes the panel's buttons out of the tab order too.
    _web: { visibility: "hidden" },
  },
  step: {
    flexDirection: "row",
  },
  stepNumber: {
    width: theme.spacing[6],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.4,
  },
  stepBody: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[2],
  },
  stepLine: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: theme.spacing[3],
  },
  stepText: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.4,
  },
  download: {
    alignSelf: "flex-start",
  },
}));
