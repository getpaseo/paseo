package expo.modules.twowayaudio

import AudioEngine
import AudioEngine.FallbackReason
import android.media.MediaRecorder.AudioSource
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

private const val BUDS_ID = "android:bt:buds"
private const val CANS_ID = "android:bt:cans"
private const val WIRED_ID = "android:wired"
private const val PHONE_ID = "android:builtin"

/** Drives the real engine through its public calls, in the orders a phone can deliver them. */
class AudioEngineCaptureTest {
    private val platform = FakeAudioPlatform()
    private lateinit var switchThread: Thread
    private val switches = Executors.newSingleThreadExecutor { work -> Thread(work).also { switchThread = it } }

    /** Effectively never expires, so a cancelled connection must be woken to finish in time. */
    @Volatile private var connectTimeoutMs = TimeUnit.HOURS.toMillis(1)
    private val heard = LinkedBlockingQueue<String>()
    private val interruptions = CopyOnWriteArrayList<String>()
    private val routes = CopyOnWriteArrayList<AudioEngine.InputRouteState>()
    private var engine = createEngine(appPaused = false)

    private fun createEngine(appPaused: Boolean) = AudioEngine(platform, appPaused, switches) { connectTimeoutMs }.apply {
        onMicDataCallback = { heard.add(String(it)) }
        onAudioInterruptionCallback = { interruptions.add(it) }
        onAudioInputRouteCallback = { routes.add(it) }
    }

    @After fun tearDown() = engine.tearDown()

    // Pause

    @Test fun pauseWhileTheMicrophoneOpensKeepsItClosedUntilResume() {
        platform.onNextRecorderStart = { engine.pauseRecordingAndPlayer() }

        assertTrue(engine.startDictation())
        assertMicrophoneClosed()

        engine.resumeRecordingAndPlayer()
        assertHears("after resume")
    }

    @Test fun pauseWhileListingDevicesKeepsTheMicrophoneClosedUntilResume() {
        platform.onNextDeviceList = { engine.pauseRecordingAndPlayer() }

        assertTrue(engine.startDictation(WIRED_ID))
        assertTrue("A microphone opened in the background", platform.recorders.isEmpty())

        engine.resumeRecordingAndPlayer()
        assertEquals(WIRED.systemId, recorder().config.preferredInputId)
        assertHears("after resume")
    }

    @Test fun startingWhilePausedOpensOnResume() {
        engine.pauseRecordingAndPlayer()
        assertTrue(engine.startDictation())
        assertTrue(platform.recorders.isEmpty())
        assertTrue("Focus was taken in the background", platform.focusRequests.isEmpty())

        engine.resumeRecordingAndPlayer()
        assertHears("after resume")
        assertTrue(platform.focusRequests.single().isHeld)
    }

    @Test fun engineCreatedWhileTheAppIsPausedWaitsForResume() {
        engine = createEngine(appPaused = true)
        assertTrue(engine.startDictation())
        assertTrue(platform.recorders.isEmpty())

        engine.resumeRecordingAndPlayer()
        assertHears("after resume")
    }

    @Test fun voiceModeStartedWhilePausedOpensOnResume() {
        engine.pauseRecordingAndPlayer()
        assertTrue(engine.toggleRecording(true))
        assertTrue(platform.recorders.isEmpty())

        engine.resumeRecordingAndPlayer()
        assertTrue(recorder().config.voiceProcessing)
        assertEquals(Route.VOICE, platform.route)
    }

    @Test fun clientRestartCannotOpenTheMicrophoneWhilePaused() {
        engine.startDictation()
        engine.pauseRecordingAndPlayer()
        engine.restart()
        assertMicrophoneClosed()
    }

    @Test fun pauseWhileBluetoothConnectsClosesThePhoneMicAndReconnectsOnResume() {
        engine.startDictation(BUDS_ID)
        platform.awaitConnectionRequest(BUDS)

        engine.pauseRecordingAndPlayer()
        assertMicrophoneClosed() // Before the connection attempt has even noticed.
        finishSwitches()
        assertEquals(Route.NONE, platform.route)
        platform.connect(BUDS) // Too late to matter.
        assertMicrophoneClosed()

        engine.resumeRecordingAndPlayer()
        assertEquals(PHONE.systemId, recorder().config.preferredInputId)
        platform.awaitConnectionRequest(BUDS)
        platform.connect(BUDS)
        finishSwitches()
        assertRecordingFrom(BUDS_MIC)
    }

