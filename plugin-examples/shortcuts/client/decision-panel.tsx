import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useActionHandler, useActionScope } from "@getpaseo/plugin/client";
import { Shortcut } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { findDecision } from "./decisions";

export const decisionParams = z.object({ decision: z.string() });

type DecisionPanelProps = PluginWorkspacePanelProps<z.output<typeof decisionParams>>;

export function DecisionPanel({ theme, params, tab }: DecisionPanelProps) {
  const title = findDecision(params.decision)?.title ?? params.decision;
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => {
    tab.setTitle(title);
  }, [tab, title]);

  // Mod+Enter reaches this panel only while its pane is focused.
  useActionScope("decision");
  const submit = useCallback(() => setSubmitted(true), []);
  useActionHandler("decision.submit", submit, { enabled: !submitted });

  const styles = useMemo(
    () => ({
      panel: { flex: 1, gap: 12, padding: 16, backgroundColor: theme.colors.surface0 },
      row: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      text: { color: theme.colors.foreground },
    }),
    [theme],
  );
  return (
    <View style={styles.panel}>
      <Text style={styles.text}>{title}</Text>
      <Text style={styles.text}>{submitted ? `Submitted: ${title}` : "Not submitted"}</Text>
      <Pressable
        accessibilityRole="button"
        disabled={submitted}
        style={styles.row}
        onPress={submit}
      >
        <Text style={styles.text}>Submit decision</Text>
        <Shortcut action="decision.submit" />
      </Pressable>
    </View>
  );
}
