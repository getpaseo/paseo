import { useContext } from "react";
import { MermaidColorsContext } from "./colors-context";
import { withUnistyles } from "react-native-unistyles";
import { fencedCodeStyles } from "../code-block";
import type { CodeFenceRenderer } from "../registry";
import { MermaidFenceHost } from "./host";

const ThemedHost = withUnistyles(MermaidFenceHost);
function StyledMermaid({
  code,
  phase,
}: {
  code: string;
  phase: import("../registry").CodeFencePhase;
}) {
  const options = useContext(MermaidColorsContext);
  return (
    <ThemedHost code={code} phase={phase} frame={options?.frame} uniProps={fencedCodeStyles} />
  );
}
export const mermaidCodeFenceRenderer: CodeFenceRenderer = {
  languages: ["mermaid"],
  priority: "builtin",
  render: ({ code, phase }) => <StyledMermaid code={code} phase={phase} />,
};