    @Test fun pauseWhileTheHeadsetMicrophoneOpensReleasesItsRoute() {
        engine.startDictation(BUDS_ID)
        platform.awaitConnectionRequest(BUDS)
        platform.onNextRecorderStart = { engine.pauseRecordingAndPlayer() }
        platform.connect(BUDS)
        finishSwitches()

        assertMicrophoneClosed()
        assertEquals(Route.NONE, platform.route)
    }

    @Test fun pauseWhileRecordingFromAHeadsetReleasesItsRoute() {
        recordFrom(BUDS_ID, BUDS)
        engine.pauseRecordingAndPlayer()
        assertMicrophoneClosed()
        assertEquals(Route.NONE, platform.route)
    }

    @Test fun inputChosenWhilePausedIsUsedOnResume() {
        engine.startDictation()
        engine.pauseRecordingAndPlayer()
        assertFalse(switchTo(WIRED_ID).switching)
        assertMicrophoneClosed()

        engine.resumeRecordingAndPlayer()
        assertEquals(WIRED.systemId, recorder().config.preferredInputId)
    }

    @Test fun everyPauseResumeAndStopOrderDuringAnOpenEndsInTheStateTheUserAskedFor() {
        val pause = "pause" to { engine.pauseRecordingAndPlayer() }
        val resume = "resume" to { engine.resumeRecordingAndPlayer() }
        val stop = "stop" to { engine.toggleRecording(false); Unit }
        val orders = listOf(
            listOf(pause), listOf(stop), listOf(pause, resume), listOf(pause, stop), listOf(stop, pause),
            listOf(pause, resume, pause), listOf(pause, resume, stop), listOf(pause, stop, resume),
            listOf(stop, pause, resume),
        )
        val openings = listOf<Pair<String, (() -> Unit) -> Unit>>(
            "device list" to { platform.onNextDeviceList = it },
            "recorder start" to { platform.onNextRecorderStart = it },
        )
        for (order in orders) {
            for ((moment, interruptAt) in openings) {
                val name = "${order.map { it.first }} during $moment"
                interruptAt { order.forEach { it.second() } }
                val stopped = order.contains(stop)
                val paused = order.last { it != stop || order.size == 1 } == pause

                assertEquals(name, !stopped, engine.startDictation(WIRED_ID))
                assertEquals(name, if (stopped || paused) 0 else 1, platform.openRecorders.size)

                engine.resumeRecordingAndPlayer()
                assertEquals("$name, then resume", if (stopped) 0 else 1, platform.openRecorders.size)
                assertEquals("$name leaked focus", !stopped, platform.focusRequests.any { it.isHeld })

                engine.toggleRecording(false)
                engine.releaseAudioSession()
                assertMicrophoneClosed()
            }
        }
    }

    // Stop

    @Test fun stopWhileBluetoothConnectsReleasesTheRouteAndStaysStopped() {
        engine.startDictation(BUDS_ID)
        platform.awaitConnectionRequest(BUDS)
        awaitSwitchThread("wait for the headset") { it == Thread.State.TIMED_WAITING }
        val drained = CountDownLatch(1)
        assertTrue(engine.stopRecordingAsync { drained.countDown() })
        assertTrue(drained.await(5, TimeUnit.SECONDS))
        finishSwitches()

        assertMicrophoneClosed()
        assertEquals(Route.NONE, platform.route)
        assertFalse("The chooser kept spinning", routes.last().switching)

        engine.pauseRecordingAndPlayer()
        engine.resumeRecordingAndPlayer()
        assertMicrophoneClosed()
        assertEquals(1, platform.recorders.size)
    }

    @Test fun cancelWhileTheHeadsetMicrophoneOpensReleasesTheRoute() {
        engine.startDictation(BUDS_ID)
        platform.awaitConnectionRequest(BUDS)
        platform.onNextRecorderStart = { engine.toggleRecording(false) }
        platform.connect(BUDS)
        finishSwitches()

        assertMicrophoneClosed()
        assertEquals(Route.NONE, platform.route)
        assertTrue(interruptions.isEmpty())
    }

