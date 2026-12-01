import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { StyleSheet, Text, View } from "react-native";

export default function contribute(client: PluginClientContext) {
  return client.addWorkspacePanel({
    id: "wide",
    title: "Wide",
    icon: "Table",
    Component: () => (
      <View style={styles.panel}>
        <ScrollView horizontal style={styles.scroll}>
          <View style={styles.content}>
            <Text>Swipe horizontally across this text.</Text>
            <Text>End of wide content</Text>
          </View>
        </ScrollView>
        <Text>Outside the scroller</Text>
      </View>
    ),
  });
}

const styles = StyleSheet.create({
  panel: { flex: 1 },
  scroll: { flexGrow: 0 },
  content: {
    width: 1200,
    padding: 16,
    flexDirection: "row",
    justifyContent: "space-between",
  },
});
