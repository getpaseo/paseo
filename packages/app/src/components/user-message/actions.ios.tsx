import { Button, Host, Menu } from "@expo/ui/swift-ui";
import { disabled, frame, labelStyle } from "@expo/ui/swift-ui/modifiers";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRewindAgentMutation } from "@/components/rewind";
import { Alert } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  useRewindMenuItems,
  type RewindMenuItem,
} from "@/components/rewind/use-rewind-capabilities";
import { TOUCH_TARGET } from "@/components/ui/control-geometry";
import { useToast } from "@/contexts/toast-context";
import type { Theme } from "@/styles/theme";
import { writeMarkdownToRichClipboard } from "@/utils/rich-clipboard";
import { getDefaultMarkdownClipboardEnvironment } from "@/utils/rich-clipboard-default-environment";
import type { PromptActionsProps } from "./actions";

const ThemedHost = withUnistyles(Host);
const size = { width: TOUCH_TARGET, height: TOUCH_TARGET };
const menuStyle = [labelStyle("iconOnly"), frame(size)];
const hostTheme = (theme: Theme) => ({
  colorScheme: theme.colorScheme,
  seedColor: theme.colors.foregroundMuted,
});

// As on the other platforms, only subscribe to the rewind mutation while a rewind is open.
function ConfirmRewind({
  target,
  item,
  onClose,
}: {
  target: PromptActionsProps;
  item: RewindMenuItem;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { rewindAgent } = useRewindAgentMutation(target);
  const presented = useRef(false);
  useEffect(() => {
    if (presented.current) return;
    presented.current = true;
    Alert.alert(item.label, t("rewind.warning"), [
      { text: t("common.actions.cancel"), style: "cancel", onPress: onClose },
      {
        text: item.label,
        style: "destructive",
        onPress: () => {
          // The mutation presents errors and restores the composer.
          void rewindAgent({ mode: item.mode, rewoundText: target.message }).then(onClose, onClose);
        },
      },
    ]);
  }, [item, onClose, rewindAgent, t, target.message]);
  return null;
}

export function PromptActions(props: PromptActionsProps) {
  const { message, capabilities } = props;
  const [pending, setPending] = useState<RewindMenuItem | null>(null);
  const select = useCallback((item: RewindMenuItem) => () => setPending(item), []);
  const close = useCallback(() => setPending(null), []);
  const { t } = useTranslation();
  const toast = useToast();
  const items = useRewindMenuItems(capabilities);
  const hasText = message.trim().length > 0;

  const copy = useCallback(async () => {
    await writeMarkdownToRichClipboard(message, getDefaultMarkdownClipboardEnvironment());
    toast.show(t("message.actions.copied"));
  }, [message, toast, t]);

  if (!hasText && !items.length) return null;
  return (
    <>
      <ThemedHost uniProps={hostTheme} ignoreSafeArea="all" style={size}>
        <Menu label={t("sidebar.actions.moreActions")} systemImage="ellipsis" modifiers={menuStyle}>
          {hasText ? (
            <Button
              label={t("message.actions.copyMessage")}
              systemImage="doc.on.doc"
              onPress={copy}
            />
          ) : null}
          {items.map((item) => (
            <Button
              key={item.mode}
              testID={item.testID}
              label={item.label}
              role="destructive"
              systemImage="arrow.uturn.backward"
              modifiers={[disabled(Boolean(pending))]}
              onPress={select(item)}
            />
          ))}
        </Menu>
      </ThemedHost>
      {pending ? <ConfirmRewind target={props} item={pending} onClose={close} /> : null}
    </>
  );
}
