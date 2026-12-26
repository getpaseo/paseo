/** Props of a plain view as they reach the renderer: styles flattened, colors resolved to ints. */
export type NativeProps = Readonly<Record<string, unknown>>;

type Reason = (value: unknown, props: NativeProps) => boolean;

const isSet: Reason = Boolean;
const isNonEmpty: Reason = (value) => (Array.isArray(value) ? value.length > 0 : isSet(value, {}));
const isPaintedColor: Reason = (value) => typeof value !== "number" || value >>> 24 !== 0;
const isNot =
  (plain: unknown): Reason =>
  (value) =>
    value !== plain;

/**
 * What makes React Native 0.86 put an Android view behind a `View` instead of drawing its children
 * straight into its parent, from `ViewShadowNode::initialize` and the Android
 * `HostPlatformViewTraitsInitializer`. A transform counts even when it is the identity.
 */
const REASONS: Readonly<Record<string, Reason>> = {
  accessibilityElementsHidden: isSet,
  accessibilityViewIsModal: isSet,
  accessible: isSet,
  backgroundColor: isPaintedColor,
  boxShadow: isNonEmpty,
  collapsable: (value) => value === false,
  cursor: isNot("auto"),
  display: (value) => value === "none",
  elevation: isSet,
  experimental_accessibilityOrder: isNonEmpty,
  experimental_backgroundImage: isNonEmpty,
  filter: isNonEmpty,
  focusable: isSet,
  hasTVPreferredFocus: isSet,
  importantForAccessibility: isNot("auto"),
  isolation: (value) => value === "isolate",
  mixBlendMode: isNot("normal"),
  nativeBackgroundAndroid: isSet,
  nativeForegroundAndroid: isSet,
  nativeID: isNonEmpty,
  needsOffscreenAlphaCompositing: isSet,
  opacity: isNot(1),
  outlineWidth: isSet,
  overflow: isNot("visible"),
  pointerEvents: (value) => value === "none" || value === "box-only",
  removeClippedSubviews: isSet,
  renderToHardwareTextureAndroid: isSet,
  screenReaderFocusable: isSet,
  shadowColor: isPaintedColor,
  testID: isNonEmpty,
  transform: isNonEmpty,
  zIndex: (_value, props) => props.position !== "static",
};

const BORDER_WIDTH = /^border\w*Width$/;
const TOUCH_OR_POINTER_EVENT =
  /^on(Pointer|GotPointer|LostPointer|Click|Touch|Responder|StartShould|MoveShould|ShouldBlockNative)/;

/** The props that, on their own, give this view an Android view. */
export function nativeViewReasons(props: NativeProps): string[] {
  return Object.keys(props).filter((name) => {
    const value = props[name];
    if (value === null || value === undefined) return false;
    if (BORDER_WIDTH.test(name)) return true;
    if (TOUCH_OR_POINTER_EVENT.test(name)) return isSet(value, props);
    return REASONS[name]?.(value, props) ?? false;
  });
}
