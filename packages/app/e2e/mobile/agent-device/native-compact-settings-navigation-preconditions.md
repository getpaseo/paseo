# Native compact Settings navigation flow

`native-compact-settings-navigation.android.ad` covers opening Settings from the compact phone
sidebar, drilling into Appearance and returning to the Settings root, and returning from the
Settings root to the open sidebar via both the header Back button and Android system Back.

Start on a phone connected to a host with an active workspace open and the sidebar closed. Set
`APP_ID=sh.paseo` when testing a production build instead of the debug dev client.

```sh
agent-device replay packages/app/e2e/mobile/agent-device/native-compact-settings-navigation.android.ad --platform android --serial emulator-5556
```
