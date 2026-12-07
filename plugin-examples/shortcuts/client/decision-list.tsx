import type { PluginTheme } from "@getpaseo/plugin";
import { useActionHandler, useActionScope } from "@getpaseo/plugin/client";
import { useCallback, useMemo, useState } from "react";
import {
  Pressable,
  type StyleProp,
  Text,
  type TextStyle,
  View,
  type ViewStyle,
} from "react-native";
import type { Decision } from "./decisions";

interface DecisionListProps {
  title: string;
  decisions: Decision[];
  /** Shows only the decisions whose title contains it. */
  query?: string;
  /** Only the active list answers J and K. */
  active: boolean;
  onActivate?(): void;
  theme: PluginTheme;
}

export function DecisionList({
  title,
  decisions,
  query = "",
  active,
  onActivate,
  theme,
}: DecisionListProps) {
  const [selectedId, setSelectedId] = useState(decisions[0]?.id ?? null);
  const scope = useActionScope("list", { active });
  const shown = decisions.filter((decision) =>
    decision.title.toLowerCase().includes(query.toLowerCase()),
  );

  function move(step: number) {
    const index = shown.findIndex((decision) => decision.id === selectedId);
    const next = shown[Math.min(Math.max(index + step, 0), shown.length - 1)];
    if (next) setSelectedId(next.id);
  }
  useActionHandler("decision.next", () => move(1), { scope });
  useActionHandler("decision.previous", () => move(-1), { scope });

  const select = useCallback(
    (id: string) => {
      setSelectedId(id);
      onActivate?.();
    },
    [onActivate],
  );

  const selected = decisions.find((decision) => decision.id === selectedId);
  const styles = useMemo(
    () => ({
      list: {
        gap: 4,
        padding: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
      },
      title: { color: theme.colors.foregroundMuted, fontSize: 12 },
      row: { padding: 6, borderRadius: 6 },
      selectedRow: { padding: 6, borderRadius: 6, backgroundColor: theme.colors.surface2 },
      text: { color: theme.colors.foreground },
    }),
    [active, theme],
  );

  return (
    <View style={styles.list}>
      <Pressable accessibilityRole="button" onPress={onActivate} disabled={!onActivate}>
        <Text style={styles.title}>{active ? `${title} (active)` : title}</Text>
      </Pressable>
      {shown.map((decision) => (
        <DecisionRow
          key={decision.id}
          decision={decision}
          style={decision.id === selectedId ? styles.selectedRow : styles.row}
          textStyle={styles.text}
          onSelect={select}
        />
      ))}
      <Text style={styles.title}>{`${title} selection: ${selected?.title ?? "none"}`}</Text>
    </View>
  );
}

interface DecisionRowProps {
  decision: Decision;
  style: StyleProp<ViewStyle>;
  textStyle: StyleProp<TextStyle>;
  onSelect(id: string): void;
}

function DecisionRow({ decision, style, textStyle, onSelect }: DecisionRowProps) {
  const press = useCallback(() => onSelect(decision.id), [decision.id, onSelect]);
  return (
    <Pressable accessibilityRole="button" style={style} onPress={press}>
      <Text style={textStyle}>{decision.title}</Text>
    </Pressable>
  );
}
