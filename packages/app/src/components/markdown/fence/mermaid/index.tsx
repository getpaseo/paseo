import { withUnistyles } from "react-native-unistyles";
import { fencedCodeStyles } from "../code-block";
import type { CodeFenceRenderer } from "../registry";
import { MermaidFenceHost } from "./host";

const ThemedHost = withUnistyles(MermaidFenceHost);
export const mermaidCodeFenceRenderer: CodeFenceRenderer = {
  languages: ["mermaid"],
  priority: "builtin",
  render: ({ code, phase }) => <ThemedHost code={code} phase={phase} uniProps={fencedCodeStyles} />,
};
