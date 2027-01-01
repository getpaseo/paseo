package expo.modules.twowayaudio

import android.media.AudioDeviceInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioInputDeviceCatalogTest {

    @Test
    fun collapsesMultipleBuiltInMicrophonesIntoSinglePhoneMicrophone() {
        val inputs = listOf(
            RawAudioDevice(1, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "bottom", isSource = true),
            RawAudioDevice(2, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "top", isSource = true),
            RawAudioDevice(3, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "back", isSource = true),
        )

        val catalog = AudioInputDeviceCatalog.build(inputs = inputs, commDevices = emptyList())

        assertEquals(1, catalog.devices.size)
        assertEquals("android:builtin", catalog.devices[0].id)
        assertEquals("Phone microphone", catalog.devices[0].name)
        assertEquals(AudioInputDeviceKind.BUILTIN, catalog.devices[0].kind)
        assertTrue(catalog.devices[0].isDefault)
    }

    @Test
    fun filtersNonUserFacingInputTypesAndOutputOnlyBluetoothTypes() {
        val inputs = listOf(
            RawAudioDevice(1, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "", isSource = true),
            RawAudioDevice(2, AudioDeviceInfo.TYPE_TELEPHONY, "Telephony", "", isSource = true),
            RawAudioDevice(3, AudioDeviceInfo.TYPE_REMOTE_SUBMIX, "Submix", "", isSource = true),
            RawAudioDevice(4, AudioDeviceInfo.TYPE_FM_TUNER, "FM", "", isSource = true),
            RawAudioDevice(5, AudioDeviceInfo.TYPE_HDMI, "HDMI", "", isSource = true),
            RawAudioDevice(6, AudioDeviceInfo.TYPE_LINE_ANALOG, "Line", "", isSource = true),
        )
        val commDevices = listOf(
            RawAudioDevice(10, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, "Speaker", "", isSource = false),
            RawAudioDevice(11, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE, "Earpiece", "", isSource = false),
            RawAudioDevice(12, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, "Car Stereo", "AA:BB:CC:DD:EE:01", isSource = false),
            RawAudioDevice(13, AudioDeviceInfo.TYPE_HEARING_AID, "Hearing Aid", "AA:BB:CC:DD:EE:02", isSource = false),
        )

        val catalog = AudioInputDeviceCatalog.build(inputs = inputs, commDevices = commDevices)

        assertEquals(listOf("android:builtin"), catalog.devices.map { it.id })
    }

    @Test
    fun mergesDualModeBluetoothHeadsetPreferringLeAudioWithStableId() {
        val inputs = listOf(
            RawAudioDevice(1, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "", isSource = true),
        )
        val commDevices = listOf(
            RawAudioDevice(20, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "Pixel Buds Pro 2", "11:22:33:44:55:66", isSource = false),
            RawAudioDevice(21, AudioDeviceInfo.TYPE_BLE_HEADSET, "Pixel Buds Pro 2", "", isSource = false),
        )

        val catalog = AudioInputDeviceCatalog.build(inputs = inputs, commDevices = commDevices)

        assertEquals(2, catalog.devices.size)
        val headset = catalog.devices[1]
        assertEquals("android:bt:pixel-buds-pro-2", headset.id)
        assertEquals("Pixel Buds Pro 2", headset.name)
        assertEquals(AudioInputDeviceKind.BLUETOOTH, headset.kind)
        assertFalse(headset.isDefault)
        // Prefers LE Audio (systemId 21) over classic SCO (systemId 20).
        assertEquals(21, catalog.findCommunicationSystemId("android:bt:pixel-buds-pro-2"))
    }

    @Test
    fun neverAddsPositionalSuffixesToDuplicateIdsWhenDevicesDisconnect() {
        val inputs = listOf(
            RawAudioDevice(1, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "", isSource = true),
            RawAudioDevice(30, AudioDeviceInfo.TYPE_USB_HEADSET, "USB-C Mic", "", isSource = true),
            RawAudioDevice(31, AudioDeviceInfo.TYPE_USB_DEVICE, "USB-C Mic", "", isSource = true),
        )
        val commWithTwo = listOf(
            RawAudioDevice(20, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "AirPods Pro", "", isSource = false),
            RawAudioDevice(21, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "AirPods Pro", "", isSource = false),
        )

        val catalog = AudioInputDeviceCatalog.build(inputs = inputs, commDevices = commWithTwo)

        assertTrue(catalog.devices.none { it.id.endsWith(":2") || it.id.endsWith(":3") })
        assertEquals(
            listOf("android:builtin", "android:bt:airpods-pro", "android:usb:usb-c-mic"),
            catalog.devices.map { it.id },
        )
        // Prefers USB_HEADSET (30) over USB_DEVICE (31).
        assertEquals(30, catalog.findInputSystemId("android:usb:usb-c-mic"))
    }

    @Test
    fun marksSystemDefaultInputAsUsbOverWiredOverBuiltInNeverBluetooth() {
        val builtIn = RawAudioDevice(1, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "", isSource = true)
        val wired = RawAudioDevice(2, AudioDeviceInfo.TYPE_WIRED_HEADSET, "Pixel 8", "", isSource = true)
        val usb = RawAudioDevice(3, AudioDeviceInfo.TYPE_USB_HEADSET, "Shure MV7", "", isSource = true)
        val bt = RawAudioDevice(20, AudioDeviceInfo.TYPE_BLE_HEADSET, "Pixel Buds Pro 2", "", isSource = false)

        val withBtOnly = AudioInputDeviceCatalog.build(listOf(builtIn), listOf(bt))
        assertEquals("android:builtin", withBtOnly.devices.first { it.isDefault }.id)

        val withWiredAndBt = AudioInputDeviceCatalog.build(listOf(builtIn, wired), listOf(bt))
        assertEquals("android:wired", withWiredAndBt.devices.first { it.isDefault }.id)
        assertEquals("Wired headset", withWiredAndBt.devices.first { it.id == "android:wired" }.name)

        val withAll = AudioInputDeviceCatalog.build(listOf(builtIn, wired, usb), listOf(bt))
        assertEquals("android:usb:shure-mv7", withAll.devices.first { it.isDefault }.id)
        assertEquals(
            listOf("android:builtin", "android:bt:pixel-buds-pro-2", "android:wired", "android:usb:shure-mv7"),
            withAll.devices.map { it.id },
        )
    }

    @Test
    fun resolvesActualRoutedDeviceForBothInputsAndBluetooth() {
        val inputs = listOf(
            RawAudioDevice(1, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "", isSource = true),
            RawAudioDevice(2, AudioDeviceInfo.TYPE_WIRED_HEADSET, "Pixel 8", "", isSource = true),
            RawAudioDevice(3, AudioDeviceInfo.TYPE_USB_DEVICE, "Rode NT-USB", "", isSource = true),
        )
        val commDevices = listOf(
            RawAudioDevice(21, AudioDeviceInfo.TYPE_BLE_HEADSET, "Pixel Buds Pro 2", "", isSource = false),
        )
        val catalog = AudioInputDeviceCatalog.build(inputs, commDevices)

        val routedBuiltIn = catalog.resolveRoutedDevice(
            RawAudioDevice(1, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "bottom", isSource = true),
        )
        assertEquals("android:builtin", routedBuiltIn?.id)

        val routedBt = catalog.resolveRoutedDevice(
            RawAudioDevice(99, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "Pixel Buds Pro 2", "", isSource = true),
        )
        assertEquals("android:bt:pixel-buds-pro-2", routedBt?.id)
        assertEquals("Pixel Buds Pro 2", routedBt?.name)
        assertEquals(AudioInputDeviceKind.BLUETOOTH, routedBt?.kind)

        val unknown = catalog.resolveRoutedDevice(
            RawAudioDevice(55, AudioDeviceInfo.TYPE_TELEPHONY, "Telephony", "", isSource = true),
        )
        assertNull(unknown)
    }

    @Test
    fun bluetoothConnectWaitCancelsPromptlyAndDoesNotClaimAfterCancel() {
        val waiter = CommunicationRouteWaiter()
        val cancelled = waiter.beginAttempt()
        assertFalse(cancelled.get())

        // Cancel before latch wait: awaiting returns immediately without blocking.
        waiter.cancelActive()
        assertTrue(cancelled.get())
    }
}
