# Notifications

Use `notification-open` for OS notification taps (module-scope router, process-local dedup, startup readiness, native acknowledgement).

## Native Delivery Traps

- **Android `singleTask` Activity:** Back can finish the Activity while JS stays alive. Keep router state and handled IDs at module scope, not in React refs.
- **`expo-notifications` 57 Android replay:** `clearLastNotificationResponse()` does not drain the pending response list replayed to new native listeners. Dev JS reloads replay cold-launch responses; do not persist handled IDs to compensate.
- **Foreground pushes:** remain in Notification Center without a banner or sound to handle stale presence.
- **Native presence gap:** touches inside a native `Modal` open a separate window and do not reach the root `GestureHandlerRootView`.

## QA Payload Shapes

- **iOS simulator:** push data must live under `userInfo.body`:
  `{ "aps": { "alert": { "title": "Agent finished", "body": "Open the agent" }, "sound": "default" }, "body": { "serverId": "host", "workspaceId": "workspace", "agentId": "agent", "reason": "finished" } }`
- **Android FCM launch intent:** include `google.message_id` and a JSON `body` extra. Arbitrary data extras do not exercise Expo's FCM path.

## GPUI Limits

- Permission prompts on the first send (no `getDesktopHost()`).
- `data` (the open target) is retained only in-process for the 128 most recent notifications; older or cross-run taps open nothing. Unbundled macOS AppleScript notifications report no taps.
- No notification id is passed, so every send creates a separate notification.
- Plugin notifications are excluded on GPUI (`session-context` subscribes only when `!isNative`).
