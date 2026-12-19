import { useCallback, useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProfile } from "@getpaseo/client";
import { Button } from "@/components/ui/button";
import { useHostFeature } from "@/runtime/host-features";
import { useToast } from "@/contexts/toast-context";
import { toErrorMessage } from "@/utils/error-messages";
import { exportBotText } from "../internal/bot-file-transfer";
import { botExportFilename, serializeBotFile } from "../internal/bot-workshop";
import { BotContextPreviewModal } from "./bot-context-preview-modal";
import { BotRevisionsModal } from "./bot-revisions-modal";
import { BotMemoryModal } from "./bot-memory-modal";
import { BotTriggersModal } from "./bot-triggers-modal";
import { BotImportModal } from "./bot-import-modal";
import { useAgentProfiles } from "../internal/use-agent-profiles";
import { useRouter } from "expo-router";
import { buildSchedulesRoute } from "@/utils/host-routes";

type WorkshopModal = "context" | "revisions" | "memory" | "triggers" | "import";

const noopRestore = () => undefined;

export function BotWorkshopActions({
  serverId,
  bot,
  projectId,
  projectPath,
  onRestored,
}: {
  serverId: string;
  bot: AgentProfile;
  projectId?: string;
  projectPath?: string;
  onRestored?: (bot: AgentProfile) => void | Promise<void>;
}): ReactElement | null {
  const { t } = useTranslation();
  const toast = useToast();
  const supported = useHostFeature(serverId, "botEnhancements");
  const { profiles, mutateProfiles } = useAgentProfiles(serverId);
  const router = useRouter();
  const [modal, setModal] = useState<WorkshopModal | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const exportBot = useCallback(async () => {
    setExporting(true);
    setExportError(null);
    try {
      await exportBotText(botExportFilename(bot), serializeBotFile(bot));
      toast.show(t("botEnhancements.workshop.exportSuccess"), { variant: "success" });
    } catch (error) {
      setExportError(toErrorMessage(error));
    } finally {
      setExporting(false);
    }
  }, [bot, t, toast]);
  const handleExport = useCallback(() => void exportBot(), [exportBot]);
  const closeModal = useCallback(() => setModal(null), []);
  const openContext = useCallback(() => setModal("context"), []);
  const openRevisions = useCallback(() => setModal("revisions"), []);
  const openMemory = useCallback(() => setModal("memory"), []);
  const openTriggers = useCallback(() => setModal("triggers"), []);
  const openImport = useCallback(() => setModal("import"), []);
  const handleSchedule = useCallback(
    (scheduledBot: AgentProfile) => {
      setModal(null);
      router.push(buildSchedulesRoute({ serverId, botId: scheduledBot.id }));
    },
    [router, serverId],
  );
  const handleImport = useCallback(
    async (imported: AgentProfile) => {
      await mutateProfiles((current) => [
        ...current.filter((profile) => profile.id !== imported.id),
        imported,
      ]);
    },
    [mutateProfiles],
  );
  const restored = onRestored ?? noopRestore;
  const existingBots = profiles ?? [];

  if (!supported) return null;
  return (
    <View style={styles.container}>
      <View style={styles.actions}>
        <Button variant="outline" size="sm" onPress={openContext}>
          {t("botEnhancements.workshop.preview")}
        </Button>
        <Button variant="outline" size="sm" onPress={openRevisions}>
          {t("botEnhancements.workshop.revisions")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          loading={exporting}
          onPress={handleExport}
          testID="bot-export"
        >
          {t("botEnhancements.workshop.export")}
        </Button>
        <Button variant="outline" size="sm" onPress={openMemory}>
          {t("botEnhancements.memory.title")}
        </Button>
        <Button variant="outline" size="sm" onPress={openTriggers}>
          {t("botEnhancements.triggers.title")}
        </Button>
        <Button variant="outline" size="sm" onPress={openImport}>
          {t("botEnhancements.workshop.import")}
        </Button>
      </View>
      {exportError ? <Text style={styles.error}>{exportError}</Text> : null}
      {modal === "context" ? (
        <BotContextPreviewModal
          serverId={serverId}
          visible
          bot={bot}
          projectId={projectId}
          projectPath={projectPath}
          onClose={closeModal}
        />
      ) : null}
      {modal === "revisions" ? (
        <BotRevisionsModal
          serverId={serverId}
          visible
          bot={bot}
          onClose={closeModal}
          onRestored={restored}
        />
      ) : null}
      {modal === "memory" ? (
        <BotMemoryModal
          serverId={serverId}
          visible
          botId={bot.id}
          botName={bot.name}
          projectId={projectId}
          onClose={closeModal}
        />
      ) : null}
      {modal === "triggers" ? (
        <BotTriggersModal
          serverId={serverId}
          visible
          bot={bot}
          projectId={projectId}
          onClose={closeModal}
          onSchedule={handleSchedule}
        />
      ) : null}
      {modal === "import" ? (
        <BotImportModal
          visible
          existingBots={existingBots}
          onClose={closeModal}
          onImport={handleImport}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { gap: theme.spacing[2] },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));
