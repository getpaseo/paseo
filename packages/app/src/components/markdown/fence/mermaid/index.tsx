import { withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import type { CodeFenceRenderer } from "../registry";
import { MermaidFenceHost } from "./host";

const ThemedHost = withUnistyles(MermaidFenceHost);
const styles = (theme: Theme) => ({
  inheritedStyles: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
  },
  textStyle: { backgroundColor: theme.colors.surface2, padding: 12, borderRadius: 8 },
});

export const mermaidCodeFenceRenderer: CodeFenceRenderer = {
  languages: ["mermaid"],
  priority: "builtin",
  render: ({ code, phase }) => <ThemedHost code={code} phase={phase} uniProps={styles} />,
};
