import { useEffect, useState } from "react";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";

/**
 * The software keyboard's height once it has finished moving, or 0 while it is hidden.
 *
 * Views that ride the keyboard, like the composer, reach their final place only when the keyboard
 * settles. Measure against them after this value changes, not when the keyboard starts to move.
 */
export function useSettledKeyboardHeight(): number {
  const [height, setHeight] = useState(readSettledHeight);
  useEffect(() => {
    const subscriptions = [
      KeyboardEvents.addListener("keyboardDidShow", (event) => setHeight(event.height)),
      KeyboardEvents.addListener("keyboardDidHide", () => setHeight(0)),
    ];
    setHeight(readSettledHeight());
    return () => {
      for (const subscription of subscriptions) subscription.remove();
    };
  }, []);
  return height;
}

function readSettledHeight(): number {
  return KeyboardController.isVisible() ? KeyboardController.state().height : 0;
}
