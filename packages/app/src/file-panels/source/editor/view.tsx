import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { FileEditorViewProps } from "./contract";

export function FileEditorView(_props: FileEditorViewProps) {
  return (
    <View style={styles.container}>
      <Text style={styles.text}>Source editing is available on web and desktop.</Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, alignItems: "center", justifyContent: "center" },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
}));