    @Test fun stoppingAHeadsetRecordingDeliversBufferedAudioAndReleasesItsRoute() {
        recordFrom(BUDS_ID, BUDS)
        recorder().holdInBuffer("last word")
        val drained = CountDownLatch(1)
        engine.stopRecordingAsync { drained.countDown() }
        assertTrue(drained.await(5, TimeUnit.SECONDS))

        assertEquals("last word", heard.poll())
        assertEquals(Route.NONE, platform.route)
    }

    // Switching

    @Test fun speechKeepsRecordingFromThePhoneUntilTheHeadsetIsReady() {
        engine.startDictation()
        val phone = recorder()
        engine.switchDictationInput(BUDS_ID) {}
        platform.awaitConnectionRequest(BUDS)
        assertTrue(routes.last().switching)
        assertSame(phone, recorder())
        assertHears("while connecting")

        phone.holdInBuffer("just before the swap")
        platform.connect(BUDS)
        finishSwitches()
        assertEquals("just before the swap", heard.poll(5, TimeUnit.SECONDS))
        assertTrue(phone.isClosed)
        assertRecordingFrom(BUDS_MIC)
        assertHears("from the headset")
        assertEquals(BUDS_ID, routes.last().activeDevice?.id)
        assertFalse(routes.last().switching)
    }

    @Test fun routeReadWhileConnectingCannotBringTheSpinnerBackAfterAFailure() {
        engine.startDictation(BUDS_ID)
        platform.awaitConnectionRequest(BUDS)
        awaitSwitchThread("wait for the headset") { it == Thread.State.TIMED_WAITING }

        // Hold the first audio read inside its route lookup until the failure is ready to report.
        val lookingUp = CountDownLatch(1)
        platform.onNextDeviceList = {
            lookingUp.countDown()
            awaitSwitchThread("report the failure") { it == Thread.State.BLOCKED || !routes.last().switching }
        }
        recorder().hear("first words")
        assertTrue(lookingUp.await(5, TimeUnit.SECONDS))
        platform.connectThenDrop(BUDS)
        finishSwitches()
        assertEquals("first words", heard.poll(5, TimeUnit.SECONDS)) // The held read has reported.

        assertFalse("The chooser kept spinning", routes.last().switching)
        assertEquals(FallbackReason.CONNECT_FAILED, routes.last().fallbackReason)
    }

    @Test fun secondHeadsetChosenWhileTheFirstConnectsKeepsItsOwnRoute() {
        engine.startDictation()
        val first = LinkedBlockingQueue<AudioEngine.InputRouteState>()
        engine.switchDictationInput(BUDS_ID) { first.add(it) }
        platform.awaitConnectionRequest(BUDS)
        engine.switchDictationInput(CANS_ID) {}
        platform.awaitConnectionRequest(CANS)
        assertNull(first.poll(5, TimeUnit.SECONDS)!!.fallbackReason)
        assertEquals(Route.HEADSET, platform.route)

        platform.connect(CANS)
        finishSwitches()
        assertRecordingFrom(CANS_MIC)
    }

    @Test fun localInputChosenWhileAHeadsetConnectsWins() {
        engine.startDictation()
        engine.switchDictationInput(BUDS_ID) {}
        platform.awaitConnectionRequest(BUDS)

        assertEquals(WIRED_ID, switchTo(WIRED_ID).activeDevice?.id)
        platform.connect(BUDS)
        assertEquals(WIRED.systemId, recorder().config.preferredInputId)
        assertEquals(Route.NONE, platform.route)
    }

    @Test fun movingBetweenHeadsetsRecordsFromThePhoneInBetween() {
        recordFrom(BUDS_ID, BUDS)
        engine.switchDictationInput(CANS_ID) {}
        platform.awaitConnectionRequest(CANS)
        assertEquals(PHONE.systemId, recorder().config.preferredInputId)
        assertHears("in between")
        platform.connect(CANS)
        finishSwitches()
        assertRecordingFrom(CANS_MIC)
    }

    // Voice Mode shares the communication route

    @Test fun cancelledHeadsetConnectionCannotDropVoiceModesRoute() {
        val voiceModeStarted = CountDownLatch(1)
        platform.onNextHeadsetWaitEnd = { voiceModeStarted.await(5, TimeUnit.SECONDS) }
        engine.startDictation(BUDS_ID)
        platform.awaitConnectionRequest(BUDS)
        engine.toggleRecording(false)
        assertTrue(engine.toggleRecording(true))
        voiceModeStarted.countDown()
        finishSwitches()

        assertEquals(Route.VOICE, platform.route)
        assertTrue(recorder().config.voiceProcessing)
    }

