# Tool call sheet bottom clearance

On Android with 3-button navigation, the tool call sheet of a failed call must end its scroll
content above the system navigation bar. This check opens the sheet, scrolls to the end, and
asserts that the ERROR box ends above the bar.

Prerequisites:

- A compact portrait Android emulator with 3-button navigation
  (`adb shell cmd overlay enable com.android.internal.systemui.navbar.threebutton`).
- The app connected to an isolated daemon, with an agent whose Shell call failed and printed
  more error output than fits on one screen.

Steps:

1. Open the failed Shell call so its sheet opens.
2. Swipe up inside the sheet until the content stops moving.
3. Capture the screen and run the assertion, passing the navigation bar height in pixels
   (the `navigationBars` bottom inset from `adb shell dumpsys window`):

```sh
adb shell uiautomator dump /sdcard/sheet.xml && adb pull /sdcard/sheet.xml
node packages/app/e2e/mobile/tool-call-sheet/assert-bottom-clear.mjs sheet.xml 126
```

On the failing baseline, the error box ends at the bottom edge of the screen, behind the bar.
With the correction, it ends at the top of the bar.
