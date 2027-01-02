import type { ViewProps } from "react-native";

const EMPTY_ESCAPE_KEY_PROPS: ViewProps = {};

export function useEscapeKeyProps(_onClose: () => void): ViewProps {
  return EMPTY_ESCAPE_KEY_PROPS;
}
