package expo.modules.twowayaudio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioInputDevicePolicyTest {
    @Test
    fun filtersInternalEndpointsAndCollapsesBuiltinMicCapsules() {
        val inputs = listOf(
            RawAudioDevice(systemId = 10, type = AudioDeviceTypes.TYPE_BUILTIN_MIC, productName = "SM-S928B", address = "top"),
            RawAudioDevice(systemId = 11, type = AudioDeviceTypes.TYPE_BUILTIN_MIC, productName = "SM-S928B", address = "bottom"),
            RawAudioDevice(systemId = 12, type = AudioDeviceTypes.TYPE_BUILTIN_MIC, productName = "SM-S928B", address = "back"),
            RawAudioDevice(systemId = 13, type = 18 /* TYPE_TELEPHONY */, productName = "Telephony", address = ""),
            RawAudioDevice(systemId = 14, type = 25 /* TYPE_REMOTE_SUBMIX */, productName = "Submix", address = ""),
            RawAudioDevice(systemId = 15, type = 16 /* TYPE_FM_TUNER */, productName = "FM", address = ""),
            RawAudioDevice(systemId = 16, type = 21 /* TYPE_BUS */, productName = "Bus", address = ""),
            RawAudioDevice(systemId = 17, type = 28 /* TYPE_ECHO_REFERENCE */, productName = "Echo", address = ""),
            RawAudioDevice(systemId = 18, type = AudioDeviceTypes.TYPE_BUILTIN_MIC, productName = "SinkOnly", address = "", isSource = false, isSink = true),
        )

        val result = AudioInputDevicePolicy.enumerateInputDevices(inputs, deviceModel = "SM-S928B")
        assertEquals(1, result.size)
        val builtin = result.single()
        assertEquals(AudioInputDevicePolicy.BUILTIN_DEVICE_ID, builtin.id)
        assertEquals("Phone microphone", builtin.label)
        assertEquals(AudioInputKind.BUILTIN, builtin.kind)
        // Must bind to the primary bottom capsule.
        assertEquals(11, builtin.systemId)
    }

    @Test
    fun deduplicatesDualModeBluetoothPreferringBleWhenBleSinkIsAvailable() {
        val inputs = listOf(
            RawAudioDevice(systemId = 20, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "Pixel Buds Pro 2", address = "AA:BB:CC:DD:EE:01"),
            RawAudioDevice(systemId = 21, type = AudioDeviceTypes.TYPE_BLE_HEADSET, productName = "Pixel Buds Pro 2", address = "AA:BB:CC:DD:EE:02"),
        )
        val sinks = listOf(
            RawAudioDevice(systemId = 30, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "Pixel Buds Pro 2", address = "AA:BB:CC:DD:EE:01", isSource = false, isSink = true),
            RawAudioDevice(systemId = 31, type = AudioDeviceTypes.TYPE_BLE_HEADSET, productName = "Pixel Buds Pro 2", address = "AA:BB:CC:DD:EE:03", isSource = false, isSink = true),
        )

        val result = AudioInputDevicePolicy.enumerateInputDevices(inputs, communicationSinks = sinks)
        assertEquals(1, result.size)
        val bt = result.single()
        assertEquals("Pixel Buds Pro 2", bt.label)
        assertEquals(AudioInputKind.BLUETOOTH, bt.kind)
        assertEquals(AudioDeviceTypes.TYPE_BLE_HEADSET, bt.rawType)
        assertEquals(21, bt.systemId)
        assertEquals("android:bt:name:pixel%20buds%20pro%202", bt.id)

        // Sink matching must resolve the BLE sink even when binaural left/right addresses differ.
        val resolvedSink = AudioInputDevicePolicy.resolveCommunicationSink(bt, sinks)
        assertNotNull(resolvedSink)
        assertEquals(31, resolvedSink!!.systemId)
        assertEquals(AudioDeviceTypes.TYPE_BLE_HEADSET, resolvedSink.type)
    }

    @Test
    fun dualModeBluetoothFallsBackToScoWhenOnlyUnrelatedBleSinkExists() {
        val inputs = listOf(
            RawAudioDevice(systemId = 20, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "Sony WH-1000XM5", address = ""),
            RawAudioDevice(systemId = 21, type = AudioDeviceTypes.TYPE_BLE_HEADSET, productName = "Sony WH-1000XM5", address = ""),
        )
        val sinks = listOf(
            RawAudioDevice(systemId = 30, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "Sony WH-1000XM5", address = "", isSource = false, isSink = true),
            RawAudioDevice(systemId = 31, type = AudioDeviceTypes.TYPE_BLE_HEADSET, productName = "Other LE Buds", address = "11:22:33:44:55:66", isSource = false, isSink = true),
        )

        val result = AudioInputDevicePolicy.enumerateInputDevices(inputs, communicationSinks = sinks)
        assertEquals(1, result.size)
        val bt = result.single()
        assertEquals(AudioDeviceTypes.TYPE_BLUETOOTH_SCO, bt.rawType)
        assertEquals(20, bt.systemId)

        val resolvedSink = AudioInputDevicePolicy.resolveCommunicationSink(bt, sinks)
        assertNotNull(resolvedSink)
        assertEquals(30, resolvedSink!!.systemId)
    }

    @Test
    fun deduplicatesUnnamedDualModeBluetoothWithoutAddresses() {
        val inputs = listOf(
            RawAudioDevice(systemId = 20, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "", address = ""),
            RawAudioDevice(systemId = 21, type = AudioDeviceTypes.TYPE_BLE_HEADSET, productName = "", address = ""),
        )
        val sinks = listOf(
            RawAudioDevice(systemId = 31, type = AudioDeviceTypes.TYPE_BLE_HEADSET, productName = "", address = "", isSource = false, isSink = true),
        )

        val result = AudioInputDevicePolicy.enumerateInputDevices(inputs, communicationSinks = sinks)
        assertEquals(1, result.size)
        assertEquals("android:bt:default", result.single().id)
        assertEquals("Bluetooth headset", result.single().label)
        assertEquals(AudioDeviceTypes.TYPE_BLE_HEADSET, result.single().rawType)
    }

    @Test
    fun preservesTwoDistinctScoHeadsetsWithSameNameAndDistinctMacAddresses() {
        val inputs = listOf(
            RawAudioDevice(systemId = 1, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "AirPods Pro", address = "AA:BB:CC:DD:EE:01"),
            RawAudioDevice(systemId = 2, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "AirPods Pro", address = "AA:BB:CC:DD:EE:02"),
        )
        val sinks = listOf(
            RawAudioDevice(systemId = 11, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "AirPods Pro", address = "AA:BB:CC:DD:EE:01", isSource = false, isSink = true),
            RawAudioDevice(systemId = 12, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "AirPods Pro", address = "AA:BB:CC:DD:EE:02", isSource = false, isSink = true),
        )

        val result = AudioInputDevicePolicy.enumerateInputDevices(inputs, communicationSinks = sinks)
        assertEquals(2, result.size)
        assertNotEquals(result[0].id, result[1].id)
        assertEquals(11, AudioInputDevicePolicy.resolveCommunicationSink(result[0], sinks)?.systemId)
        assertEquals(12, AudioInputDevicePolicy.resolveCommunicationSink(result[1], sinks)?.systemId)
    }

    @Test
    fun producesStableKeysAcrossReconnectsAndRedactedAddressesWithoutBluetoothConnect() {
        val session1 = AudioInputDevicePolicy.enumerateInputDevices(
            rawInputs = listOf(
                RawAudioDevice(systemId = 101, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "AirPods Pro", address = "02:00:00:00:00:00"),
                RawAudioDevice(systemId = 102, type = AudioDeviceTypes.TYPE_USB_HEADSET, productName = "Rode NT-USB Mini", address = "card=1;device=0"),
                RawAudioDevice(systemId = 103, type = AudioDeviceTypes.TYPE_WIRED_HEADSET, productName = "Pixel 9", address = ""),
                RawAudioDevice(systemId = 104, type = AudioDeviceTypes.TYPE_USB_ACCESSORY, productName = "USB Mic Dock", address = "card=3;device=0"),
            ),
            deviceModel = "Pixel 9",
        )
        val session2 = AudioInputDevicePolicy.enumerateInputDevices(
            rawInputs = listOf(
                RawAudioDevice(systemId = 999, type = AudioDeviceTypes.TYPE_BLE_HEADSET, productName = "AirPods Pro", address = ""),
                RawAudioDevice(systemId = 888, type = AudioDeviceTypes.TYPE_USB_DEVICE, productName = "Rode NT-USB Mini", address = "card=2;device=0"),
                RawAudioDevice(systemId = 777, type = AudioDeviceTypes.TYPE_WIRED_HEADSET, productName = "Pixel 9", address = ""),
                RawAudioDevice(systemId = 666, type = AudioDeviceTypes.TYPE_USB_ACCESSORY, productName = "USB Mic Dock", address = "card=4;device=0"),
            ),
            deviceModel = "Pixel 9",
        )

        assertEquals(session1.map { it.id }, session2.map { it.id })
        assertEquals(
            listOf("AirPods Pro", "Rode NT-USB Mini", "USB Mic Dock", "Wired headset"),
            session1.map { it.label },
        )
        // Ephemeral systemIds must never leak into stable IDs.
        for (device in session1) {
            assertFalse(device.id.contains("101"))
            assertFalse(device.id.contains("102"))
            assertFalse(device.id.contains("103"))
            assertFalse(device.id.contains("104"))
        }
    }

    @Test
    fun resolvesCorrectSinkAmongTwoConnectedBluetoothHeadsetsWithoutAddresses() {
        val inputs = listOf(
            RawAudioDevice(systemId = 1, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "AirPods Pro", address = ""),
            RawAudioDevice(systemId = 2, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "Sony WH-1000XM6", address = ""),
        )
        val sinks = listOf(
            RawAudioDevice(systemId = 50, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "AirPods Pro", address = "", isSource = false, isSink = true),
            RawAudioDevice(systemId = 51, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "Sony WH-1000XM6", address = "", isSource = false, isSink = true),
        )

        val devices = AudioInputDevicePolicy.enumerateInputDevices(inputs, communicationSinks = sinks)
        assertEquals(2, devices.size)
        val airpods = devices.first { it.label == "AirPods Pro" }
        val sony = devices.first { it.label == "Sony WH-1000XM6" }
        assertNotEquals(airpods.id, sony.id)

        assertEquals(50, AudioInputDevicePolicy.resolveCommunicationSink(airpods, sinks)?.systemId)
        assertEquals(51, AudioInputDevicePolicy.resolveCommunicationSink(sony, sinks)?.systemId)
    }

    @Test
    fun doesNotMisrouteToDifferentNamedBluetoothSinkWhenTargetDisconnected() {
        val disconnectedTarget = ResolvedInputDevice(
            id = "android:bt:name:airpods%20pro",
            label = "AirPods Pro",
            kind = AudioInputKind.BLUETOOTH,
            rawType = AudioDeviceTypes.TYPE_BLUETOOTH_SCO,
            systemId = 1,
            address = "",
            productName = "AirPods Pro",
        )
        val unrelatedRemainingSink = listOf(
            RawAudioDevice(systemId = 51, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "Sony WH-1000XM6", address = "", isSource = false, isSink = true),
        )

        assertNull(AudioInputDevicePolicy.resolveCommunicationSink(disconnectedTarget, unrelatedRemainingSink))
    }

    @Test
    fun matchesSingleSameFamilySinkWhenSinkMetadataIsRedacted() {
        val target = ResolvedInputDevice(
            id = "android:bt:name:oticon%20intent",
            label = "Oticon Intent",
            kind = AudioInputKind.BLUETOOTH,
            rawType = AudioDeviceTypes.TYPE_BLE_HEARING_AID,
            systemId = 40,
            address = "",
            productName = "Oticon Intent",
        )
        val redactedBleSink = listOf(
            RawAudioDevice(systemId = 41, type = AudioDeviceTypes.TYPE_BLE_HEADSET, productName = "", address = "11:22:33:44:55:66", isSource = false, isSink = true),
        )

        assertEquals(41, AudioInputDevicePolicy.resolveCommunicationSink(target, redactedBleSink)?.systemId)
    }

    @Test
    fun matchesAndroid17BleHearingAidSinkByBleFamily() {
        val inputs = listOf(
            RawAudioDevice(systemId = 40, type = AudioDeviceTypes.TYPE_BLE_HEARING_AID, productName = "Oticon Intent", address = ""),
        )
        val sinks = listOf(
            RawAudioDevice(systemId = 41, type = AudioDeviceTypes.TYPE_BLE_HEADSET, productName = "Oticon Intent", address = "11:22:33:44:55:66", isSource = false, isSink = true),
        )

        val devices = AudioInputDevicePolicy.enumerateInputDevices(inputs, communicationSinks = sinks)
        assertEquals(1, devices.size)
        assertEquals(41, AudioInputDevicePolicy.resolveCommunicationSink(devices.single(), sinks)?.systemId)
    }

    @Test
    fun matchesRoutedDeviceBackToStableEnumeratedEntryWithoutCrossHeadsetMismatch() {
        val enumerated = AudioInputDevicePolicy.enumerateInputDevices(
            rawInputs = listOf(
                RawAudioDevice(systemId = 11, type = AudioDeviceTypes.TYPE_BUILTIN_MIC, productName = "Pixel", address = "bottom"),
                RawAudioDevice(systemId = 22, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "AirPods", address = ""),
            ),
            deviceModel = "Pixel",
        )

        // Routed to a different built-in capsule ID still maps to android:builtin.
        val routedBuiltin = AudioInputDevicePolicy.matchRoutedDevice(
            RawAudioDevice(systemId = 12, type = AudioDeviceTypes.TYPE_BUILTIN_MIC, productName = "Pixel", address = "top"),
            enumerated,
            deviceModel = "Pixel",
        )
        assertEquals(AudioInputDevicePolicy.BUILTIN_DEVICE_ID, routedBuiltin?.id)

        // Routed to a BLE endpoint of the same headset maps to the enumerated BT device.
        val routedBt = AudioInputDevicePolicy.matchRoutedDevice(
            RawAudioDevice(systemId = 99, type = AudioDeviceTypes.TYPE_BLE_HEADSET, productName = "AirPods", address = ""),
            enumerated,
            deviceModel = "Pixel",
        )
        assertEquals("android:bt:name:airpods", routedBt?.id)

        // Routed to a different named BT device does not falsely inherit AirPods's ID.
        val routedOtherBt = AudioInputDevicePolicy.matchRoutedDevice(
            RawAudioDevice(systemId = 100, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "Sony XM6", address = ""),
            enumerated,
            deviceModel = "Pixel",
        )
        assertEquals("android:bt:name:sony%20xm6", routedOtherBt?.id)
    }

    @Test
    fun plansDictationRoutesForSystemDefaultDirectBluetoothAndUnavailablePreferences() {
        val enumerated = AudioInputDevicePolicy.enumerateInputDevices(
            rawInputs = listOf(
                RawAudioDevice(systemId = 11, type = AudioDeviceTypes.TYPE_BUILTIN_MIC, productName = "Pixel", address = "bottom"),
                RawAudioDevice(systemId = 22, type = AudioDeviceTypes.TYPE_BLUETOOTH_SCO, productName = "AirPods", address = ""),
                RawAudioDevice(systemId = 33, type = AudioDeviceTypes.TYPE_USB_HEADSET, productName = "Rode Mini", address = ""),
            ),
            deviceModel = "Pixel",
        )

        assertEquals(
            DictationRoutePlan.SystemDefault,
            AudioInputDevicePolicy.planDictationRoute(null, enumerated),
        )

        val usbPlan = AudioInputDevicePolicy.planDictationRoute("android:usb:name:rode%20mini", enumerated)
        assertTrue(usbPlan is DictationRoutePlan.DirectInput)
        assertEquals(33, (usbPlan as DictationRoutePlan.DirectInput).target.systemId)

        val btPlan = AudioInputDevicePolicy.planDictationRoute("android:bt:name:airpods", enumerated)
        assertTrue(btPlan is DictationRoutePlan.BluetoothInput)
        assertEquals(22, (btPlan as DictationRoutePlan.BluetoothInput).target.systemId)

        val missingPlan = AudioInputDevicePolicy.planDictationRoute("android:bt:name:offline", enumerated)
        assertTrue(missingPlan is DictationRoutePlan.FallbackToBuiltin)
        val fallback = missingPlan as DictationRoutePlan.FallbackToBuiltin
        assertEquals(AudioInputDevicePolicy.BUILTIN_DEVICE_ID, fallback.target?.id)
        assertEquals(AudioInputRouteFallbackReason.UNAVAILABLE, fallback.reason)
    }

    @Test
    fun detectsAllZeroDigitalSilenceInPcm16() {
        assertFalse(AudioInputDevicePolicy.hasNonZeroPcm16(ByteArray(1024)))
        val withNoise = ByteArray(1024)
        withNoise[513] = 1
        assertTrue(AudioInputDevicePolicy.hasNonZeroPcm16(withNoise))
        assertFalse(AudioInputDevicePolicy.hasNonZeroPcm16(withNoise, length = 512))
    }
}
