/* oxlint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-object-as-prop -- Minimal Markdown find native regression scene. */
import React, { useState } from "react";
import { AppRegistry, Pressable, ScrollView, Text, View } from "react-native";
import { EnrichedMarkdownText } from "react-native-enriched-markdown";

const LIGHT = {
  paragraph: { fontSize: 13, lineHeight: 18, color: "#111827", marginBottom: 4 },
  strong: { fontWeight: "700" },
  code: { fontFamily: "monospace", color: "#0f172a", backgroundColor: "#e2e8f0" },
  codeBlock: {
    fontFamily: "monospace",
    fontSize: 12,
    lineHeight: 16,
    color: "#111827",
    backgroundColor: "#f1f5f9",
    padding: 6,
    syntaxColors: { comment: "#9ca3af" },
  },
  table: {
    fontSize: 12,
    lineHeight: 16,
    color: "#111827",
    headerTextColor: "#111827",
    headerBackgroundColor: "#dbeafe",
    rowEvenBackgroundColor: "#ffffff",
    rowOddBackgroundColor: "#f8fafc",
    borderColor: "#94a3b8",
    borderWidth: 1,
    cellPaddingHorizontal: 6,
    cellPaddingVertical: 3,
  },
};

const DARK = {
  ...LIGHT,
  paragraph: { ...LIGHT.paragraph, color: "#e5e7eb" },
  codeBlock: {
    ...LIGHT.codeBlock,
    color: "#e5e7eb",
    backgroundColor: "#1f2937",
    syntaxColors: { comment: "#6b7280" },
  },
};

const THEMED = { ...LIGHT, findMatch: { color: "#ffffff", backgroundColor: "#7c3aed" } };

const CLEAR_FILL = { ...LIGHT, findMatch: { color: "#dc2626", backgroundColor: "transparent" } };

const COMMENT = "```ts\n// muted needle comment\n```";

const COLUMNS = Array.from({ length: 14 }, (_, index) => index);
const WIDE_TABLE = [
  `| ${COLUMNS.map((column) => `head${column}`).join(" | ")} |`,
  `| ${COLUMNS.map(() => "---").join(" | ")} |`,
  `| ${COLUMNS.map((column) => (column === 11 ? "needle" : `cell${column}`)).join(" | ")} |`,
].join("\n");

const WIDE_CODE = `\`\`\`\nshort\n${"wide ".repeat(40)}needle ${"tail ".repeat(10)}\n\`\`\``;

const WRAPPED_CODE = `\`\`\`\n${"wide ".repeat(40)}needle\nsecond line\n\`\`\``;

function FindCase({
  id,
  markdown,
  query,
  dark = false,
  markdownStyle = dark ? DARK : LIGHT,
  initialActive = 0,
}) {
  const [active, setActive] = useState(initialActive);
  const [searching, setSearching] = useState(true);
  const [report, setReport] = useState({ events: 0 });
  return (
    <View testID={id} style={{ width: 360, backgroundColor: dark ? "#111827" : "#ffffff" }}>
      <EnrichedMarkdownText
        testID={`${id}-md`}
        flavor="github"
        markdown={markdown}
        markdownStyle={markdownStyle}
        allowTrailingMargin={false}
        findQuery={searching ? query : ""}
        findActiveIndex={active}
        onFindResult={(result) =>
          setReport((previous) => ({ events: previous.events + 1, ...result }))
        }
      />
      <View style={{ flexDirection: "row", gap: 8, backgroundColor: "#ffffff" }}>
        <Pressable testID={`${id}-next`} onPress={() => setActive((value) => value + 1)}>
          <Text style={{ fontSize: 11 }}>next</Text>
        </Pressable>
        <Pressable testID={`${id}-toggle`} onPress={() => setSearching((value) => !value)}>
          <Text style={{ fontSize: 11 }}>toggle</Text>
        </Pressable>
      </View>
      <Text testID={`${id}-report`} style={{ fontSize: 10, backgroundColor: "#ffffff" }}>
        {JSON.stringify(report)}
      </Text>
    </View>
  );
}

function MarkdownFindRegression() {
  return (
    <View
      style={{ flex: 1, flexDirection: "row", gap: 12, padding: 8, backgroundColor: "#ffffff" }}
    >
      <View style={{ gap: 8 }}>
        <FindCase
          id="prose"
          markdown={"Say **hello** to `the hello chip` now.\n\nAnd hello again."}
          query="the hello"
        />
        <FindCase id="words" markdown={"Say **hello** to `hello`.\n\nhello again."} query="hello" />
        <FindCase
          id="hard-break"
          markdown={"ends with needle\\\nsecond line"}
          query="needle second"
        />
        <FindCase id="unset" markdown="needle and needle" query="needle" initialActive={-1} />
        <FindCase id="themed" markdown="a themed needle" query="needle" markdownStyle={THEMED} />
        <FindCase id="wrapped-code" markdown={WRAPPED_CODE} query="needle second" />
      </View>
      <View style={{ gap: 8 }}>
        <FindCase id="comment-light" markdown={COMMENT} query="needle comment" />
        <FindCase id="comment-dark" markdown={COMMENT} query="needle comment" dark />
        <FindCase
          id="clear-fill"
          markdown="a plain needle"
          query="needle"
          markdownStyle={CLEAR_FILL}
        />
        <FindCase id="wide-code" markdown={WIDE_CODE} query="needle" />
        <FindCase id="wide-table" markdown={WIDE_TABLE} query="needle" />
      </View>
      <ScrollView testID="scroller" style={{ width: 380, height: 160, flexGrow: 0 }}>
        <View style={{ height: 1200 }} />
        <FindCase id="offscreen" markdown="a needle far below the fold" query="needle" />
      </ScrollView>
    </View>
  );
}

AppRegistry.registerComponent("Paseo", () => MarkdownFindRegression);