    @Test fun cancelledDictationCannotClaimTheRouteAfterVoiceModeStarts() {
        platform.onNextHeadsetClaim = {
            engine.toggleRecording(false)
            engine.toggleRecording(true)
        }
        engine.startDictation(BUDS_ID)
        finishSwitches()

        assertFalse(platform.hasPendingConnection)
        assertEquals(Route.VOICE, platform.route)
    }

    @Test fun dictationReplacingVoiceModeLeavesCallAudio() {
        engine.toggleRecording(true)
        assertTrue(engine.startDictation())
        assertEquals(AudioSource.VOICE_RECOGNITION, recorder().config.audioSource)
        assertEquals(Route.NONE, platform.route)
    }

    @Test fun dictationReplacingPausedVoiceModeLeavesCallAudio() {
        engine.toggleRecording(true)
        engine.pauseRecordingAndPlayer()
        assertTrue(engine.startDictation())
        engine.resumeRecordingAndPlayer()
        assertEquals(AudioSource.VOICE_RECOGNITION, recorder().config.audioSource)
        assertEquals(Route.NONE, platform.route)
    }

    @Test fun staleClaimsAndReleasesNeverTouchANewerRoute() {
        val route = CommunicationRoute(platform)
        val stale = route.claimForDevice(BUDS.systemId) { true }
        route.claimForVoice()
        route.release(stale)
        assertEquals(Route.VOICE, platform.route)
        assertNull(route.claimForDevice(BUDS.systemId) { false })
        assertEquals(Route.VOICE, platform.route)

        val newer = route.claimForDevice(CANS.systemId) { true }
        route.release(stale)
        route.releaseVoice()
        assertEquals(Route.HEADSET, platform.route)
        route.release(newer)
        assertEquals(Route.NONE, platform.route)
    }

    // Failures

    @Test fun headsetMicrophoneThatCannotOpenFallsBackToThePhone() {
        engine.startDictation()
        platform.refuses = { it.audioSource == AudioSource.VOICE_COMMUNICATION }
        engine.switchDictationInput(BUDS_ID) {}
        platform.awaitConnectionRequest(BUDS)
        platform.connect(BUDS)
        finishSwitches()

        assertEquals(FallbackReason.CONNECT_FAILED, routes.last().fallbackReason)
        assertEquals(PHONE_ID, routes.last().activeDevice?.id)
        assertEquals(Route.NONE, platform.route)
        assertHears("from the phone")
    }

    @Test fun headsetThatNeverConnectsKeepsRecordingFromThePhone() {
        connectTimeoutMs = 0
        engine.startDictation(BUDS_ID)
        finishSwitches()

        assertEquals(FallbackReason.CONNECT_FAILED, routes.last().fallbackReason)
        assertFalse(routes.last().switching)
        assertEquals(Route.NONE, platform.route)
        assertEquals(1, platform.recorders.size)
        assertHears("from the phone")
    }

    @Test fun absentHeadsetKeepsRecordingAndReportsTheFailure() {
        engine.startDictation()
        platform.unplug(BUDS, BUDS_MIC)
        assertEquals(FallbackReason.CONNECT_FAILED, switchTo(BUDS_ID).fallbackReason)
        assertHears("from the phone")
        assertEquals(1, platform.recorders.size)
    }

    @Test fun headsetLostWhileRecordingFallsBackToThePhone() {
        recordFrom(BUDS_ID, BUDS)
        platform.unplug(BUDS, BUDS_MIC)
        finishSwitches()

        assertEquals(FallbackReason.DISCONNECTED, routes.last().fallbackReason)
        assertEquals(PHONE.systemId, recorder().config.preferredInputId)
        assertEquals(Route.NONE, platform.route)
        assertHears("from the phone")
    }

    @Test fun inputLostWhileItsMicrophoneOpensFallsBackToThePhone() {
        engine.startDictation()
        platform.onNextRecorderStart = { platform.unplug(WIRED) }
        switchTo(WIRED_ID)
        finishSwitches()
        assertEquals(FallbackReason.DISCONNECTED, routes.last().fallbackReason)
        assertEquals(PHONE.systemId, recorder().config.preferredInputId)
    }

