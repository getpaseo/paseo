# Expo's View() DSL registers this view under its class name and builds it through
# reflection on the (Context) constructor. expo-modules-core keeps both for ExpoView
# subclasses only, and this view extends android.view.View.
-keep class sh.paseo.terminal.PaseoTerminalInputView {
  public <init>(android.content.Context);
}
