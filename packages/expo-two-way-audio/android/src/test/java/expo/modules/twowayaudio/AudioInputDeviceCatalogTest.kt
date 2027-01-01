package expo.modules.twowayaudio

import android.media.AudioDeviceInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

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
        assertEquals(21, bleFirst.findCommunicationSystemId("android:bt:pixel-buds-pro-2"))
        assertEquals(41, bleFirst.findInputSystemId("android:bt:pixel-buds-pro-2"))

        // Order 2: SCO listed before BLE.
        val scoFirst = AudioInputDeviceCatalog.build(
            inputs = listOf(builtIn, scoIn, bleIn),
            commDevices = listOf(scoComm, bleComm),
        )
        assertEquals(2, scoFirst.devices.size)
        assertEquals(21, scoFirst.findCommunicationSystemId("android:bt:pixel-buds-pro-2"))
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

    private fun awaitTimedWaiting(thread: Thread) {
        val deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
        while (thread.state != Thread.State.TIMED_WAITING && System.nanoTime() < deadlineNanos) {
            Thread.yield()
        }
        assertEquals("Worker did not reach blocking wait", Thread.State.TIMED_WAITING, thread.state)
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

    @Test
    fun cancellingAnInFlightBluetoothWaitWakesBlockedWorkerImmediately() {
        val waiter = CommunicationRouteWaiter()
        val cancelled = waiter.beginAttempt()
        val finished = CountDownLatch(1)
        val result = AtomicReference<Boolean?>(null)

        val worker = Thread {
            result.set(waiter.await(cancelled, 10_000L))
            finished.countDown()
        }
        worker.start()
        // Wait until the JVM reports TIMED_WAITING so the worker is guaranteed past the
        // early cancelled.get() check and parked inside latch.await().
        awaitTimedWaiting(worker)

        waiter.cancelActive()

        assertTrue("Waiter did not wake from blocking wait on cancel", finished.await(2, TimeUnit.SECONDS))
        assertEquals(false, result.get())
        assertTrue(cancelled.get())
        worker.join(2_000)
        assertFalse(worker.isAlive)
    }

    @Test
    fun startingNewAttemptCancelsAndWakesEarlierBlockedWaiterWhileSignalReadySucceeds() {
        val waiter = CommunicationRouteWaiter()
        val firstCancelled = waiter.beginAttempt()
        val firstDone = CountDownLatch(1)
        val firstResult = AtomicReference<Boolean?>(null)

        val t1 = Thread {
            firstResult.set(waiter.await(firstCancelled, 10_000L))
            firstDone.countDown()
        }
        t1.start()
        awaitTimedWaiting(t1)

        // Second attempt supersedes and wakes the first blocked waiter.
        val secondCancelled = waiter.beginAttempt()
        assertTrue("Earlier waiter did not wake on superseding attempt", firstDone.await(2, TimeUnit.SECONDS))
        assertEquals(false, firstResult.get())
        assertTrue(firstCancelled.get())
        assertFalse(secondCancelled.get())

        // Signaling readiness on the second attempt wakes it with true.
        val secondDone = CountDownLatch(1)
        val secondResult = AtomicReference<Boolean?>(null)
        val t2 = Thread {
            secondResult.set(waiter.await(secondCancelled, 10_000L))
            secondDone.countDown()
        }
        t2.start()
        awaitTimedWaiting(t2)

        waiter.signalReady(secondCancelled)
        assertTrue("Second waiter did not wake on signalReady", secondDone.await(2, TimeUnit.SECONDS))
        assertEquals(true, secondResult.get())
        assertFalse(secondCancelled.get())
        t1.join(2_000)
        t2.join(2_000)
    }

    @Test
    fun secondSelectionAndPauseDuringSwitchDrainKeepDictationActiveAndResume() {
        val tracker = DictationCaptureTracker()
        val first = tracker.markDictationStarted()
        assertTrue(tracker.isSwitchCurrent(first.switchGen, first.stopGen))

        // Second selection (e.g. Bluetooth) arrives while an earlier wired switch is draining.
        val second = tracker.beginSwitch(isDictationMode = true)
        assertTrue(second.active)
        assertFalse(tracker.isSwitchCurrent(first.switchGen, first.stopGen))
        assertTrue(tracker.isSwitchCurrent(second.switchGen, second.stopGen))

        // Because the drained wired switch retired the recorder without restarting, the superseding
        // Bluetooth switch must start a live phone recorder before negotiating Bluetooth so speech
        // continues during negotiation and survives a Bluetooth failure.
        assertTrue(
            tracker.needsPhoneRecorderBeforeBluetoothNegotiation(
                isOnBluetoothRoute = false,
                hasLiveRecorder = false,
            ),
        )
        assertTrue(
            tracker.needsPhoneRecorderBeforeBluetoothNegotiation(
                isOnBluetoothRoute = true,
                hasLiveRecorder = true,
            ),
        )
        assertFalse(
            tracker.needsPhoneRecorderBeforeBluetoothNegotiation(
                isOnBluetoothRoute = false,
                hasLiveRecorder = true,
            ),
        )

        // Activity pause while draining must still mark dictation for resume.
        assertTrue(tracker.shouldResumeOnActivityPause(isRecordingState = false, isDictationMode = true))

        // Pause stops current capture and invalidates in-flight switches.
        tracker.markStopped()
        assertFalse(tracker.isSwitchCurrent(second.switchGen, second.stopGen))
    }

    @Test
    fun pauseBeforePublicationRejectsStartAndLeavesResumeOffWhilePauseAfterPublicationKeepsSessionConsistent() {
        val tracker = DictationCaptureTracker()
        val startGen = tracker.stopGeneration

        // Interleaving 1: Activity pauses BEFORE startRecording publishes RECORDING.
        val shouldResumeBeforePublish =
            tracker.shouldResumeOnActivityPause(isRecordingState = false, isDictationMode = true)
        tracker.markStopped()
        val rejectedTicket = tracker.tryPublishDictationStart(startGen)
        assertFalse(shouldResumeBeforePublish)
        assertNull(rejectedTicket)
        assertFalse(tracker.sessionActive)

        // Interleaving 2: startRecording atomically publishes RECORDING + sessionActive, then
        // Activity pauses before startDictationForDevice returns true to JS.
        val nextStartGen = tracker.stopGeneration
        val publishedTicket = tracker.tryPublishDictationStart(nextStartGen)
        assertTrue(publishedTicket != null)
        val shouldResumeAfterPublish =
            tracker.shouldResumeOnActivityPause(isRecordingState = true, isDictationMode = true)
        tracker.markStopped()
        assertTrue(shouldResumeAfterPublish)
        assertFalse(tracker.isSwitchCurrent(publishedTicket!!.switchGen, publishedTicket.stopGen))
    }

    @Test
    fun fatalRestartFailureSignalsOnlyWhenCaptureWasNotIntentionallyStopped() {
        val tracker = DictationCaptureTracker()
        val ticket = tracker.markDictationStarted()

        // Active switch failure consumes the session and signals interruption once.
        assertTrue(tracker.consumeFatalFailure(ticket.switchGen, ticket.stopGen))
        assertFalse(tracker.sessionActive)
        assertFalse(tracker.consumeFatalFailure(ticket.switchGen, ticket.stopGen))

        // Intentional stop suppresses fatal interruption signaling.
        val next = tracker.markDictationStarted()
        tracker.markStopped()
        assertFalse(tracker.consumeFatalFailure(next.switchGen, next.stopGen))
    }
}
