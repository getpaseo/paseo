import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { DecisionList } from "./decision-list";
import { DONE_DECISIONS, OPEN_DECISIONS } from "./decisions";

type ListName = "open" | "done";

export function Inbox({ theme, layout }: PluginScreenProps) {
  const [query, setQuery] = useState("");
  const [activeList, setActiveList] = useState<ListName>("open");
  const [helpOpen, setHelpOpen] = useState(false);
  const activateOpen = useCallback(() => setActiveList("open"), []);
  const activateDone = useCallback(() => setActiveList("done"), []);
  const openHelp = useCallback(() => setHelpOpen(true), []);
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        gap: 12,
        padding: layout.compact ? 16 : 24,
        backgroundColor: theme.colors.surface0,
      },
      search: {
        padding: 8,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        color: theme.colors.foreground,
      },
      lists: { flexDirection: layout.compact ? ("column" as const) : ("row" as const), gap: 12 },
      list: { flex: 1 },
      text: { color: theme.colors.foreground },
    }),
    [layout.compact, theme],
  );

  return (
    <View style={styles.screen}>
      <TextInput
        accessibilityLabel="Search decisions"
        placeholder="Search decisions"
        placeholderTextColor={theme.colors.foregroundMuted}
        value={query}
        onChangeText={setQuery}
        style={styles.search}
      />
      <View style={styles.lists}>
        <View style={styles.list}>
          <DecisionList
            title="Open"
            decisions={OPEN_DECISIONS}
            query={query}
            active={activeList === "open"}
            onActivate={activateOpen}
            theme={theme}
          />
        </View>
        <View style={styles.list}>
          <DecisionList
            title="Done"
            decisions={DONE_DECISIONS}
            query={query}
            active={activeList === "done"}
            onActivate={activateDone}
            theme={theme}
          />
        </View>
      </View>
      <Pressable accessibilityRole="button" onPress={openHelp}>
        <Text style={styles.text}>How to decide</Text>
      </Pressable>
      <Modal title="How to decide" open={helpOpen} onOpenChange={setHelpOpen}>
        <Modal.Content>
          <Text style={styles.text}>Press J and K to move through the active list.</Text>
        </Modal.Content>
      </Modal>
    </View>
  );
}
