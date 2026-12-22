import React from "react";
import { TextInput } from "react-native";

const PasteInput = React.forwardRef(function GpuiPasteInput({ onPaste, ...props }, ref) {
  const handlePaste = React.useCallback(
    (event) => {
      if (!onPaste) {
        return;
      }
      const files = event?.nativeEvent?.files ?? [];
      onPaste(null, files);
    },
    [onPaste],
  );

  return React.createElement(TextInput, {
    ...props,
    ref,
    onPaste: onPaste ? handlePaste : undefined,
  });
});

export default PasteInput;
