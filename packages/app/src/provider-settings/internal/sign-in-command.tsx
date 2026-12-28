import Copy from "lucide-react-native/icons/copy";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { useToast } from "@/contexts/toast-api-context";
import { copyToClipboard } from "@/utils/copy-to-clipboard";

/** The command that signs this instance in, run by the user in a terminal on the host. */
export function SignInCommand({ command }: { command: string }) {
  const { t } = useTranslation();
  const toast = useToast();
  const copy = useCallback(() => {
    void copyToClipboard(command).then(() =>
      toast.copied(t("settings.providers.instance.command")),
    );
  }, [command, t, toast]);
  const copyButton = useMemo(
    () => (
      <Button
        variant="ghost"
        leftIcon={Copy}
        onPress={copy}
        accessibilityLabel={t("settings.providers.instance.copySignInCommand")}
      >
        {t("common.actions.copy")}
      </Button>
    ),
    [copy, t],
  );
  return (
    <SettingsSection title={t("settings.providers.instance.signInTitle")} trailing={copyButton}>
      {/* The whole line stays on screen: the program it runs comes last. */}
      <ScrollableCodeSurface horizontal={false} testID="provider-sign-in-command">
        {command}
      </ScrollableCodeSurface>
    </SettingsSection>
  );
}
