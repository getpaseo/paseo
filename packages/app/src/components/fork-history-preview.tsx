import { memo, useCallback, useRef, useState } from "react";
import { ScrollView } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AssistantMessage, UserMessage } from "@/components/message";
import { ForkContinueMarker } from "@/components/fork-continue-marker";
import { UserMessageExpansionContext } from "@/components/user-message/expansion-context";
import { createUserMessageExpansion } from "@/components/user-message/expansion";
import type { StreamItem } from "@/types/stream";

export interface ForkHistoryPreviewProps {
  serverId: string;
  /** The fork draft's rows, from `buildForkPreviewStreamItems`. */
  items: readonly StreamItem[];
}

/**
 * The messages a fork into a new workspace starts with, shown above its composer as the created
 * agent's timeline will show them. Read-only: the agent they belong to does not exist yet.
 */
export const ForkHistoryPreview = memo(function ForkHistoryPreview({
  serverId,
  items,
}: ForkHistoryPreviewProps) {
  const scrollRef = useRef<ScrollView>(null);
  // `UserMessage` reads its collapsed/expanded state from this context, which the agent stream
  // provides per agent. The preview sits outside any agent stream, so it owns its own store.
  const [userMessageExpansion] = useState(createUserMessageExpansion);
  // The fork continues from the latest message, so the preview opens on it.
  const handleContentSizeChange = useCallback(() => {
    scrollRef.current?.scrollToEnd({ animated: false });
  }, []);
  if (items.length === 0) return null;

  return (
    <UserMessageExpansionContext.Provider value={userMessageExpansion}>
      <ScrollView
        ref={scrollRef}
        style={styles.scroll}
        contentContainerStyle={styles.content}
        onContentSizeChange={handleContentSizeChange}
        nestedScrollEnabled
        testID="fork-history-preview"
      >
        {items.map((item) => {
          if (item.kind === "user_message") {
            return (
              <UserMessage
                key={item.id}
                itemId={item.id}
                serverId={serverId}
                message={item.text}
                images={item.images}
                timestamp={item.timestamp.getTime()}
              />
            );
          }
          if (item.kind === "assistant_message") {
            return (
              <AssistantMessage
                key={item.id}
                occurrenceKey={`fork-preview:${item.id}`}
                message={item.text}
                timestamp={item.timestamp.getTime()}
                serverId={serverId}
                phase="complete"
              />
            );
          }
          if (item.kind === "provider_switch" && item.fork) {
            return (
              <ForkContinueMarker
                key={item.id}
                serverId={serverId}
                sourceAgentId={item.fork.sourceAgentId}
              />
            );
          }
          return null;
        })}
      </ScrollView>
    </UserMessageExpansionContext.Provider>
  );
});

const styles = StyleSheet.create((theme) => ({
  scroll: {
    width: "100%",
    maxHeight: 360,
    flexGrow: 0,
    marginTop: theme.spacing[4],
  },
  content: {
    paddingHorizontal: theme.spacing[4],
  },
}));
