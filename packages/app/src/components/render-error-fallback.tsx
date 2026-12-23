import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

interface RenderErrorFallbackProps {
  title: string;
  error: string;
  onRetry: () => void;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  retryTestID?: string;
}

/** Shared retryable error state inside a RenderErrorBoundary surface. */
export function RenderErrorFallback({
  title,
  error,
  onRetry,
  children,
  style,
  testID,
  retryTestID,
}: RenderErrorFallbackProps) {
  const { t } = useTranslation();
  return (
    <View style={style} testID={testID}>
      <Alert variant="error" title={title} description={error}>
        <Button variant="outline" size="sm" onPress={onRetry} testID={retryTestID}>
          {t("common.actions.retry")}
        </Button>
        {children}
      </Alert>
    </View>
  );
}