    @Test fun phoneMicThatCannotOpenFallsBackToTheDefaultInput() {
        engine.startDictation(WIRED_ID)
        platform.refuses = { it.preferredInputId == PHONE.systemId }
        platform.unplug(WIRED)
        finishSwitches()
        assertNull(recorder().config.preferredInputId)
        assertTrue(interruptions.isEmpty())
    }

    @Test fun failedStartThrowsAndReleasesFocus() {
        platform.refuses = { true }
        assertThrows(RuntimeException::class.java) { engine.startDictation() }
        assertFalse(platform.focusRequests.single().isHeld)
        platform.refuses = { false }
        engine.resumeRecordingAndPlayer()
        assertMicrophoneClosed()
    }

    @Test fun failedReopenOnResumeEndsTheSessionAndTellsTheClient() {
        engine.startDictation()
        engine.pauseRecordingAndPlayer()
        platform.refuses = { true }
        engine.resumeRecordingAndPlayer()
        assertEquals(listOf("blocked"), interruptions.toList())

        platform.refuses = { false }
        engine.resumeRecordingAndPlayer()
        assertMicrophoneClosed()
    }

    @Test fun failureAfterEveryInputIsRefusedEndsTheSessionOnce() {
        engine.startDictation()
        platform.refuses = { true }
        assertNull(switchTo(WIRED_ID).activeDevice)
        assertEquals(listOf("blocked"), interruptions.toList())
        assertMicrophoneClosed()
    }

    // Existing behavior

    @Test fun systemDefaultOpensBeforeListingDevices() {
        var listsBeforeOpening = -1
        platform.onNextRecorderStart = { listsBeforeOpening = platform.deviceLists }
        engine.startDictation()
        assertEquals(0, listsBeforeOpening)
        assertEquals(AudioSource.VOICE_RECOGNITION, recorder().config.audioSource)
    }

    @Test fun resumingDoesNotTakeFocusBackFromMusic() {
        engine.startDictation()
        engine.pauseRecordingAndPlayer()
        engine.resumeRecordingAndPlayer()
        assertEquals(1, platform.focusRequests.size)
    }

    @Test fun microphoneSilencedBeforeAPauseReportsRecoveryAfterIt() {
        platform.silenced = true
        engine.startDictation()
        engine.pauseRecordingAndPlayer()
        platform.silenced = false
        engine.resumeRecordingAndPlayer()
        assertEquals(listOf("capture_paused", "capture_resumed"), interruptions.toList())
        assertHears("after recovery")
    }

    private fun recorder(): FakeRecorder = platform.openRecorders.single()

    private fun recordFrom(inputId: String, headset: RawAudioDevice) {
        engine.startDictation(inputId)
        platform.awaitConnectionRequest(headset)
        platform.connect(headset)
        finishSwitches()
    }

    private fun switchTo(inputId: String?): AudioEngine.InputRouteState {
        val result = LinkedBlockingQueue<AudioEngine.InputRouteState>()
        engine.switchDictationInput(inputId) { result.add(it) }
        return checkNotNull(result.poll(5, TimeUnit.SECONDS)) { "Switch to $inputId never finished" }
    }

    /** Waits for everything queued on the switch worker, including attempts that were cancelled. */
    private fun finishSwitches() {
        switches.submit {}.get(5, TimeUnit.SECONDS)
    }

    private fun awaitSwitchThread(action: String, condition: (Thread.State) -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (!condition(switchThread.state)) {
            check(System.nanoTime() < deadline) { "The switch never got to $action" }
            Thread.yield()
        }
    }

    private fun assertHears(speech: String) {
        recorder().hear(speech)
        assertEquals(speech, heard.poll(5, TimeUnit.SECONDS))
    }

    private fun assertRecordingFrom(headsetMic: RawAudioDevice) {
        assertEquals(headsetMic.systemId, recorder().config.preferredInputId)
        assertEquals(AudioSource.VOICE_COMMUNICATION, recorder().config.audioSource)
        assertEquals(Route.HEADSET, platform.route)
    }

    private fun assertMicrophoneClosed() {
        assertFalse(engine.isRecording)
        assertTrue("A microphone is open", platform.openRecorders.isEmpty())
    }
}
