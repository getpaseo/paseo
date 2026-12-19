import { useCallback, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import Check from "lucide-react-native/icons/check";
import Copy from "lucide-react-native/icons/copy";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { copyToClipboard } from "@/utils/copy-to-clipboard";

const COPIED_RESET_MS = 2000;

/** A read-only mono field holding a link, with a Copy button that confirms in place. */
export function CopyableLink({ value, testID }: { value: string; testID?: string }) {
  const { t } = useTranslation();
  const inputRef = useRef<EditingTextInputHandle>(null);
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => inputRef.current?.replaceText(value), [value]);

  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    [],
  );

  const handleCopy = useCallback(() => {
    void (async () => {
      await copyToClipboard(value);
      setCopied(true);
      if (resetTimer.current) clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
    })();
  }, [value]);

  return (
    <View style={styles.row}>
      <FormTextInput
        ref={inputRef}
        frameStyle={styles.frame}
        inputStyle={styles.input}
        initialValue={value}
        readOnly
        monospace
        selectTextOnFocus
        accessibilityLabel={t("pairing.link.label")}
        testID={testID ? `${testID}-input` : undefined}
      />
      <Button
        variant="outline"
        leftIcon={copied ? Check : Copy}
        onPress={handleCopy}
        testID={testID ? `${testID}-copy` : undefined}
      >
        {copied ? t("pairing.device.copied") : t("pairing.device.copy")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  frame: {
    flex: 1,
    minWidth: 0,
  },
  input: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
