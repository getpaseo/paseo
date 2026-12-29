import { describe, expect, it, vi } from "vitest";
import { createGpuiEscapeKeyProps, type GpuiKeyDownEvent } from "./escape-key.gpui";

describe("useEscapeKeyProps (GPUI)", () => {
  it("closes on Escape and stops propagation when not composing", () => {
    const onClose = vi.fn();
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    const props = createGpuiEscapeKeyProps(onClose) as {
      onKeyDown: (event: GpuiKeyDownEvent) => void;
    };

    props.onKeyDown({
      nativeEvent: { key: "Enter" },
      preventDefault,
      stopPropagation,
    });
    expect(onClose).not.toHaveBeenCalled();

    props.onKeyDown({
      nativeEvent: { key: "Escape", isComposing: true },
      preventDefault,
      stopPropagation,
    });
    expect(onClose).not.toHaveBeenCalled();

    props.onKeyDown({
      nativeEvent: { key: "Escape" },
      preventDefault,
      stopPropagation,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
