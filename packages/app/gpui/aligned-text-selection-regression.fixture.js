/* oxlint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-object-as-prop -- Minimal aligned Markdown table selection native regression scene. */
import React, { useState } from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { EnrichedMarkdownText } from "react-native-enriched-markdown";

const TABLE_MARKDOWN = [
  "| Item | Align | USD |",
  "| :--- | :---: | ---: |",
  "| Half ribs promo | Center Word | $5.27 |",
  "| Sausage platter | Middle | $3.33 |",
  "| Guide row | Alpha Beta | [Docs](https://example.com/price) |",
].join("\n");

const MARKDOWN_STYLE = {
  paragraph: {
    fontSize: 16,
    lineHeight: 22,
    color: "#111827",
    marginBottom: 0,
  },
  link: {
    color: "#2563eb",
    underline: true,
  },
  table: {
    fontSize: 16,
    lineHeight: 22,
    color: "#111827",
    headerTextColor: "#111827",
    headerBackgroundColor: "#dbeafe",
    rowEvenBackgroundColor: "#ffffff",
    rowOddBackgroundColor: "#ffffff",
    borderColor: "#94a3b8",
    borderWidth: 1,
    cellPaddingHorizontal: 12,
    cellPaddingVertical: 10,
  },
};

function AlignedTextSelectionRegression() {
  const [pressedLink, setPressedLink] = useState("none");

  return (
    <View style={{ flex: 1, padding: 16, gap: 12, backgroundColor: "#ffffff" }}>
      <View style={{ width: 900, backgroundColor: "#ffffff" }}>
        <EnrichedMarkdownText
          testID="aligned-table-md"
          flavor="github"
          markdown={TABLE_MARKDOWN}
          markdownStyle={MARKDOWN_STYLE}
          selectionColor="#ff00ff"
          allowTrailingMargin={false}
          onLinkPress={(event) => setPressedLink(event?.url ?? "missing")}
        />
      </View>
      <View style={{ flexDirection: "row", gap: 12, alignItems: "center" }}>
        <Pressable testID="clear-outside" onPress={() => {}}>
          <Text style={{ fontSize: 12, color: "#111827" }}>outside</Text>
        </Pressable>
        <Text testID="pressed-link" style={{ fontSize: 12, color: "#111827" }}>
          {pressedLink}
        </Text>
      </View>
    </View>
  );
}

AppRegistry.registerComponent("Paseo", () => AlignedTextSelectionRegression);
