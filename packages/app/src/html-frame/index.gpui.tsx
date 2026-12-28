import { forwardRef, useImperativeHandle } from "react";
import { Text, View } from "react-native";
import type { HtmlFrameHandle, HtmlFrameProps } from "./types";

// GPUI has no web engine to host the sandboxed page, so plugins get a placeholder and messages
// posted to it are dropped.
export const HtmlFrame = forwardRef<HtmlFrameHandle, HtmlFrameProps>(
  function HtmlFrame(props, ref) {
    useImperativeHandle(ref, () => ({ postMessage: () => {} }), []);
    return (
      <View testID={props.testID}>
        <Text>Plugin HTML frames are not available in the GPUI build yet.</Text>
      </View>
    );
  },
);
