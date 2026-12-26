import { createContext, useContext, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

const NestedCardsContext = createContext(false);

/** Whether a settings card sits inside another card, which then draws the frame for both. */
export function useIsNestedCard(): boolean {
  return useContext(NestedCardsContext);
}

/** What a card is about, inside its top edge: a name, and optionally something at the end. */
export function SettingsCardHeader({ children }: { children: ReactNode }) {
  return <View style={styles.header}>{children}</View>;
}

/**
 * Settings blocks under a `SettingsCardHeader`. Their cards become plain rows of the card around
 * them, and anything else gets that card's inset.
 */
export function NestedSettingsCards({ children }: { children: ReactNode }) {
  return (
    <NestedCardsContext.Provider value>
      <View style={styles.body}>{children}</View>
    </NestedCardsContext.Provider>
  );
}

/** A surface of its own, such as a modal opened from inside a card: cards there draw frames again. */
export function SeparateSettingsCards({ children }: { children: ReactNode }) {
  return <NestedCardsContext.Provider value={false}>{children}</NestedCardsContext.Provider>;
}

const styles = StyleSheet.create((theme) => ({
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[3],
    paddingBottom: theme.spacing[1],
  },
  body: { paddingHorizontal: theme.spacing[4], paddingBottom: theme.spacing[3] },
}));
