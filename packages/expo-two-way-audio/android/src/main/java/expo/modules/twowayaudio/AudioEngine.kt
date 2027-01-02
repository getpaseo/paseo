import android.content.Context
import android.media.MediaRecorder
import android.util.Log
import expo.modules.twowayaudio.AndroidAudioPlatform
import expo.modules.twowayaudio.AudioInputDevice
import expo.modules.twowayaudio.AudioInputDeviceCatalog
import expo.modules.twowayaudio.AudioInputDeviceKind
import expo.modules.twowayaudio.AudioPlatform
import expo.modules.twowayaudio.AudioRecorder
import expo.modules.twowayaudio.CommunicationRoute
import expo.modules.twowayaudio.FocusRequest
import expo.modules.twowayaudio.RawAudioDevice
import expo.modules.twowayaudio.RecorderConfig
import java.util.LinkedList
import java.util.Queue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.pow

private const val BT_SCO_CONNECT_TIMEOUT_MS = 2500L
private const val BT_BLE_CONNECT_TIMEOUT_MS = 3500L

class AudioEngine internal constructor(
    private val platform: AudioPlatform,
    appPaused: Boolean,
    private val executorServiceSwitch: ExecutorService,
    private val headsetConnectTimeoutMs: (RawAudioDevice) -> Long = {
        if (it.isBluetoothLe) BT_BLE_CONNECT_TIMEOUT_MS else BT_SCO_CONNECT_TIMEOUT_MS
    },
) {
    constructor(context: Context, appPaused: Boolean = false) :
        this(AndroidAudioPlatform(context), appPaused, Executors.newSingleThreadExecutor())

    private val STOP_DRAIN_TIMEOUT_MS = 250L
    private val SWITCH_DRAIN_WAIT_MS = 600L

    enum class FallbackReason(val wireValue: String) {
        DISCONNECTED("disconnected"),
        CONNECT_FAILED("connect_failed"),
    }

    data class InputRouteState(
        val activeDevice: AudioInputDevice?,
        val switching: Boolean,
        val fallbackReason: FallbackReason? = null,
        val targetDevice: AudioInputDevice? = null,
    ) {
        fun toMap(): Map<String, Any?> = mapOf(
            "activeDevice" to activeDevice?.toMap(),
            "switching" to switching,
            "fallbackReason" to fallbackReason?.wireValue,
            "targetDevice" to targetDevice?.toMap(),
        )
    }

    private enum class CaptureMode { CONVERSATION, DICTATION }

    /**
     * What the user asked for. It outlives pauses and input switches; only stop, Voice Mode focus
     * loss and a fatal failure end it.
     */
    private class CaptureSession(val mode: CaptureMode, var inputDeviceId: String?) {
        /** Reopening after a pause must not take focus back from music the user resumed. */
        var hasRequestedFocus = false

        /** Whether the client was last told that Android silences this session's microphone. */
        @Volatile var silenced = false
    }

    /** One try at opening or switching capture. It may go live only while it is [currentAttempt]. */
    private class CaptureAttempt(val session: CaptureSession) {
        val inputDeviceId = session.inputDeviceId

        /** True while the phone microphone covers for a headset that is still connecting. */
        @Volatile var connecting = false
        @Volatile var target: AudioInputDevice? = null
        private val wakeUp = CountDownLatch(1)

        fun wake() = wakeUp.countDown()

        /** Returns when woken by a connection or cancellation, or after [timeoutMs]. */
        fun awaitWake(timeoutMs: Long) {
            wakeUp.await(timeoutMs, TimeUnit.MILLISECONDS)
        }
    }

    private class LiveCapture(
        val session: CaptureSession,
        val recorder: AudioRecorder,
        /** The input this capture was opened for. Null follows the system default. */
        @Volatile var selectedInput: AudioInputDevice?,
        /** Held for as long as this capture records through a Bluetooth headset. */
        val route: CommunicationRoute.Claim?,
    ) {
        var draining = false
        val drainCompletions = mutableListOf<() -> Unit>()
    }

    // The capture lifecycle, guarded by captureLock. Slow work (opening a recorder, waiting for
    // Bluetooth) stays outside the lock, so pause and stop always take effect immediately.
    private val captureLock = Any()
    private var session: CaptureSession? = null
    private var appPaused = appPaused
    private var currentAttempt: CaptureAttempt? = null
    @Volatile private var liveCapture: LiveCapture? = null

    private val eventOrderLock = Any()

    /**
     * Held from observing the route until it is published, so a slow device lookup cannot publish
     * over a newer state. Take it before captureLock, never while holding it.
     */
    private val routeReportLock = Any()
    private val route = CommunicationRoute(platform)
    private var focusRequest: FocusRequest? = null
    private val audioSampleQueue: Queue<ByteArray> = LinkedList()
    private val executorServiceMicrophone = Executors.newFixedThreadPool(1)
    private val executorServicePlayback = Executors.newFixedThreadPool(1)
    private var lastReportedDevices: List<AudioInputDevice> = emptyList()
    @Volatile private var lastReportedRoute: InputRouteState? = null
    private var bridgeWindowStartedAtMs = System.currentTimeMillis()
    private var micEvents = 0
    private var micBytes = 0L
    private var playbackEvents = 0
    private var playbackQueuedBytes = 0L
    private var playbackWrites = 0
    private var playbackWriteBytes = 0L

    val isRecording: Boolean
        get() = liveCapture != null
    var isPlaying = false

    // Callbacks
    var onMicDataCallback: ((ByteArray) -> Unit)? = null
    var onInputVolumeCallback: ((Float) -> Unit)? = null
    var onOutputVolumeCallback: ((Float) -> Unit)? = null
    var onAudioInterruptionCallback: ((String) -> Unit)? = null
    var onAudioInputDevicesCallback: ((List<AudioInputDevice>) -> Unit)? = null
    var onAudioInputRouteCallback: ((InputRouteState) -> Unit)? = null

    init {
        platform.start(object : AudioPlatform.Listener {
            override fun onInputDevicesChanged() = handleInputDevicesChanged()
            override fun onRecorderSilenced(sessionId: Int, silenced: Boolean) {
                val capture = liveCapture ?: return
                if (capture.recorder.sessionId == sessionId) setCaptureSilenced(capture, silenced)
            }
        })
    }

    private fun flushBridgeStats(reason: String) {
        val now = System.currentTimeMillis()
        val elapsedMs = now - bridgeWindowStartedAtMs
        if (elapsedMs < 1000) {
            return
        }
        Log.d(
            "AudioEngine",
            "[bridge] $reason mic=$micEvents" +
                "ev/${micBytes}B playbackQueue=$playbackEvents" +
                "ev/${playbackQueuedBytes}B playbackWrites=$playbackWrites" +
                "ev/${playbackWriteBytes}B windowMs=$elapsedMs"
        )
        bridgeWindowStartedAtMs = now
        micEvents = 0
        micBytes = 0
        playbackEvents = 0
        playbackQueuedBytes = 0
        playbackWrites = 0
        playbackWriteBytes = 0
    }

    fun getInputDevices(): List<AudioInputDevice> {
        val devices = platform.readInputDevices().devices
        lastReportedDevices = devices
        return devices
    }

    fun getActiveInputDevice(): AudioInputDevice? {
        val capture = liveCapture ?: return platform.readInputDevices().defaultDevice()
        return readRoutedDevice(capture) ?: lastReportedRoute?.activeDevice
    }

    private fun readRoutedDevice(capture: LiveCapture): AudioInputDevice? {
        val routed = capture.recorder.routedDevice ?: return null
        return platform.readInputDevices().resolveRoutedDevice(routed)
    }

    private fun currentRouteState(): InputRouteState =
        InputRouteState(getActiveInputDevice(), switching = false)

    private fun emitRouteState(state: InputRouteState, force: Boolean = false) {
        if (!force && lastReportedRoute == state) return
        lastReportedRoute = state
        onAudioInputRouteCallback?.invoke(state)
    }

    /** Reports the microphone Android actually picked for a running dictation. */
    private fun reportRoutedDevice(capture: LiveCapture): Unit = synchronized(routeReportLock) {
        val connecting = synchronized(captureLock) {
            if (liveCapture !== capture || capture.draining) return
            if (session?.mode != CaptureMode.DICTATION) return
            currentAttempt?.takeIf { it.connecting }
        }
        val routed = readRoutedDevice(capture) ?: return
        emitRouteState(
            InputRouteState(routed, switching = connecting != null, targetDevice = connecting?.target),
        )
    }

    private fun handleInputDevicesChanged() {
        val devices = platform.readInputDevices().devices
        if (devices != lastReportedDevices) {
            lastReportedDevices = devices
            onAudioInputDevicesCallback?.invoke(devices)
        }
        route.refreshVoice()
        fallBackIfInputLost()
    }

    /**
     * Give the complete communication session back once we are neither recording nor playing.
     * Focus pauses the user's music, while MODE_IN_COMMUNICATION and the selected communication
     * device can leave Bluetooth earbuds on their narrow-band call route after capture stops.
     */
    fun releaseAudioSession() {
        val capturing = synchronized(captureLock) { session != null || liveCapture != null }
        if (capturing || isPlaying) {
            return
        }
        abandonAudioFocus()
        platform.player.pause()
        route.releaseVoice()
    }

    /**
     * Take the audio session back before playing, mirroring iOS `activateAudioSessionIfNeeded()`.
     *
     * `releaseAudioSession()` abandons focus and pauses the track once we go idle, so a playback
     * turn that starts after that release has to reclaim both. Without this, the assistant's
     * response plays with no focus held and competes with whatever the user is listening to.
     * A null [focusRequest] is what "we released" looks like, so it is the guard against
     * re-requesting focus mid-turn.
     *
     * Focus is best effort here, and deliberately not fatal. `playPCMData` is fire-and-forget
     * from JS — `playAudio()` settles on a duration timer, not on a native ack — so refusing to
     * queue would report a chunk as played that nobody heard. Playing unfocused is what this
     * path did before the session was ever released, and it is the better failure. Leaving the
     * request outstanding instead of abandoning it is also what lets a delayed grant arrive
     * later through the listener, which is the point of `setAcceptsDelayedFocusGain(true)`.
     */
    private fun acquireAudioSessionIfNeeded() {
        if (focusRequest != null) {
            return
        }
        route.claimForVoice()
        requestAudioFocus(synchronized(captureLock) { session?.mode } ?: CaptureMode.CONVERSATION)
        platform.player.play()
    }

    private fun requestAudioFocus(mode: CaptureMode): Boolean {
        abandonAudioFocus()
        lateinit var request: FocusRequest
        request = platform.createFocusRequest {
            if (focusRequest === request) handleAudioFocusBlocked(mode)
        }
        focusRequest = request
        return request.request()
    }

    private fun abandonAudioFocus() {
        focusRequest?.abandon()
        focusRequest = null
    }

    private fun handleAudioFocusBlocked(mode: CaptureMode) {
        // Focus governs playback. Dictation keeps its AudioRecord alive; Android's
        // recording configuration reports real input silencing and restores it after calls.
        if (mode == CaptureMode.DICTATION) {
            stopPlayback()
            abandonAudioFocus()
            return
        }
        val capture = synchronized(captureLock) {
            if (session?.mode != CaptureMode.CONVERSATION) {
                null
            } else {
                endSessionLocked()
                detachCaptureLocked()
            }
        }
        capture?.let(::discard)
        abandonAudioFocus()
        platform.player.pause()
        route.releaseVoice()
        audioSampleQueue.clear()
        isPlaying = false
        onOutputVolumeCallback?.invoke(0.0F)
        onAudioInterruptionCallback?.invoke("blocked")
    }

    // region Capture lifecycle

    private fun canGoLiveLocked(attempt: CaptureAttempt): Boolean =
        session === attempt.session && !appPaused && currentAttempt === attempt

    private fun isCurrent(attempt: CaptureAttempt): Boolean =
        synchronized(captureLock) { canGoLiveLocked(attempt) }

    /** Replaces any attempt in progress. Null while the app is paused; resume opens the session. */
    private fun beginAttemptLocked(session: CaptureSession): CaptureAttempt? {
        cancelAttemptLocked()
        if (!appPaused) currentAttempt = CaptureAttempt(session)
        return currentAttempt
    }

    /** Returns whether a Bluetooth connection was in progress. */
    private fun cancelAttemptLocked(): Boolean {
        val cancelled = currentAttempt
        currentAttempt = null
        cancelled?.wake()
        return cancelled?.connecting == true
    }

    /** Returns whether a Bluetooth connection was in progress. */
    private fun endSessionLocked(): Boolean {
        session = null
        return cancelAttemptLocked()
    }

    private fun detachCaptureLocked(): LiveCapture? = liveCapture.also { liveCapture = null }

    fun startDictation(inputDeviceId: String? = null): Boolean =
        startCapture(CaptureMode.DICTATION, inputDeviceId)

    fun toggleRecording(value: Boolean): Boolean {
        if (value) return startCapture(CaptureMode.CONVERSATION, inputDeviceId = null)
        stopImmediately()
        return false
    }

    /**
     * Returns whether the requested session is active. A start while the app is paused counts: the
     * permission dialog can report its result just before the activity resumes.
     */
    private fun startCapture(mode: CaptureMode, inputDeviceId: String?): Boolean {
        val requested = CaptureSession(mode, inputDeviceId)
        val (attempt, replaced, previousMode) = synchronized(captureLock) {
            val live = liveCapture
            val previousMode = session?.mode
            if (live != null && !live.draining && previousMode == mode) return true
            session = requested
            Triple(beginAttemptLocked(requested), detachCaptureLocked(), previousMode)
        }
        replaced?.let(::discard)
        if (mode == CaptureMode.DICTATION && previousMode == CaptureMode.CONVERSATION) {
            route.releaseVoice { synchronized(captureLock) { session === requested } }
        }
        if (attempt != null) {
            try {
                openCapture(attempt)
            } catch (e: Exception) {
                if (endFailedSession(attempt)) {
                    releaseAudioSession()
                    throw e
                }
                Log.w("AudioEngine", "Ignored a failure from a replaced capture start", e)
            }
        }
        return synchronized(captureLock) { session === requested }
    }

    fun stopRecordingAsync(onComplete: () -> Unit): Boolean {
        val (wasConnecting, draining) = synchronized(captureLock) {
            Pair(endSessionLocked(), beginDrainLocked(onComplete))
        }
        draining?.recorder?.stop()
        if (wasConnecting) reportConnectionCancelled()
        return draining != null
    }

    private fun stopImmediately() {
        val (wasConnecting, capture) = synchronized(captureLock) {
            Pair(endSessionLocked(), detachCaptureLocked())
        }
        capture?.let(::discard)
        if (wasConnecting) reportConnectionCancelled()
    }

    private fun reportConnectionCancelled() = synchronized(routeReportLock) {
        emitRouteState(InputRouteState(lastReportedRoute?.activeDevice, switching = false))
    }

    /** Closes the microphone immediately and keeps the session for [resumeRecordingAndPlayer]. */
    fun pauseRecordingAndPlayer() {
        val (wasConnecting, capture) = synchronized(captureLock) {
            appPaused = true
            Pair(cancelAttemptLocked(), detachCaptureLocked())
        }
        capture?.let(::discard)
        if (wasConnecting) reportConnectionCancelled()
        platform.player.pause()
    }

    fun resumeRecordingAndPlayer() {
        synchronized(captureLock) { appPaused = false }
        restart()
    }

    /**
     * Reopens whatever was live, unless the app is paused. Only take the session back if something
     * was actually live: the activity lifecycle listener calls this on every onResume, and
     * requesting focus unconditionally would pause the user's music every time the app opens.
     */
    fun restart() {
        val (mode, attempt) = synchronized(captureLock) {
            if (appPaused) return
            val wanted = session
            val isClosed = liveCapture == null && currentAttempt == null
            Pair(wanted?.mode, if (wanted != null && isClosed) beginAttemptLocked(wanted) else null)
        }
        if (attempt != null) {
            try {
                if (openCapture(attempt) && mode == CaptureMode.CONVERSATION) platform.player.play()
            } catch (e: Exception) {
                failCapture(attempt, e)
            }
            return
        }
        if (!isPlaying || mode == CaptureMode.DICTATION) return
        route.claimForVoice()
        if (!requestAudioFocus(CaptureMode.CONVERSATION)) {
            handleAudioFocusBlocked(CaptureMode.CONVERSATION)
            return
        }
        platform.player.play()
    }

    /** Opens the session's microphone. Returns false when something replaced [attempt]. */
    private fun openCapture(attempt: CaptureAttempt): Boolean {
        val opened = when (attempt.session.mode) {
            CaptureMode.CONVERSATION -> openConversation(attempt)
            CaptureMode.DICTATION -> openDictation(attempt)
        }
        // A stop that raced this open already released the audio session; give back what we took since.
        if (!opened) releaseAudioSession()
        return opened
    }

    private fun openConversation(attempt: CaptureAttempt): Boolean {
        if (!route.claimForVoice { isCurrent(attempt) }) return false
        if (!requestAudioFocus(CaptureMode.CONVERSATION)) {
            handleAudioFocusBlocked(CaptureMode.CONVERSATION)
            return false
        }
        val config = RecorderConfig(MediaRecorder.AudioSource.VOICE_COMMUNICATION, voiceProcessing = true)
        return open(attempt, config, selectedInput = null) && finish(attempt)
    }

    private fun openDictation(attempt: CaptureAttempt): Boolean {
        if (!attempt.session.hasRequestedFocus) {
            attempt.session.hasRequestedFocus = true
            if (!requestAudioFocus(CaptureMode.DICTATION)) handleAudioFocusBlocked(CaptureMode.DICTATION)
        }
        val inputId = attempt.inputDeviceId
        if (inputId == null) {
            // System default opens without listing devices first.
            return open(attempt, recognition(), selectedInput = null) && settle(attempt) != null
        }
        val catalog = platform.readInputDevices()
        val input = catalog.findDevice(inputId)
        if (input != null && input.kind != AudioInputDeviceKind.BLUETOOTH) {
            return open(attempt, recognition(catalog.findInputSystemId(inputId)), input) &&
                settle(attempt, input) != null
        }
        // Start on the phone mic so no opening speech is lost while a headset connects, or while a
        // disconnected one stays away.
        attempt.connecting = input != null
        attempt.target = input
        if (!openPhoneMic(attempt, catalog)) return false
        if (input == null) return settle(attempt) != null
        reportConnecting(attempt)
        launchSwitch(attempt) { switchToBluetooth(attempt, inputId) }
        return true
    }

    fun switchDictationInput(inputDeviceId: String?, onComplete: (InputRouteState) -> Unit) {
        val target = inputDeviceId?.let { platform.readInputDevices().findDevice(it) }
        val isBluetooth = AudioInputDeviceCatalog.isBluetoothDeviceId(inputDeviceId)
        val attempt = synchronized(captureLock) {
            session?.takeIf { it.mode == CaptureMode.DICTATION }?.let { dictation ->
                dictation.inputDeviceId = inputDeviceId
                beginAttemptLocked(dictation)?.also {
                    it.connecting = isBluetooth
                    it.target = target
                }
            }
        }
        if (attempt == null) {
            onComplete(currentRouteState())
            return
        }
        if (isBluetooth) reportConnecting(attempt)
        launchSwitch(attempt, onComplete) {
            if (inputDeviceId != null && isBluetooth) {
                switchToBluetooth(attempt, inputDeviceId)
            } else {
                switchToLocalInput(attempt)
            }
        }
    }

    private fun reportConnecting(attempt: CaptureAttempt): Unit = synchronized(routeReportLock) {
        val active = liveCapture?.let(::readRoutedDevice) ?: lastReportedRoute?.activeDevice
        if (!isCurrent(attempt)) return
        emitRouteState(InputRouteState(active, switching = true, targetDevice = attempt.target), force = true)
    }

    /** [switch] returns null when something replaced [attempt], and throws when no microphone opens. */
    private fun launchSwitch(
        attempt: CaptureAttempt,
        onComplete: (InputRouteState) -> Unit = {},
        switch: () -> InputRouteState?,
    ) {
        executorServiceSwitch.execute {
            val state = try {
                switch() ?: currentRouteState()
            } catch (e: Exception) {
                failCapture(attempt, e)
                InputRouteState(activeDevice = null, switching = false)
            }
            onComplete(state)
        }
    }

    private fun switchToLocalInput(attempt: CaptureAttempt): InputRouteState? {
        val catalog = platform.readInputDevices()
        val inputId = attempt.inputDeviceId
        val input = inputId?.let { catalog.findDevice(it) }
        if (inputId != null && input == null) {
            return fallBackToPhoneMic(attempt, FallbackReason.DISCONNECTED, target = null)
        }
        val preferredId = input?.let { catalog.findInputSystemId(it.id) }
        val live = synchronized(captureLock) {
            if (!canGoLiveLocked(attempt)) return null
            liveCapture?.takeUnless { it.draining }
        }
        val wanted = input ?: catalog.defaultDevice()
        if (live != null && live.route == null && wanted != null && readRoutedDevice(live)?.id == wanted.id) {
            // Already recording from this input: update the preference without dropping frames.
            live.recorder.preferInput(preferredId)
            live.selectedInput = input
            return settle(attempt, input)
        }
        val opened = try {
            drainForSwitch(attempt) && open(attempt, recognition(preferredId), input)
        } catch (e: Exception) {
            Log.w("AudioEngine", "Could not open ${input?.id ?: "the default input"}", e)
            return fallBackToPhoneMic(attempt, FallbackReason.CONNECT_FAILED, input)
        }
        return if (opened) settle(attempt, input) else null
    }

    private fun switchToBluetooth(attempt: CaptureAttempt, inputId: String): InputRouteState? {
        val catalog = platform.readInputDevices()
        val input = catalog.findDevice(inputId) ?: attempt.target
        val headset = catalog.findCommunicationDevice(inputId)
            ?: return fallBackToPhoneMic(attempt, FallbackReason.CONNECT_FAILED, input)
        val current = liveCapture?.route
        if (current != null && current.deviceId == headset.systemId && route.isConnected(current)) {
            return settle(attempt, input)
        }

        // Speech keeps recording from the phone while the headset connects.
        if (!recordFromPhoneMic(attempt, catalog)) return null
        val claim = connectHeadset(attempt, headset)
            ?: return settle(attempt, input, fallbackReason = FallbackReason.CONNECT_FAILED)
        val opened = try {
            val headsetInputId = platform.readInputDevices().findInputSystemId(inputId)
            val config = RecorderConfig(MediaRecorder.AudioSource.VOICE_COMMUNICATION, headsetInputId)
            drainForSwitch(attempt) && open(attempt, config, input, claim)
        } catch (e: Exception) {
            Log.w("AudioEngine", "Could not open the headset microphone", e)
            route.release(claim)
            return fallBackToPhoneMic(attempt, FallbackReason.CONNECT_FAILED, input)
        }
        if (!opened) {
            route.release(claim)
            return null
        }
        if (!route.isConnected(claim)) return fallBackToPhoneMic(attempt, FallbackReason.DISCONNECTED, input)
        return settle(attempt, input)
    }

    /** Returns the connected route, or null after releasing it on failure or cancellation. */
    private fun connectHeadset(attempt: CaptureAttempt, headset: RawAudioDevice): CommunicationRoute.Claim? {
        val changes = platform.observeCommunicationDevice { if (it == headset.systemId) attempt.wake() }
        var connected = false
        var claim: CommunicationRoute.Claim? = null
        try {
            claim = route.claimForDevice(headset.systemId) { isCurrent(attempt) } ?: return null
            if (!route.isConnected(claim)) attempt.awaitWake(headsetConnectTimeoutMs(headset))
            connected = isCurrent(attempt) && route.isConnected(claim)
        } finally {
            changes.close()
            if (!connected) route.release(claim)
        }
        return claim.takeIf { connected }
    }

    /** Falls back when the chosen input disappears while recording. An attempt handles its own. */
    private fun fallBackIfInputLost() {
        val selected = liveCapture?.selectedInput ?: return
        if (platform.readInputDevices().findDevice(selected.id) != null) return
        val attempt = synchronized(captureLock) {
            val live = liveCapture
            val dictation = session
            if (currentAttempt != null || dictation?.mode != CaptureMode.DICTATION) return
            if (live == null || live.draining || live.selectedInput != selected) return
            beginAttemptLocked(dictation)
        } ?: return
        launchSwitch(attempt) { fallBackToPhoneMic(attempt, FallbackReason.DISCONNECTED, selected) }
    }

    private fun fallBackToPhoneMic(
        attempt: CaptureAttempt,
        reason: FallbackReason,
        target: AudioInputDevice?,
    ): InputRouteState? {
        if (!recordFromPhoneMic(attempt, platform.readInputDevices())) return null
        return settle(attempt, target, reason)
    }

    /** Keeps a working local recording going on the phone mic, or replaces any other one with it. */
    private fun recordFromPhoneMic(attempt: CaptureAttempt, catalog: AudioInputDeviceCatalog): Boolean {
        val live = synchronized(captureLock) {
            if (!canGoLiveLocked(attempt)) return false
            liveCapture?.takeUnless { it.draining }
        }
        val selected = live?.selectedInput
        val inputWorks = selected == null || catalog.findDevice(selected.id) != null
        if (live != null && live.route == null && inputWorks) {
            live.recorder.preferInput(catalog.findInputSystemId(AudioInputDeviceCatalog.BUILTIN_ID))
            live.selectedInput = catalog.builtInDevice()
            return true
        }
        return drainForSwitch(attempt) && openPhoneMic(attempt, catalog)
    }

    private fun openPhoneMic(attempt: CaptureAttempt, catalog: AudioInputDeviceCatalog): Boolean {
        val phone = catalog.builtInDevice()
        if (phone != null) {
            try {
                return open(attempt, recognition(catalog.findInputSystemId(phone.id)), phone)
            } catch (e: Exception) {
                Log.w("AudioEngine", "Could not open the phone mic; trying the default input", e)
            }
        }
        return open(attempt, recognition(), selectedInput = null)
    }

    private fun recognition(preferredInputId: Int? = null) =
        RecorderConfig(MediaRecorder.AudioSource.VOICE_RECOGNITION, preferredInputId)

    /**
     * Opens a recorder and makes it live. This is the only way a recorder goes live. Returns false
     * when pause, stop or another attempt got there first.
     */
    private fun open(
        attempt: CaptureAttempt,
        config: RecorderConfig,
        selectedInput: AudioInputDevice?,
        claim: CommunicationRoute.Claim? = null,
    ): Boolean {
        if (!isCurrent(attempt)) return false
        val recorder = platform.createRecorder(config)
        val capture = LiveCapture(attempt.session, recorder, selectedInput, claim)
        var isLive = false
        try {
            if (isCurrent(attempt)) {
                val isDictation = attempt.session.mode == CaptureMode.DICTATION
                recorder.start(if (isDictation) ({ reportRoutedDevice(capture) }) else null)
                isLive = synchronized(captureLock) {
                    canGoLiveLocked(attempt).also { if (it) liveCapture = capture }
                }
            }
        } finally {
            if (!isLive) recorder.release()
        }
        if (!isLive) return false
        setCaptureSilenced(capture, recorder.isSilenced)
        startMicSampleTap(capture)
        return true
    }

    /** Ends an attempt whose work is done. Returns false when something replaced it. */
    private fun finish(attempt: CaptureAttempt): Boolean = synchronized(captureLock) {
        canGoLiveLocked(attempt).also { if (it) currentAttempt = null }
    }

    /** Finishes [attempt] and reports the microphone in use. Null when something replaced it. */
    private fun settle(
        attempt: CaptureAttempt,
        target: AudioInputDevice? = null,
        fallbackReason: FallbackReason? = null,
    ): InputRouteState? {
        val state = synchronized(routeReportLock) {
            val capture = synchronized(captureLock) {
                if (!finish(attempt)) return null
                liveCapture ?: return null
            }
            val active = readRoutedDevice(capture) ?: if (capture.route != null) {
                // Android has not confirmed the headset yet; the routing listener will.
                lastReportedRoute?.activeDevice
            } else {
                capture.selectedInput ?: platform.readInputDevices().defaultDevice()
            }
            InputRouteState(active, switching = false, fallbackReason, target)
                .also { emitRouteState(it, force = true) }
        }
        // Device removals were left to the attempt until now, so catch one that just happened.
        fallBackIfInputLost()
        return state
    }

    /** Ends the session because [attempt] could not open any microphone. */
    private fun endFailedSession(attempt: CaptureAttempt): Boolean {
        val capture = synchronized(captureLock) {
            if (!canGoLiveLocked(attempt)) return false
            endSessionLocked()
            detachCaptureLocked()
        }
        capture?.let(::discard)
        return true
    }

    private fun failCapture(attempt: CaptureAttempt, cause: Exception) {
        Log.e("AudioEngine", "Could not open a microphone", cause)
        if (endFailedSession(attempt)) reportCaptureBlocked()
    }

    private fun reportCaptureBlocked() = platform.runOnMain {
        releaseAudioSession()
        onAudioInterruptionCallback?.invoke("blocked")
    }

    private fun discard(capture: LiveCapture) {
        capture.recorder.stop()
        finishCapture(capture)
    }

    private fun finishCapture(capture: LiveCapture) {
        route.release(capture.route)
        synchronized(eventOrderLock) {
            onInputVolumeCallback?.invoke(0.0F)
            for (completion in capture.drainCompletions) {
                completion()
            }
        }
    }

    /** Lets the microphone thread flush buffered audio before the recorder closes. */
    private fun beginDrainLocked(onComplete: () -> Unit): LiveCapture? = liveCapture?.also {
        it.draining = true
        it.drainCompletions.add(onComplete)
    }

    /**
     * Flushes and closes the live recorder so a new one can open, without ending the session.
     * Returns false when something replaced [attempt].
     */
    private fun drainForSwitch(attempt: CaptureAttempt): Boolean {
        val drained = CountDownLatch(1)
        val capture = synchronized(captureLock) {
            if (!canGoLiveLocked(attempt)) return false
            beginDrainLocked { drained.countDown() }
        } ?: return true
        capture.recorder.stop()
        if (!drained.await(SWITCH_DRAIN_WAIT_MS, TimeUnit.MILLISECONDS)) {
            val isStuck = synchronized(captureLock) {
                (liveCapture === capture).also { if (it) liveCapture = null }
            }
            if (isStuck) finishCapture(capture)
        }
        return isCurrent(attempt)
    }

    private fun setCaptureSilenced(capture: LiveCapture, silenced: Boolean) {
        synchronized(captureLock) {
            if (liveCapture !== capture || capture.draining) return
            if (capture.session.silenced == silenced) return
            capture.session.silenced = silenced
        }
        if (silenced) onInputVolumeCallback?.invoke(0.0F)
        onAudioInterruptionCallback?.invoke(if (silenced) "capture_paused" else "capture_resumed")
    }

    private fun emitMicData(capture: LiveCapture, data: ByteArray, includeVolume: Boolean) {
        synchronized(eventOrderLock) {
            if (liveCapture !== capture) return
            micEvents += 1
            micBytes += data.size.toLong()
            flushBridgeStats("mic")
            if (includeVolume) {
                val micVolume = calculateRMSLevel(data)
                onInputVolumeCallback?.invoke(micVolume)
            }
            onMicDataCallback?.invoke(data)
        }
    }

    private fun startMicSampleTap(capture: LiveCapture) {
        executorServiceMicrophone.execute {
            var failed = false
            try {
                readMicSamples(capture)
                Log.d("AudioEngine", "Mic sample tap stopped.")
            } catch (e: Exception) {
                failed = true
                Log.e("AudioEngine", "Error reading mic sample data", e)
            }
            capture.recorder.release()

            val (wasLive, sessionLost) = synchronized(captureLock) {
                val wasLive = liveCapture === capture
                val sessionLost = wasLive && failed && session != null
                if (wasLive) liveCapture = null
                if (sessionLost) endSessionLocked()
                Pair(wasLive, sessionLost)
            }
            if (wasLive) finishCapture(capture)
            if (sessionLost) reportCaptureBlocked()
        }
    }

    private fun readMicSamples(capture: LiveCapture) {
        val buffer = ByteArray(1024)
        val isRecordingLive = {
            synchronized(captureLock) { liveCapture === capture && !capture.draining }
        }
        var reportedInitialRoute = false
        while (isRecordingLive()) {
            val read = capture.recorder.read(buffer, blocking = true)
            if (liveCapture !== capture) return
            if (read < 0) {
                check(!isRecordingLive()) { "AudioRecord read failed: $read" }
                break
            }
            if (read == 0) continue
            if (!reportedInitialRoute) {
                reportedInitialRoute = true
                reportRoutedDevice(capture)
            }
            if (!capture.session.silenced) {
                emitMicData(capture, buffer.copyOf(read), includeVolume = isRecordingLive())
            }
        }

        val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(STOP_DRAIN_TIMEOUT_MS)
        while (liveCapture === capture && System.nanoTime() < deadlineNanos) {
            val read = capture.recorder.read(buffer, blocking = false)
            if (read <= 0) return
            if (!capture.session.silenced) {
                emitMicData(capture, buffer.copyOf(read), includeVolume = false)
            }
        }
    }

    // endregion

    fun playPCMData(data: ByteArray) {
        acquireAudioSessionIfNeeded()
        platform.player.play()
        audioSampleQueue.add(data)
        playbackEvents += 1
        playbackQueuedBytes += data.size.toLong()
        Log.d(
            "AudioEngine",
            "playPCMData queued bytes=${data.size} queueSize=${audioSampleQueue.size} " +
                "head=${data.take(12).joinToString(" ") { byte -> "%02x".format(byte.toInt() and 0xff) }}"
        )
        flushBridgeStats("queue")
        if (!isPlaying) {
            playAudioFromSampleQueue()
        }
    }

    private fun playAudioFromSampleQueue() {
        executorServicePlayback.execute{
            isPlaying = true
            try {
                while (audioSampleQueue.isNotEmpty()){
                    val data = audioSampleQueue.poll()
                    if (data != null){
                        playSample(data)
                        val audioVolume = calculateRMSLevel(data)
                        onOutputVolumeCallback?.invoke(audioVolume)
                    }else{
                        break
                    }
                }
            }catch (e: Exception){
                Log.e("AudioEngine", "Error playing audio", e)
                e.printStackTrace()
            }finally {
                isPlaying = false
                onOutputVolumeCallback?.invoke(0.0F)
            }
        }
    }

    private fun playSample(data: ByteArray) {
        val written = platform.player.write(data)
        playbackWrites += 1
        playbackWriteBytes += written.coerceAtLeast(0).toLong()
        Log.d(
            "AudioEngine",
            "playSample wrote=$written requested=${data.size} " +
                "queueSize=${audioSampleQueue.size}"
        )
        flushBridgeStats("write")
    }

    fun bypassVoiceProcessing(bypass: Boolean) {
        synchronized(captureLock) {
            liveCapture?.recorder?.bypassVoiceProcessing(bypass)
        }
    }

    fun stopPlayback() {
        audioSampleQueue.clear()
        platform.player.pause()
        platform.player.flush()
        isPlaying = false
        onOutputVolumeCallback?.invoke(0.0F)
        Log.d("AudioEngine", "Playback stopped")
    }

    fun pausePlayback() {
        platform.player.pause()
        Log.d("AudioEngine", "Playback paused")
    }

    fun resumePlayback() {
        acquireAudioSessionIfNeeded()
        platform.player.play()
        Log.d("AudioEngine", "Playback resumed")
    }

    fun tearDown() {
        stopImmediately()
        platform.player.stop()
        route.releaseVoice()
        abandonAudioFocus()
        platform.close()
        platform.player.release()
        executorServiceSwitch.shutdownNow()
        executorServiceMicrophone.shutdownNow()
        executorServicePlayback.shutdownNow()
    }

    private fun calculateRMSLevel(buffer: ByteArray): Float {
        val epsilon = 1e-5f // To avoid log(0)

        // Convert ByteArray to FloatArray by treating each pair of bytes as a single 16-bit PCM sample
        val floatBuffer = FloatArray(buffer.size / 2)
        for (i in floatBuffer.indices) {
            // Combine two bytes into a 16-bit signed integer
            val sample = (buffer[i * 2].toInt() or (buffer[i * 2 + 1].toInt() shl 8)).toShort()
            // Normalize sample to -1.0 to 1.0 range for FloatArray
            floatBuffer[i] = sample / 32768.0f
        }

        // Calculate RMS value
        val rmsValue = kotlin.math.sqrt(floatBuffer.fold(0f) { acc, sample -> acc + sample * sample } / floatBuffer.size)

        // Convert to decibels
        val dbValue = 20 * kotlin.math.log10(maxOf(rmsValue, epsilon))

        // Normalize decibel value to 0-1 range
        // Assuming minimum audible is -80dB and maximum is 0dB
        val minDb = -80.0f
        val normalizedValue = maxOf(0.0f, minOf(1.0f, (dbValue - minDb) / kotlin.math.abs(minDb)))

        // Optional: Apply exponential factor to push smaller values down
        val expFactor = 2.0f // Adjust this value to change the curve
        val adjustedValue = normalizedValue.pow(expFactor)

        return adjustedValue
    }

}
