package expo.modules.twowayaudio

import android.media.AudioDeviceInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioInputDeviceCatalogTest {

    @Test
    fun collapsesMultipleBuiltInMicrophonesIntoSingleBuiltInDevice() {
        val inputs = listOf(
            RawAudioDevice(1, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "bottom", isSource = true),
            RawAudioDevice(2, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "top", isSource = true),
            RawAudioDevice(3, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "back", isSource = true),
        )

        val catalog = AudioInputDeviceCatalog.build(inputs = inputs, commDevices = emptyList())

        assertEquals(1, catalog.devices.size)
        assertEquals("android:builtin", catalog.devices[0].id)
        assertEquals("", catalog.devices[0].name)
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
    fun mergesDualModeBluetoothHeadsetPreferringLeAudioForBothOutputAndInputInEitherOrder() {
        val builtIn = RawAudioDevice(1, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "", isSource = true)
        val scoIn = RawAudioDevice(40, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "Pixel Buds Pro 2", "11:22:33:44:55:66", isSource = true)
        val bleIn = RawAudioDevice(41, AudioDeviceInfo.TYPE_BLE_HEADSET, "Pixel Buds Pro 2", "", isSource = true)
        val scoComm = RawAudioDevice(20, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "Pixel Buds Pro 2", "11:22:33:44:55:66", isSource = false)
        val bleComm = RawAudioDevice(21, AudioDeviceInfo.TYPE_BLE_HEADSET, "Pixel Buds Pro 2", "", isSource = false)

        // Order 1: BLE listed before SCO.
        val bleFirst = AudioInputDeviceCatalog.build(
            inputs = listOf(builtIn, bleIn, scoIn),
            commDevices = listOf(bleComm, scoComm),
        )
        assertEquals(2, bleFirst.devices.size)
        val headset1 = bleFirst.devices[1]
        assertEquals("android:bt:pixel-buds-pro-2", headset1.id)
        assertEquals("Pixel Buds Pro 2", headset1.name)
        assertEquals(AudioInputDeviceKind.BLUETOOTH, headset1.kind)
        assertFalse(headset1.isDefault)
        assertEquals(21, bleFirst.findCommunicationDevice("android:bt:pixel-buds-pro-2")?.systemId)
        assertEquals(41, bleFirst.findInputSystemId("android:bt:pixel-buds-pro-2"))

        // Order 2: SCO listed before BLE.
        val scoFirst = AudioInputDeviceCatalog.build(
            inputs = listOf(builtIn, scoIn, bleIn),
            commDevices = listOf(scoComm, bleComm),
        )
        assertEquals(2, scoFirst.devices.size)
        assertEquals(21, scoFirst.findCommunicationDevice("android:bt:pixel-buds-pro-2")?.systemId)
        assertEquals(41, scoFirst.findInputSystemId("android:bt:pixel-buds-pro-2"))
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
    fun leavesGenericUsbMicrophonesUnnamedSoTheAppShowsItsOwnTranslatedLabel() {
        val inputs = listOf(
            RawAudioDevice(3, AudioDeviceInfo.TYPE_USB_DEVICE, " USB Microphone ", "", isSource = true),
            RawAudioDevice(4, AudioDeviceInfo.TYPE_USB_HEADSET, "", "", isSource = true),
            RawAudioDevice(5, AudioDeviceInfo.TYPE_USB_HEADSET, "Blue USB Microphone", "", isSource = true),
        )

        val catalog = AudioInputDeviceCatalog.build(inputs = inputs, commDevices = emptyList())

        assertEquals(
            mapOf(
                "android:usb:usb-microphone" to "",
                "android:usb" to "",
                "android:usb:blue-usb-microphone" to "Blue USB Microphone",
            ),
            catalog.devices.associate { it.id to it.name },
        )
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
        assertEquals("", withWiredAndBt.devices.first { it.id == "android:wired" }.name)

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
    fun resolvesDisconnectedFallbackMetadataFromCatalogOwnedIds() {
        assertEquals(
            AudioInputDevice("android:bt:pixel-buds-pro-2", "", AudioInputDeviceKind.BLUETOOTH, false),
            AudioInputDeviceCatalog.fallbackDeviceForId("android:bt:pixel-buds-pro-2"),
        )
        assertEquals(
            AudioInputDevice("android:wired", "", AudioInputDeviceKind.WIRED, false),
            AudioInputDeviceCatalog.fallbackDeviceForId("android:wired"),
        )
        assertEquals(
            AudioInputDevice("android:usb:shure-mv7", "", AudioInputDeviceKind.USB, false),
            AudioInputDeviceCatalog.fallbackDeviceForId("android:usb:shure-mv7"),
        )
        assertEquals(
            AudioInputDevice("android:usb", "", AudioInputDeviceKind.USB, false),
            AudioInputDeviceCatalog.fallbackDeviceForId("android:usb"),
        )
        assertEquals(
            AudioInputDevice("android:builtin", "", AudioInputDeviceKind.BUILTIN, false),
            AudioInputDeviceCatalog.fallbackDeviceForId("android:builtin"),
        )
    }
}
