# Notifications

Use `notification-open` for OS notification taps. It owns delivery, parsing,
process-local deduplication, startup readiness, and native acknowledgement.
Keep agent and workspace navigation in their existing navigation modules.
Import the pure API from `@/notification-open` and the app-shell component from
`@/notification-open/react`; senders must not load the React routing runtime.

Agent payloads name a host and agent. Ignore their workspace hint when opening:
the agent can move after a notification is sent. Use `navigateToAgent`, which
uses the current store record or the agent route to resolve the workspace from
the host. Terminal payloads name their workspace and use `navigateToWorkspace`.
Plugin payloads carry `kind: "plugin"`, `serverId`, `pluginId`, `notificationId`,
and optional `open` and `data`; `openPluginNotification` in
`packages/app/src/plugins/notification-open.ts` waits up to 8 seconds for the
target host's plugin catalog to settle on cold launch, runs registered
`client.onNotificationOpen` handlers with caught error isolation, and falls back
to declarative `open` (`agent`, `workspace`, `screen`) or the host root route.

See [agent targets and deferred opens](expo-router.md#agent-targets) for route
ownership and workspace recovery. Per-device two-knob notification preferences
(`@getpaseo/protocol/notification-preferences`) sync with mobile push tokens via
`register_push_token` (gated on `server_info.features.pushNotificationPreferences`)
so the daemon filters Expo pushes per token, while desktop and web clients filter
in-app OS notifications locally before calling `sendOsNotification`. Notification
generation and presence remain daemon concerns.

## Native delivery

### Following an Android task

The compact task menu lets you explicitly follow one running agent in Android
Live Updates. Use the standard Android promotion request, not a vendor SDK or
an overlay permission. Android 16 can show a compact status chip or an OEM's
central island; the system owns its placement. Older systems and devices that
decline promotion show an ongoing notification. Verify the collapsed island on
the target device: an expanded card or drawer notification does not prove it works.
See Android's [Live Updates requirements](https://developer.android.com/develop/ui/views/notifications/live-update).

Following owns a foreground service and a Headless JS task only while the selected
task is active. The JS task keeps React Native request timeouts and reconnect
timers running after Home; native events alone do not keep those timers running.
It reuses the existing host client, so it cannot guarantee network access during
Doze or an OEM background restriction. A native freshness deadline removes
promotion after 30 seconds without confirmed status and ends following after
90 seconds, even when JavaScript cannot run. Do not restore a dismissed follow
on reconnect or process restart. Stopping following does not stop the agent.

The service uses `specialUse` because monitoring a remote agent is not an upload
or download. Play distribution requires a foreground-service declaration and
review of that use case. No wake lock or battery-optimization exemption is
requested. Completion pushes keep their existing delivery path.

The chip opens an explicit Activity intent with the existing host/agent deep
link. Verify that route on warm and cold launch, including an agent that moved
workspaces. This notification does not create an Expo push-response payload.

Verify promotion on a compatible Android 16 device separately from notification
construction tests. Exercise Home, permission prompts, stop/dismiss, switching
hosts, completion, network loss, notification permission revocation, and process
death. Android unit tests cover the service contract, not System UI rendering or
OEM eligibility. See [Android testing](android.md#local-build--install).

### Push responses

Keep the router instance at module scope. Android's `singleTask` Activity can
finish on Back while its JS context remains alive. A React ref is lost when the
root remounts; process-local handled IDs must survive that remount.

Clear `lastNotificationResponse` after dispatch. Reading a launch response does
not acknowledge it. Without clearing it, a later Activity launch can reopen the
old agent.

With expo-notifications 57, Android also replays its pending response list to
new native listeners. Clearing the last response does not drain that list.
Deduplication covers listener registration within one JS context. A development
JS reload creates another context and can replay a cold-launch response; do not
add persisted handled IDs to compensate. Recheck this limitation when upgrading
expo-notifications.

iOS drains pending responses when its delegate first handles them. Push data
read by Expo arrives under `userInfo.body`; simulator payloads must match:

```json
{
  "aps": { "alert": { "title": "Agent finished", "body": "Open the agent" }, "sound": "default" },
  "body": {
    "serverId": "host",
    "workspaceId": "workspace",
    "agentId": "agent",
    "reason": "finished"
  }
}
```

An Android FCM launch intent needs `google.message_id` and a JSON `body` extra.
An arbitrary Activity launch with data extras does not exercise Expo's FCM path.

Foreground pushes remain in Notification Center without a banner or sound.
This preserves notifications sent with stale presence information.

Native clients have no DOM events, so presence comes from `@/hooks/native-user-activity`: touches on the root `GestureHandlerRootView` and edits in the native `EditingTextInput` refresh `lastActivityAt`. Touches inside a native `Modal` open a separate window and do not reach the root.

## Startup and verification

Wait for the root navigator, host registry, remembered selection, and startup
redirects before handing off a tap. A compact agent route must demand the host's
directory itself; its sidebar can be closed for the entire cold launch.

Verify warm and cold taps, stale and missing workspace hints, two distinct taps,
and Android Back followed by launcher reopen or a different notification tap. Check the focused tab and every
workspace's saved layout, since a foreign pinned tab survives navigation.
Use the daemon's payload shape on both iOS and Android; a browser event alone
does not test native replay or acknowledgement.

Existing foreign pins belong to the reconciliation fix in
[#6900](https://github.com/getpaseo/paseo/issues/6900). Desktop main-process window
selection is tracked separately in
[#6875](https://github.com/getpaseo/paseo/issues/6875).
