import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.AudioRouting
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.annotation.RequiresApi
import expo.modules.twowayaudio.AudioDeviceTypes
import expo.modules.twowayaudio.AudioInputDevicePolicy
import expo.modules.twowayaudio.AudioInputRouteFallbackReason
import expo.modules.twowayaudio.CommunicationRouteOwner
import expo.modules.twowayaudio.DictationBluetoothRouteController
import expo.modules.twowayaudio.DictationRouteCoordinator
import expo.modules.twowayaudio.DictationRoutePlan
import expo.modules.twowayaudio.RawAudioDevice
import expo.modules.twowayaudio.ResolvedInputDevice
import java.util.LinkedList
import java.util.Queue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.pow


class AudioEngine (context: Context) {
    private val SAMPLE_RATE = 16000
    private val AUDIO_FORMAT = AudioFormat.ENCODING_PCM_16BIT
    private val CHANNEL_CONFIG = AudioFormat.CHANNEL_IN_MONO
    private val STOP_DRAIN_TIMEOUT_MS = 250L
    private val HANDOFF_RELEASE_TIMEOUT_MS = 600L

    private enum class RecordingState { IDLE, RECORDING, SWITCHING, DRAINING }

    private data class RetiredRecording(
        val recorder: AudioRecord?,
        val completions: List<() -> Unit>,
        val wasDictation: Boolean,
    )

    private data class OpenRecorderResult(
        val started: Boolean,
        val activeDevice: ResolvedInputDevice?,
    )

    private data class HandoffResult(
        val started: Boolean,
        val activeDevice: ResolvedInputDevice?,
        val fallbackReason: AudioInputRouteFallbackReason?,
    )

    private class PendingSwitchCompletion(
        private val callback: (
            activeDevice: ResolvedInputDevice?,
            preferredDeviceId: String?,
            fallbackReason: String?,
        ) -> Unit,
    ) {
        private val resolved = AtomicBoolean(false)

        fun resolveOnce(
            activeDevice: ResolvedInputDevice?,
            preferredDeviceId: String?,
            fallbackReason: AudioInputRouteFallbackReason?,
        ) {
            if (resolved.compareAndSet(false, true)) {
                callback(activeDevice, preferredDeviceId, fallbackReason?.wireValue)
            }
        }
    }

    // Lock hierarchy (never invert):
    //   recordingLock -> routeCoordinator (leaf)
    //   commRouteHardwareLock -> routeCoordinator (leaf)
    //   routingListenerLock (leaf)
    //   eventOrderLock (leaf)
    // External JS/bridge callbacks are always invoked outside these locks.
    private val appContext = context.applicationContext
    private val recordingLock = Any()
    private val eventOrderLock = Any()
    private val commRouteHardwareLock = Any()
    private val routingListenerLock = Any()
    private val routeCoordinator = DictationRouteCoordinator()

    private var recordingState = RecordingState.IDLE
    private var stopGeneration = 0L
    @Volatile private var activeRecorder: AudioRecord? = null
    @Volatile private var handoffDrainRecorder: AudioRecord? = null
    private var handoffReleaseLatch: CountDownLatch? = null
    private val drainCompletions = mutableListOf<() -> Unit>()
    private val pendingSwitchCompletions = mutableListOf<PendingSwitchCompletion>()

    private lateinit var audioManager: AudioManager
    private lateinit var audioTrack: AudioTrack
    private lateinit var bluetoothRouteController: DictationBluetoothRouteController
    private var audioFocusRequest: AudioFocusRequest? = null
    private val audioSampleQueue: Queue<ByteArray> = LinkedList()
    private var echoCanceler: AcousticEchoCanceler? = null
    private var noiseSuppressor: NoiseSuppressor? = null
    private val executorServiceMicrophone = Executors.newFixedThreadPool(1)
    private val executorServicePlayback = Executors.newFixedThreadPool(1)
    private val executorServiceRoute = Executors.newSingleThreadExecutor()
    private enum class CaptureMode { CONVERSATION, DICTATION }
    private var captureMode = CaptureMode.CONVERSATION
    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile private var captureSilenced = false

    private var activeRoutingListener: AudioRouting.OnRoutingChangedListener? = null
    private var activeRoutingListenerRecorder: AudioRecord? = null
    private var lastEmittedInputDevices: List<ResolvedInputDevice> = emptyList()

    private val recordingCallback = object : AudioManager.AudioRecordingCallback() {
        override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) {
            val sessionId = synchronized(recordingLock) {
                if (recordingState != RecordingState.RECORDING) return
                activeRecorder?.audioSessionId ?: return
            }
            val config = configs.firstOrNull { it.clientAudioSessionId == sessionId }
                ?: return
            setCaptureSilenced(config.isClientSilenced)
        }
    }
    private val deviceCallback = object : android.media.AudioDeviceCallback() {
        override fun onAudioDevicesAdded(devices: Array<out AudioDeviceInfo>) {
            if (routeCoordinator.communicationRouteOwner == CommunicationRouteOwner.CONVERSATION) {
                updateAudioRouting()
            }
            notifyInputDevicesChangedIfNeeded()
        }
        override fun onAudioDevicesRemoved(devices: Array<out AudioDeviceInfo>) {
            if (routeCoordinator.communicationRouteOwner == CommunicationRouteOwner.CONVERSATION) {
                updateAudioRouting()
            }
            val updated = notifyInputDevicesChangedIfNeeded()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                checkDictationDeviceDisconnect(updated)
            }
        }
    }
    private var bridgeWindowStartedAtMs = System.currentTimeMillis()
    private var micEvents = 0
    private var micBytes = 0L
    private var playbackEvents = 0
    private var playbackQueuedBytes = 0L
    private var playbackWrites = 0
    private var playbackWriteBytes = 0L

    val isRecording: Boolean
        get() = synchronized(recordingLock) { recordingState != RecordingState.IDLE }
    private var isRecordingBeforePause = false
    var isPlaying = false

    // Callbacks
    var onMicDataCallback: ((ByteArray) -> Unit)? = null
    var onInputVolumeCallback: ((Float) -> Unit)? = null
    var onOutputVolumeCallback: ((Float) -> Unit)? = null
    var onAudioInterruptionCallback: ((String) -> Unit)? = null
    var onAudioInputDevicesChangeCallback: ((List<ResolvedInputDevice>) -> Unit)? = null
    var onAudioInputRouteChangeCallback: ((
        activeDevice: ResolvedInputDevice?,
        preferredDeviceId: String?,
        switching: Boolean,
        fallbackReason: String?,
    ) -> Unit)? = null

    init {
        initializeAudio(context)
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

    @SuppressLint("NewApi")
    private fun initializeAudio(context: Context) {
        audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        bluetoothRouteController = DictationBluetoothRouteController(
            appContext = appContext,
            audioManager = audioManager,
            mainHandler = mainHandler,
            sampleRate = SAMPLE_RATE,
            audioFormat = AUDIO_FORMAT,
            routeCoordinator = routeCoordinator,
            commRouteHardwareLock = commRouteHardwareLock,
            clearCommunicationRouteHardware = { clearCommunicationRouteHardware() },
        )
        // Initialization must not interrupt music before a capture/playback operation owns a session.
        audioManager.registerAudioDeviceCallback(deviceCallback, mainHandler)
        audioManager.registerAudioRecordingCallback(recordingCallback, mainHandler)

        val bufferSize = AudioTrack.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_OUT_MONO,
            AUDIO_FORMAT
        )

        audioTrack = AudioTrack(
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build(),
            AudioFormat.Builder()
                .setEncoding(AUDIO_FORMAT)
                .setSampleRate(SAMPLE_RATE)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build(),
            bufferSize,
            AudioTrack.MODE_STREAM,
            audioManager.generateAudioSessionId()
        )
        lastEmittedInputDevices = getInputDevices()
    }

    // -------------------------------------------------------------------------
    // Public dictation input device enumeration & routing API
    // -------------------------------------------------------------------------

    fun getInputDevices(): List<ResolvedInputDevice> {
        val rawInputs = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)
            .map { AudioInputDevicePolicy.fromAudioDeviceInfo(it) }
        val commSinks = getCommunicationSinkRawDevices()
        return AudioInputDevicePolicy.enumerateInputDevices(
            rawInputs = rawInputs,
            communicationSinks = commSinks,
            deviceModel = Build.MODEL.orEmpty(),
        )
    }

    fun getActiveInputDevice(): ResolvedInputDevice? {
        val isDictationActive = synchronized(recordingLock) {
            captureMode == CaptureMode.DICTATION && recordingState != RecordingState.IDLE
        }
        if (!isDictationActive) return null
        val recorder = activeRecorder
        if (recorder != null) {
            val routed = resolveRoutedDeviceFor(recorder)
            if (routed != null) {
                routeCoordinator.updateVerifiedActiveDevice(routed)
                return routed
            }
        }
        return routeCoordinator.activeDevice
    }

    fun restorePreferredDictationDeviceId(deviceId: String?) {
        routeCoordinator.restorePreferredDevice(deviceId)
    }

    /**
     * Updates the preferred dictation microphone. When idle, only stores the preference without
     * touching OS audio mode or music playback. When actively dictating, performs an atomic
     * mid-recording `AudioRecord` + route handoff without ending the dictation session.
     */
    @RequiresApi(Build.VERSION_CODES.Q)
    fun setDictationInputDevice(
        deviceId: String?,
        onComplete: (
            activeDevice: ResolvedInputDevice?,
            preferredDeviceId: String?,
            fallbackReason: String?,
        ) -> Unit,
    ) {
        val completion = PendingSwitchCompletion(onComplete)
        val (transition, currentStopGen) = synchronized(recordingLock) {
            val liveDictation =
                captureMode == CaptureMode.DICTATION &&
                    (recordingState == RecordingState.RECORDING ||
                        recordingState == RecordingState.SWITCHING)
            val select = routeCoordinator.selectPreferredDevice(deviceId, isLiveDictation = liveDictation)
            bluetoothRouteController.signalWaiters()
            if (select.shouldHandoff) {
                pendingSwitchCompletions.add(completion)
            }
            Pair(select, stopGeneration)
        }

        if (!transition.shouldHandoff) {
            emitRouteChange(
                activeDevice = null,
                preferredId = transition.normalizedId,
                switching = false,
                fallbackReason = null,
            )
            completion.resolveOnce(null, transition.normalizedId, null)
            return
        }

        emitRouteChange(
            activeDevice = routeCoordinator.activeDevice,
            preferredId = transition.normalizedId,
            switching = true,
            fallbackReason = null,
        )

        try {
            executorServiceRoute.execute {
                var result = HandoffResult(
                    started = false,
                    activeDevice = routeCoordinator.activeDevice,
                    fallbackReason = null,
                )
                try {
                    result = performDictationHandoff(
                        requestedDeviceId = transition.normalizedId,
                        forcedFallbackReason = null,
                        expectedStopGeneration = currentStopGen,
                        expectedRouteGeneration = transition.routeGeneration,
                        requestFocus = false,
                    )
                    if (!result.started && !isRouteAttemptCancelled(currentStopGen, transition.routeGeneration)) {
                        handleTerminalDictationFailure(result.fallbackReason)
                    }
                } catch (e: Exception) {
                    Log.e("AudioEngine", "Unexpected error switching dictation input device", e)
                    if (!isRouteAttemptCancelled(currentStopGen, transition.routeGeneration)) {
                        handleTerminalDictationFailure(AudioInputRouteFallbackReason.UNAVAILABLE)
                    }
                } finally {
                    synchronized(recordingLock) {
                        pendingSwitchCompletions.remove(completion)
                    }
                    completion.resolveOnce(
                        result.activeDevice,
                        routeCoordinator.preferredDeviceId,
                        result.fallbackReason,
                    )
                }
            }
        } catch (_: RejectedExecutionException) {
            synchronized(recordingLock) {
                pendingSwitchCompletions.remove(completion)
            }
            completion.resolveOnce(null, routeCoordinator.preferredDeviceId, null)
        }
    }

    // -------------------------------------------------------------------------
    // Internal dictation route planning, atomic handoff & routing verification
    // -------------------------------------------------------------------------

    private fun getCommunicationSinkRawDevices(): List<RawAudioDevice> {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return audioManager.availableCommunicationDevices
                .map { AudioInputDevicePolicy.fromAudioDeviceInfo(it) }
        }
        return emptyList()
    }

    private fun notifyInputDevicesChangedIfNeeded(): List<ResolvedInputDevice> {
        val current = getInputDevices()
        val changed = synchronized(eventOrderLock) {
            val prevKey = lastEmittedInputDevices.map { Triple(it.id, it.label, it.kind) }
            val nextKey = current.map { Triple(it.id, it.label, it.kind) }
            if (prevKey == nextKey) {
                false
            } else {
                lastEmittedInputDevices = current
                true
            }
        }
        if (changed) {
            onAudioInputDevicesChangeCallback?.invoke(current)
        }
        return current
    }

    private fun emitRouteChange(
        activeDevice: ResolvedInputDevice?,
        preferredId: String?,
        switching: Boolean,
        fallbackReason: AudioInputRouteFallbackReason?,
    ) {
        onAudioInputRouteChangeCallback?.invoke(
            activeDevice,
            preferredId,
            switching,
            fallbackReason?.wireValue,
        )
    }

    private fun isRouteAttemptCancelled(expectedStopGen: Long, expectedRouteGen: Long): Boolean {
        return synchronized(recordingLock) {
            stopGeneration != expectedStopGen ||
                !routeCoordinator.isCurrentGeneration(expectedRouteGen) ||
                recordingState == RecordingState.IDLE ||
                recordingState == RecordingState.DRAINING
        }
    }

    private fun resolveRoutedDeviceFor(recorder: AudioRecord): ResolvedInputDevice? {
        val routedInfo = try {
            recorder.routedDevice
        } catch (_: Exception) {
            null
        } ?: return null
        val rawRouted = AudioInputDevicePolicy.fromAudioDeviceInfo(routedInfo)
        return AudioInputDevicePolicy.matchRoutedDevice(
            routed = rawRouted,
            enumerated = getInputDevices(),
            deviceModel = Build.MODEL.orEmpty(),
        )
    }

    private fun findLiveInputDeviceInfo(target: ResolvedInputDevice): AudioDeviceInfo? {
        val inputs = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)
        inputs.firstOrNull { it.id == target.systemId }?.let { return it }
        val enumerated = getInputDevices()
        val refreshed = enumerated.firstOrNull { it.id == target.id } ?: return null
        return inputs.firstOrNull { it.id == refreshed.systemId }
    }

    private fun planDictationRoute(requestedDeviceId: String?): DictationRoutePlan {
        return AudioInputDevicePolicy.planDictationRoute(requestedDeviceId, getInputDevices())
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun checkDictationDeviceDisconnect(currentDevices: List<ResolvedInputDevice>) {
        val (expectedStopGen, disconnectRouteGen) = synchronized(recordingLock) {
            val isDictationActive =
                captureMode == CaptureMode.DICTATION &&
                    (recordingState == RecordingState.RECORDING ||
                        recordingState == RecordingState.SWITCHING)
            val isSwitchingState = recordingState == RecordingState.SWITCHING
            val gen = routeCoordinator.evaluateDeviceDisconnect(
                currentDevices = currentDevices,
                isDictationActive = isDictationActive,
                isSwitchingState = isSwitchingState,
            )
            Pair(stopGeneration, gen)
        }
        if (disconnectRouteGen != null) {
            Log.w("AudioEngine", "Active dictation device disconnected; falling back to Phone microphone")
            triggerDictationFallback(
                reason = AudioInputRouteFallbackReason.DISCONNECTED,
                expectedStopGen = expectedStopGen,
                expectedRouteGen = disconnectRouteGen,
            )
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun triggerDictationFallback(
        reason: AudioInputRouteFallbackReason,
        expectedStopGen: Long,
        expectedRouteGen: Long,
    ) {
        val nextRouteGen = synchronized(recordingLock) {
            if (captureMode != CaptureMode.DICTATION) return
            if (recordingState != RecordingState.RECORDING && recordingState != RecordingState.SWITCHING) return
            if (stopGeneration != expectedStopGen) return
            val gen = routeCoordinator.requestAutomaticFallback(expectedRouteGen) ?: return
            bluetoothRouteController.signalWaiters()
            gen
        }

        emitRouteChange(
            activeDevice = routeCoordinator.activeDevice,
            preferredId = routeCoordinator.preferredDeviceId,
            switching = true,
            fallbackReason = null,
        )

        try {
            executorServiceRoute.execute {
                try {
                    val handoff = performDictationHandoff(
                        requestedDeviceId = AudioInputDevicePolicy.BUILTIN_DEVICE_ID,
                        forcedFallbackReason = reason,
                        expectedStopGeneration = expectedStopGen,
                        expectedRouteGeneration = nextRouteGen,
                        requestFocus = false,
                    )
                    if (!handoff.started && !isRouteAttemptCancelled(expectedStopGen, nextRouteGen)) {
                        handleTerminalDictationFailure(reason)
                    }
                } catch (e: Exception) {
                    Log.e("AudioEngine", "Unexpected error during dictation fallback", e)
                    if (!isRouteAttemptCancelled(expectedStopGen, nextRouteGen)) {
                        handleTerminalDictationFailure(reason)
                    }
                }
            }
        } catch (_: RejectedExecutionException) {}
    }

    private fun handleTerminalDictationFailure(fallbackReason: AudioInputRouteFallbackReason?) {
        val retired = retireRecorder()
        bluetoothRouteController.release()
        releaseDictationCommunicationRouteIfAny()
        routeCoordinator.clearActiveSession()
        emitRouteChange(
            activeDevice = null,
            preferredId = routeCoordinator.preferredDeviceId,
            switching = false,
            fallbackReason = fallbackReason,
        )
        if (retired != null) {
            finishRetiredRecording(retired.completions)
        }
        mainHandler.post {
            releaseAudioSession()
            onAudioInterruptionCallback?.invoke("blocked")
        }
    }

    /**
     * Performs an atomic mid-recording `AudioRecord` + route handoff inside the native engine.
     * Stops and drains the prior `AudioRecord` without ending the dictation session or notifying
     * `onRecordingChange(false)`, updates the route, and opens the new `AudioRecord`.
     */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun performDictationHandoff(
        requestedDeviceId: String?,
        forcedFallbackReason: AudioInputRouteFallbackReason?,
        expectedStopGeneration: Long,
        expectedRouteGeneration: Long,
        requestFocus: Boolean,
    ): HandoffResult {
        if (isRouteAttemptCancelled(expectedStopGeneration, expectedRouteGeneration)) {
            return HandoffResult(
                started = false,
                activeDevice = routeCoordinator.activeDevice,
                fallbackReason = null,
            )
        }

        // 1. Stop, drain final buffered frames, and release any prior AudioRecord cleanly.
        retireRecorderForHandoff(expectedStopGeneration, expectedRouteGeneration)

        if (isRouteAttemptCancelled(expectedStopGeneration, expectedRouteGeneration)) {
            bluetoothRouteController.release(onlyForGeneration = expectedRouteGeneration)
            releaseDictationCommunicationRouteIfOwned(expectedRouteGeneration)
            return HandoffResult(started = false, activeDevice = null, fallbackReason = null)
        }

        // 2. Plan the new route.
        val plan = planDictationRoute(requestedDeviceId)
        var effectiveFallbackReason = forcedFallbackReason ?: plan.fallbackReason

        if (plan is DictationRoutePlan.BluetoothInput) {
            val btFailureReason = bluetoothRouteController.activate(
                target = plan.target,
                expectedRouteGeneration = expectedRouteGeneration,
                isCancelled = { isRouteAttemptCancelled(expectedStopGeneration, expectedRouteGeneration) },
                onUnexpectedDisconnect = {
                    triggerDictationFallback(
                        reason = AudioInputRouteFallbackReason.DISCONNECTED,
                        expectedStopGen = expectedStopGeneration,
                        expectedRouteGen = expectedRouteGeneration,
                    )
                },
            )
            if (isRouteAttemptCancelled(expectedStopGeneration, expectedRouteGeneration)) {
                bluetoothRouteController.release(onlyForGeneration = expectedRouteGeneration)
                releaseDictationCommunicationRouteIfOwned(expectedRouteGeneration)
                return HandoffResult(started = false, activeDevice = null, fallbackReason = null)
            }
            if (btFailureReason == null) {
                val opened = openDictationRecorder(
                    plan = plan,
                    requestFocus = requestFocus,
                    expectedStopGeneration = expectedStopGeneration,
                    expectedRouteGeneration = expectedRouteGeneration,
                    fallbackReason = effectiveFallbackReason,
                )
                if (opened.started) {
                    return HandoffResult(
                        started = true,
                        activeDevice = opened.activeDevice,
                        fallbackReason = effectiveFallbackReason,
                    )
                }
                if (isRouteAttemptCancelled(expectedStopGeneration, expectedRouteGeneration)) {
                    bluetoothRouteController.release(onlyForGeneration = expectedRouteGeneration)
                    releaseDictationCommunicationRouteIfOwned(expectedRouteGeneration)
                    return HandoffResult(started = false, activeDevice = null, fallbackReason = null)
                }
                effectiveFallbackReason = AudioInputRouteFallbackReason.UNAVAILABLE
            } else {
                effectiveFallbackReason = btFailureReason
            }

            // Single automatic fallback to Phone microphone when BT setup fails or times out.
            bluetoothRouteController.release(onlyForGeneration = expectedRouteGeneration)
            releaseDictationCommunicationRouteIfOwned(expectedRouteGeneration)
            routeCoordinator.markFallbackUsed()
            val builtinPlan = planDictationRoute(AudioInputDevicePolicy.BUILTIN_DEVICE_ID)
            val fallbackOpened = openDictationRecorder(
                plan = builtinPlan,
                requestFocus = requestFocus,
                expectedStopGeneration = expectedStopGeneration,
                expectedRouteGeneration = expectedRouteGeneration,
                fallbackReason = effectiveFallbackReason,
            )
            return HandoffResult(
                started = fallbackOpened.started,
                activeDevice = fallbackOpened.activeDevice,
                fallbackReason = effectiveFallbackReason,
            )
        }

        // Non-Bluetooth or System default: immediately release any dictation communication route
        // so Bluetooth A2DP stereo playback restores cleanly.
        bluetoothRouteController.release()
        releaseDictationCommunicationRouteIfAny()

        val opened = openDictationRecorder(
            plan = plan,
            requestFocus = requestFocus,
            expectedStopGeneration = expectedStopGeneration,
            expectedRouteGeneration = expectedRouteGeneration,
            fallbackReason = effectiveFallbackReason,
        )
        return HandoffResult(
            started = opened.started,
            activeDevice = opened.activeDevice,
            fallbackReason = effectiveFallbackReason,
        )
    }

    /**
     * Stops the current `AudioRecord` and waits briefly for `startMicSampleTap` to drain its
     * remaining buffered PCM frames and release the native hardware handle, keeping
     * `recordingState = RecordingState.SWITCHING`.
     */
    private fun retireRecorderForHandoff(
        expectedStopGeneration: Long,
        expectedRouteGeneration: Long,
    ) {
        bluetoothRouteController.stopAudioWatchers()
        detachRoutingListener()

        val (oldRecorder, latch) = synchronized(recordingLock) {
            if (
                stopGeneration != expectedStopGeneration ||
                !routeCoordinator.isCurrentGeneration(expectedRouteGeneration) ||
                recordingState == RecordingState.IDLE ||
                recordingState == RecordingState.DRAINING
            ) {
                return
            }
            recordingState = RecordingState.SWITCHING
            val recorder = activeRecorder
            activeRecorder = null
            echoCanceler = null
            noiseSuppressor = null
            if (recorder != null) {
                handoffDrainRecorder = recorder
                val releaseLatch = CountDownLatch(1)
                handoffReleaseLatch = releaseLatch
                Pair(recorder, releaseLatch)
            } else {
                Pair(null, null)
            }
        }

        if (oldRecorder != null) {
            try {
                if (oldRecorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                    oldRecorder.stop()
                }
            } catch (e: Exception) {
                Log.w("AudioEngine", "Error stopping AudioRecord during handoff", e)
            }
            try {
                latch?.await(HANDOFF_RELEASE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {}
            synchronized(recordingLock) {
                if (handoffDrainRecorder === oldRecorder) {
                    handoffDrainRecorder = null
                    handoffReleaseLatch = null
                }
            }
        }
    }

    private fun detachRoutingListener(onlyForRecorder: AudioRecord? = null) {
        val (listener, recorder) = synchronized(routingListenerLock) {
            if (onlyForRecorder != null && activeRoutingListenerRecorder !== onlyForRecorder) {
                return
            }
            val l = activeRoutingListener
            val r = activeRoutingListenerRecorder
            activeRoutingListener = null
            activeRoutingListenerRecorder = null
            Pair(l, r)
        }
        if (listener != null && recorder != null) {
            try {
                recorder.removeOnRoutingChangedListener(listener)
            } catch (_: Exception) {}
        }
    }

    private fun attachRoutingListener(recorder: AudioRecord, expectedRouteGeneration: Long) {
        detachRoutingListener()
        val listener = AudioRouting.OnRoutingChangedListener { routing ->
            if (activeRecorder !== recorder) return@OnRoutingChangedListener
            if (!routeCoordinator.isCurrentGeneration(expectedRouteGeneration)) return@OnRoutingChangedListener
            val routedInfo = routing.routedDevice ?: return@OnRoutingChangedListener
            val resolved = AudioInputDevicePolicy.matchRoutedDevice(
                routed = AudioInputDevicePolicy.fromAudioDeviceInfo(routedInfo),
                enumerated = getInputDevices(),
                deviceModel = Build.MODEL.orEmpty(),
            ) ?: return@OnRoutingChangedListener
            if (routeCoordinator.updateVerifiedActiveDevice(resolved)) {
                emitRouteChange(
                    activeDevice = resolved,
                    preferredId = routeCoordinator.preferredDeviceId,
                    switching = routeCoordinator.isSwitching,
                    fallbackReason = null,
                )
            }
        }
        try {
            recorder.addOnRoutingChangedListener(listener, mainHandler)
            synchronized(routingListenerLock) {
                activeRoutingListener = listener
                activeRoutingListenerRecorder = recorder
            }
        } catch (e: Exception) {
            Log.w("AudioEngine", "Failed to attach OnRoutingChangedListener", e)
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    @SuppressLint("MissingPermission")
    private fun openDictationRecorder(
        plan: DictationRoutePlan,
        requestFocus: Boolean,
        expectedStopGeneration: Long,
        expectedRouteGeneration: Long,
        fallbackReason: AudioInputRouteFallbackReason?,
    ): OpenRecorderResult {
        if (requestFocus && !requestAudioFocus()) {
            handleAudioFocusBlocked()
        }

        val audioSource = if (plan.useBluetoothCommunication) {
            MediaRecorder.AudioSource.VOICE_COMMUNICATION
        } else {
            MediaRecorder.AudioSource.VOICE_RECOGNITION
        }
        val bufferSize = AudioRecord.getMinBufferSize(SAMPLE_RATE, CHANNEL_CONFIG, AUDIO_FORMAT)
        val recorder = AudioRecord(
            audioSource,
            SAMPLE_RATE,
            CHANNEL_CONFIG,
            AUDIO_FORMAT,
            bufferSize,
        )

        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
            recorder.release()
            Log.e("AudioEngine", "Dictation AudioRecord failed to initialize (source=$audioSource)")
            return OpenRecorderResult(started = false, activeDevice = null)
        }

        val inputDeviceInfo = plan.targetDevice?.let { findLiveInputDeviceInfo(it) }
        if (inputDeviceInfo != null) {
            val preferredApplied = try {
                recorder.setPreferredDevice(inputDeviceInfo)
            } catch (e: Exception) {
                Log.w("AudioEngine", "setPreferredDevice failed", e)
                false
            }
            Log.d(
                "AudioEngine",
                "setPreferredDevice(id=${inputDeviceInfo.id}, type=${inputDeviceInfo.type}, " +
                    "name=${inputDeviceInfo.productName}) -> $preferredApplied",
            )
        }

        recorder.startRecording()

        val cancelled = synchronized(recordingLock) {
            if (
                stopGeneration != expectedStopGeneration ||
                !routeCoordinator.isCurrentGeneration(expectedRouteGeneration)
            ) {
                true
            } else {
                activeRecorder = recorder
                echoCanceler = null
                noiseSuppressor = null
                recordingState = RecordingState.RECORDING
                captureSilenced = false
                false
            }
        }
        if (cancelled) {
            try {
                if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop()
                }
            } catch (_: Exception) {}
            try {
                recorder.release()
            } catch (_: Exception) {}
            bluetoothRouteController.release(onlyForGeneration = expectedRouteGeneration)
            releaseDictationCommunicationRouteIfOwned(expectedRouteGeneration)
            return OpenRecorderResult(started = false, activeDevice = null)
        }

        if (plan is DictationRoutePlan.BluetoothInput) {
            bluetoothRouteController.startAudioWatchers(
                isBle = AudioDeviceTypes.isBle(plan.target.rawType),
                expectedRouteGeneration = expectedRouteGeneration,
                isCancelled = { isRouteAttemptCancelled(expectedStopGeneration, expectedRouteGeneration) },
                isCaptureSilenced = { captureSilenced },
                onSilenceTimeout = {
                    triggerDictationFallback(
                        reason = AudioInputRouteFallbackReason.TIMEOUT,
                        expectedStopGen = expectedStopGeneration,
                        expectedRouteGen = expectedRouteGeneration,
                    )
                },
            )
        }

        attachRoutingListener(recorder, expectedRouteGeneration)
        val verifiedDevice = resolveRoutedDeviceFor(recorder) ?: plan.targetDevice
        routeCoordinator.completeRoute(expectedRouteGeneration, verifiedDevice)
        setCaptureSilenced(recorder.activeRecordingConfiguration?.isClientSilenced ?: false)
        startMicSampleTap(
            recorder = recorder,
            tapEchoCanceler = null,
            tapNoiseSuppressor = null,
            isDictation = true,
            isBluetoothCapture = plan.useBluetoothCommunication,
            routeGeneration = expectedRouteGeneration,
        )
        emitRouteChange(
            activeDevice = verifiedDevice,
            preferredId = routeCoordinator.preferredDeviceId,
            switching = false,
            fallbackReason = fallbackReason,
        )
        return OpenRecorderResult(started = true, activeDevice = verifiedDevice)
    }

    // -------------------------------------------------------------------------
    // Existing Voice Mode (CONVERSATION) communication routing & audio session
    // -------------------------------------------------------------------------

    @SuppressLint("NewApi")
    private fun updateAudioRouting() {
        synchronized(commRouteHardwareLock) {
            if (routeCoordinator.communicationRouteOwner != CommunicationRouteOwner.CONVERSATION) {
                return
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val devices = audioManager.availableCommunicationDevices
                // A2DP is a music output, not a microphone route. Android chooses the matching
                // input for a valid communication sink (including SCO and BLE headsets).
                val selected = devices.firstOrNull {
                    it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                        it.type == AudioDeviceInfo.TYPE_BLE_HEADSET
                }
                    ?: devices.firstOrNull {
                        it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                            it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                            it.type == AudioDeviceInfo.TYPE_USB_HEADSET
                    }
                    ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                val routed = try {
                    selected != null && audioManager.setCommunicationDevice(selected)
                } catch (_: IllegalArgumentException) {
                    // The device disconnected between enumeration and selection.
                    false
                }
                if (!routed) audioManager.clearCommunicationDevice()
            } else {
                @Suppress("DEPRECATION")
                val devices = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
                // Before Android 12, A2DP signals a connected headset; start SCO to open its mic.
                val bluetooth = devices.any {
                    it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                        it.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                }
                @Suppress("DEPRECATION")
                if (bluetooth) audioManager.startBluetoothSco() else audioManager.stopBluetoothSco()
                @Suppress("DEPRECATION")
                audioManager.isSpeakerphoneOn = !bluetooth && !devices.any {
                    it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                        it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                        it.type == AudioDeviceInfo.TYPE_USB_HEADSET
                }
            }
        }
    }

    @SuppressLint("NewApi")
    private fun activateCommunicationRoute() {
        synchronized(commRouteHardwareLock) {
            routeCoordinator.claimConversationCommunicationRoute()
            audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        }
        updateAudioRouting()
    }

    @SuppressLint("NewApi")
    private fun clearCommunicationRouteHardware() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            audioManager.clearCommunicationDevice()
        } else {
            @Suppress("DEPRECATION")
            audioManager.isSpeakerphoneOn = false
            @Suppress("DEPRECATION")
            audioManager.isBluetoothScoOn = false
            @Suppress("DEPRECATION")
            audioManager.stopBluetoothSco()
        }
        audioManager.mode = AudioManager.MODE_NORMAL
    }

    @SuppressLint("NewApi")
    private fun releaseCommunicationRoute() {
        synchronized(commRouteHardwareLock) {
            if (!routeCoordinator.releaseAnyCommunicationRoute()) return
            clearCommunicationRouteHardware()
        }
    }

    @SuppressLint("NewApi")
    private fun releaseDictationCommunicationRouteIfOwned(routeGeneration: Long) {
        synchronized(commRouteHardwareLock) {
            if (!routeCoordinator.releaseDictationCommunicationRouteIfOwned(routeGeneration)) return
            clearCommunicationRouteHardware()
        }
    }

    @SuppressLint("NewApi")
    private fun releaseDictationCommunicationRouteIfAny() {
        synchronized(commRouteHardwareLock) {
            if (!routeCoordinator.releaseDictationCommunicationRouteIfAny()) return
            clearCommunicationRouteHardware()
        }
    }

    /**
     * Give the complete communication session back once we are neither recording nor playing.
     * Focus pauses the user's music, while MODE_IN_COMMUNICATION and the selected communication
     * device can leave Bluetooth earbuds on their narrow-band call route after capture stops.
     */
    @SuppressLint("NewApi")
    fun releaseAudioSession() {
        if (isRecording || isPlaying) {
            return
        }
        audioFocusRequest?.let { request ->
            audioManager.abandonAudioFocusRequest(request)
            audioFocusRequest = null
        }
        if (::audioTrack.isInitialized) {
            audioTrack.pause()
        }
        bluetoothRouteController.release()
        releaseCommunicationRoute()
    }

    /**
     * Take the audio session back before playing, mirroring iOS `activateAudioSessionIfNeeded()`.
     *
     * `releaseAudioSession()` abandons focus and pauses the track once we go idle, so a playback
     * turn that starts after that release has to reclaim both. Without this, the assistant's
     * response plays with no focus held and competes with whatever the user is listening to.
     * A null [audioFocusRequest] is what "we released" looks like, so it is the guard against
     * re-requesting focus mid-turn.
     *
     * Focus is best effort here, and deliberately not fatal. `playPCMData` is fire-and-forget
     * from JS — `playAudio()` settles on a duration timer, not on a native ack — so refusing to
     * queue would report a chunk as played that nobody heard. Playing unfocused is what this
     * path did before the session was ever released, and it is the better failure. Leaving the
     * request outstanding instead of abandoning it is also what lets a delayed grant arrive
     * later through the listener, which is the point of `setAcceptsDelayedFocusGain(true)`.
     */
    @SuppressLint("NewApi")
    private fun acquireAudioSessionIfNeeded() {
        if (audioFocusRequest != null) {
            return
        }
        activateCommunicationRoute()
        requestAudioFocus()
        if (::audioTrack.isInitialized) {
            audioTrack.play()
        }
    }

    @SuppressLint("NewApi")
    private fun requestAudioFocus(): Boolean {
        audioFocusRequest?.let { request ->
            audioManager.abandonAudioFocusRequest(request)
            audioFocusRequest = null
        }

        lateinit var focusRequest: AudioFocusRequest
        focusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build()
                )
                .setAcceptsDelayedFocusGain(true)
                .setOnAudioFocusChangeListener { focusChange ->
                    if (audioFocusRequest !== focusRequest) return@setOnAudioFocusChangeListener
                    when (focusChange) {
                        AudioManager.AUDIOFOCUS_GAIN -> {
                            Log.d("AudioEngine", "Audio focus gained")
                        }
                        AudioManager.AUDIOFOCUS_LOSS -> {
                            Log.d("AudioEngine", "Audio focus lost")
                            handleAudioFocusBlocked()
                        }
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                            Log.d("AudioEngine", "Audio focus lost transiently")
                            handleAudioFocusBlocked()
                        }
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                            Log.d("AudioEngine", "Audio focus duck requested")
                        }
                    }
                }
                .build()

        audioFocusRequest = focusRequest
        val result = audioManager.requestAudioFocus(focusRequest)

        if (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            return true
        }

        Log.w("AudioEngine", "Audio focus request was not granted: $result")
        return false
    }

    private fun handleAudioFocusBlocked() {
        // Focus governs playback. Dictation keeps its AudioRecord alive; Android's
        // recording configuration reports real input silencing and restores it after calls.
        if (captureMode == CaptureMode.DICTATION) {
            stopPlayback()
            audioFocusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
            audioFocusRequest = null
            return
        }
        if (isRecording) {
            stopRecordingImmediate()
        }
        audioFocusRequest?.let { request ->
            audioManager.abandonAudioFocusRequest(request)
            audioFocusRequest = null
        }
        if (::audioTrack.isInitialized) {
            audioTrack.pause()
        }
        releaseCommunicationRoute()
        audioSampleQueue.clear()
        isPlaying = false
        synchronized(recordingLock) {
            isRecordingBeforePause = false
        }
        onOutputVolumeCallback?.invoke(0.0F)
        onAudioInterruptionCallback?.let { it("blocked") }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    @SuppressLint("MissingPermission")
    private fun startRecording(
        requestFocus: Boolean = true,
        expectedStopGeneration: Long? = null,
    ): Boolean {
        val startGeneration = expectedStopGeneration ?: synchronized(recordingLock) { stopGeneration }
        if (captureMode == CaptureMode.DICTATION) {
            return startDictationCapture(requestFocus = requestFocus, expectedStopGeneration = startGeneration)
        }

        // Conversation (Voice Mode) path — isolated from dictation input device selection.
        bluetoothRouteController.release()
        activateCommunicationRoute()
        if (requestFocus && !requestAudioFocus()) {
            handleAudioFocusBlocked()
            return false
        }

        val bufferSize = AudioRecord.getMinBufferSize(SAMPLE_RATE, CHANNEL_CONFIG, AUDIO_FORMAT)
        val recorder = AudioRecord(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            SAMPLE_RATE,
            CHANNEL_CONFIG,
            AUDIO_FORMAT,
            bufferSize
        )

        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
            recorder.release()
            throw RuntimeException("Audio Record can't initialize!")
        }

        var tapEchoCanceler: AcousticEchoCanceler? = null
        if (AcousticEchoCanceler.isAvailable()) {
            tapEchoCanceler = AcousticEchoCanceler.create(recorder.audioSessionId)
            if (tapEchoCanceler != null) {
                tapEchoCanceler.enabled = true
                Log.i("AudioEngine", "Echo Canceler enabled")
            }
        }

        var tapNoiseSuppressor: NoiseSuppressor? = null
        if (NoiseSuppressor.isAvailable()) {
            tapNoiseSuppressor = NoiseSuppressor.create(recorder.audioSessionId)
            if (tapNoiseSuppressor != null) {
                tapNoiseSuppressor.enabled = true
                Log.i("AudioEngine", "Noise Suppressor enabled")
            }
        }

        recorder.startRecording()
        val cancelledByStop = synchronized(recordingLock) {
            if (stopGeneration != startGeneration) {
                true
            } else {
                activeRecorder = recorder
                echoCanceler = tapEchoCanceler
                noiseSuppressor = tapNoiseSuppressor
                recordingState = RecordingState.RECORDING
                captureSilenced = false
                false
            }
        }
        if (cancelledByStop) {
            try {
                if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop()
                }
            } catch (_: Exception) {}
            try {
                recorder.release()
            } catch (_: Exception) {}
            tapEchoCanceler?.release()
            tapNoiseSuppressor?.release()
            releaseAudioSession()
            return false
        }
        setCaptureSilenced(recorder.activeRecordingConfiguration?.isClientSilenced ?: false)
        startMicSampleTap(
            recorder = recorder,
            tapEchoCanceler = tapEchoCanceler,
            tapNoiseSuppressor = tapNoiseSuppressor,
            isDictation = false,
            isBluetoothCapture = false,
            routeGeneration = 0L,
        )
        return true
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun startDictationCapture(
        requestFocus: Boolean,
        expectedStopGeneration: Long,
    ): Boolean {
        val preferredId = routeCoordinator.preferredDeviceId
        val plan = planDictationRoute(preferredId)
        val transition = synchronized(recordingLock) {
            if (stopGeneration != expectedStopGeneration) return false
            val started = routeCoordinator.beginDictationSession(plan)
            bluetoothRouteController.signalWaiters()
            if (started.isAsyncBluetooth) {
                recordingState = RecordingState.SWITCHING
            }
            started
        }

        // Fast synchronous path for System default and non-Bluetooth mics (zero BT delay).
        if (!transition.isAsyncBluetooth) {
            bluetoothRouteController.release()
            releaseDictationCommunicationRouteIfAny()
            val opened = openDictationRecorder(
                plan = plan,
                requestFocus = requestFocus,
                expectedStopGeneration = expectedStopGeneration,
                expectedRouteGeneration = transition.routeGeneration,
                fallbackReason = plan.fallbackReason,
            )
            if (!opened.started) {
                val stopped = synchronized(recordingLock) { stopGeneration != expectedStopGeneration }
                if (!stopped) {
                    throw RuntimeException("Audio Record can't initialize!")
                }
                return false
            }
            return true
        }

        // Asynchronous Bluetooth link setup so startDictation() never blocks the UI thread.
        emitRouteChange(
            activeDevice = null,
            preferredId = preferredId,
            switching = true,
            fallbackReason = null,
        )
        try {
            executorServiceRoute.execute {
                try {
                    val handoff = performDictationHandoff(
                        requestedDeviceId = preferredId,
                        forcedFallbackReason = null,
                        expectedStopGeneration = expectedStopGeneration,
                        expectedRouteGeneration = transition.routeGeneration,
                        requestFocus = requestFocus,
                    )
                    if (!handoff.started && !isRouteAttemptCancelled(expectedStopGeneration, transition.routeGeneration)) {
                        handleTerminalDictationFailure(handoff.fallbackReason)
                    }
                } catch (e: Exception) {
                    Log.e("AudioEngine", "Unexpected error starting Bluetooth dictation", e)
                    if (!isRouteAttemptCancelled(expectedStopGeneration, transition.routeGeneration)) {
                        handleTerminalDictationFailure(AudioInputRouteFallbackReason.UNAVAILABLE)
                    }
                }
            }
        } catch (_: RejectedExecutionException) {
            return false
        }
        return true
    }

    private fun setCaptureSilenced(silenced: Boolean) {
        val changed = synchronized(recordingLock) {
            if (recordingState != RecordingState.RECORDING || captureSilenced == silenced) {
                false
            } else {
                captureSilenced = silenced
                true
            }
        }
        if (!changed) return
        if (silenced) onInputVolumeCallback?.invoke(0.0F)
        onAudioInterruptionCallback?.invoke(if (silenced) "capture_paused" else "capture_resumed")
    }

    private fun emitMicData(recorder: AudioRecord, data: ByteArray, includeVolume: Boolean) {
        synchronized(eventOrderLock) {
            if (activeRecorder !== recorder && handoffDrainRecorder !== recorder) return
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

    private fun retireRecorder(
        expectedRecorder: AudioRecord? = null,
        wasHandoffDrain: Boolean = false,
    ): RetiredRecording? {
        synchronized(recordingLock) {
            if (expectedRecorder != null) {
                val matchesActive = activeRecorder === expectedRecorder
                val matchesAbortedHandoffDrain =
                    wasHandoffDrain && activeRecorder == null && recordingState == RecordingState.DRAINING
                if (!matchesActive && !matchesAbortedHandoffDrain) return null
            } else if (recordingState == RecordingState.IDLE) {
                return null
            }
            val retired = RetiredRecording(
                recorder = activeRecorder,
                completions = drainCompletions.toList(),
                wasDictation = captureMode == CaptureMode.DICTATION,
            )
            activeRecorder = null
            echoCanceler = null
            noiseSuppressor = null
            recordingState = RecordingState.IDLE
            captureSilenced = false
            drainCompletions.clear()
            return retired
        }
    }

    private fun finishRetiredRecording(completions: List<() -> Unit>) {
        synchronized(eventOrderLock) {
            onInputVolumeCallback?.invoke(0.0F)
            for (completion in completions) {
                completion()
            }
        }
    }

    private fun startMicSampleTap(
        recorder: AudioRecord,
        tapEchoCanceler: AcousticEchoCanceler?,
        tapNoiseSuppressor: NoiseSuppressor?,
        isDictation: Boolean,
        isBluetoothCapture: Boolean,
        routeGeneration: Long,
    ) {
        executorServiceMicrophone.execute {
            val buffer = ByteArray(1024)
            var failed = false
            var seenNonZeroInTap = !isBluetoothCapture
            try {
                while (true) {
                    val state = synchronized(recordingLock) {
                        if (activeRecorder !== recorder) null else recordingState
                    }
                    if (state != RecordingState.RECORDING) break

                    val read = recorder.read(buffer, 0, buffer.size)
                    if (activeRecorder !== recorder) {
                        // Capture any final bytes read just as a handoff started.
                        if (read > 0 && handoffDrainRecorder === recorder && !captureSilenced) {
                            if (seenNonZeroInTap || AudioInputDevicePolicy.hasNonZeroPcm16(buffer, read)) {
                                seenNonZeroInTap = true
                                emitMicData(recorder, buffer.copyOf(read), includeVolume = false)
                            }
                        }
                        break
                    }
                    if (read < 0) {
                        val stillRecording = synchronized(recordingLock) {
                            activeRecorder === recorder && recordingState == RecordingState.RECORDING
                        }
                        if (!stillRecording) break
                        throw IllegalStateException("AudioRecord read failed: $read")
                    }
                    if (read > 0 && !captureSilenced) {
                        if (isDictation) {
                            if (!seenNonZeroInTap) {
                                if (AudioInputDevicePolicy.hasNonZeroPcm16(buffer, read)) {
                                    seenNonZeroInTap = true
                                    bluetoothRouteController.markNonZeroPcmReceived(routeGeneration)
                                    val verified = resolveRoutedDeviceFor(recorder)
                                    if (verified != null && routeCoordinator.updateVerifiedActiveDevice(verified)) {
                                        emitRouteChange(
                                            activeDevice = verified,
                                            preferredId = routeCoordinator.preferredDeviceId,
                                            switching = false,
                                            fallbackReason = null,
                                        )
                                    }
                                } else {
                                    // Drop dead digital-zero warmup frames until the BT mic delivers audio.
                                    continue
                                }
                            } else if (routeCoordinator.activeDevice == null) {
                                val verified = resolveRoutedDeviceFor(recorder)
                                if (verified != null && routeCoordinator.updateVerifiedActiveDevice(verified)) {
                                    emitRouteChange(
                                        activeDevice = verified,
                                        preferredId = routeCoordinator.preferredDeviceId,
                                        switching = false,
                                        fallbackReason = null,
                                    )
                                }
                            }
                        }
                        val includeVolume = synchronized(recordingLock) {
                            activeRecorder === recorder && recordingState == RecordingState.RECORDING
                        }
                        emitMicData(recorder, buffer.copyOf(read), includeVolume)
                    }
                }

                val shouldDrain = synchronized(recordingLock) {
                    (activeRecorder === recorder && recordingState == RecordingState.DRAINING) ||
                        handoffDrainRecorder === recorder
                }
                if (shouldDrain) {
                    val deadlineMs = SystemClock.elapsedRealtime() + STOP_DRAIN_TIMEOUT_MS
                    while (SystemClock.elapsedRealtime() < deadlineMs) {
                        val keepDraining = synchronized(recordingLock) {
                            (activeRecorder === recorder && recordingState == RecordingState.DRAINING) ||
                                handoffDrainRecorder === recorder
                        }
                        if (!keepDraining) break
                        val read = recorder.read(buffer, 0, buffer.size, AudioRecord.READ_NON_BLOCKING)
                        if (read <= 0) break
                        if (!captureSilenced) {
                            if (!seenNonZeroInTap) {
                                if (!AudioInputDevicePolicy.hasNonZeroPcm16(buffer, read)) continue
                                seenNonZeroInTap = true
                            }
                            emitMicData(recorder, buffer.copyOf(read), includeVolume = false)
                        }
                    }
                }
                Log.d("AudioEngine", "Mic sample tap stopped.")
            } catch (e: Exception) {
                failed = true
                Log.e("AudioEngine", "Error reading mic sample data", e)
            } finally {
                detachRoutingListener(onlyForRecorder = recorder)
                try {
                    if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                        recorder.stop()
                    }
                } catch (_: Exception) {}
                try {
                    recorder.release()
                } catch (_: Exception) {}
                tapEchoCanceler?.release()
                tapNoiseSuppressor?.release()

                var wasHandoffDrain = false
                val handoffLatch = synchronized(recordingLock) {
                    if (handoffDrainRecorder === recorder) {
                        wasHandoffDrain = true
                        handoffDrainRecorder = null
                        val latch = handoffReleaseLatch
                        handoffReleaseLatch = null
                        latch
                    } else {
                        null
                    }
                }
                handoffLatch?.countDown()

                val retired = retireRecorder(
                    expectedRecorder = recorder,
                    wasHandoffDrain = wasHandoffDrain,
                )
                if (retired != null) {
                    if (isDictation) {
                        bluetoothRouteController.release(onlyForGeneration = routeGeneration)
                        releaseDictationCommunicationRouteIfOwned(routeGeneration)
                        if (routeCoordinator.clearActiveSession()) {
                            emitRouteChange(
                                activeDevice = null,
                                preferredId = routeCoordinator.preferredDeviceId,
                                switching = false,
                                fallbackReason = null,
                            )
                        }
                    }
                    finishRetiredRecording(retired.completions)
                    if (failed) {
                        mainHandler.post {
                            releaseAudioSession()
                            onAudioInterruptionCallback?.invoke("blocked")
                        }
                    }
                }
            }
        }
    }

    fun stopRecordingAsync(onComplete: () -> Unit): Boolean {
        val recorderToStop: AudioRecord?
        var completeImmediately = false
        var wasDictation = false
        synchronized(recordingLock) {
            isRecordingBeforePause = false
            stopGeneration += 1
            routeCoordinator.invalidateActiveRoute()
            bluetoothRouteController.signalWaiters()
            wasDictation = (captureMode == CaptureMode.DICTATION)
            when (recordingState) {
                RecordingState.IDLE -> return false
                RecordingState.DRAINING -> {
                    drainCompletions.add(onComplete)
                    return true
                }
                RecordingState.SWITCHING -> {
                    val draining = handoffDrainRecorder
                    if (draining != null) {
                        // A prior recorder is still draining buffered PCM frames on the mic
                        // executor; wait for it to finish draining so onRecordingDrainComplete
                        // stays ordered after the final onMicrophoneData events.
                        recordingState = RecordingState.DRAINING
                        drainCompletions.add(onComplete)
                        recorderToStop = draining
                    } else {
                        recordingState = RecordingState.IDLE
                        activeRecorder = null
                        captureSilenced = false
                        completeImmediately = true
                        recorderToStop = null
                    }
                }
                RecordingState.RECORDING -> {
                    recordingState = RecordingState.DRAINING
                    drainCompletions.add(onComplete)
                    recorderToStop = activeRecorder
                }
            }
        }
        if (completeImmediately) {
            if (wasDictation) {
                bluetoothRouteController.release()
                releaseDictationCommunicationRouteIfAny()
                if (routeCoordinator.clearActiveSession()) {
                    emitRouteChange(
                        activeDevice = null,
                        preferredId = routeCoordinator.preferredDeviceId,
                        switching = false,
                        fallbackReason = null,
                    )
                }
            }
            finishRetiredRecording(listOf(onComplete))
            return true
        }
        try {
            if (recorderToStop?.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                recorderToStop.stop()
            }
        } catch (e: Exception) {
            Log.w("AudioEngine", "Error stopping AudioRecord during drain", e)
        }
        return true
    }

    private fun stopRecordingImmediate() {
        val drainingRecorder: AudioRecord?
        synchronized(recordingLock) {
            stopGeneration += 1
            routeCoordinator.invalidateActiveRoute()
            bluetoothRouteController.signalWaiters()
            drainingRecorder = handoffDrainRecorder
            handoffDrainRecorder = null
        }
        detachRoutingListener()
        val retired = retireRecorder()
        if (retired != null && retired.wasDictation) {
            bluetoothRouteController.release()
            releaseDictationCommunicationRouteIfAny()
            if (routeCoordinator.clearActiveSession()) {
                emitRouteChange(
                    activeDevice = null,
                    preferredId = routeCoordinator.preferredDeviceId,
                    switching = false,
                    fallbackReason = null,
                )
            }
        } else if (routeCoordinator.communicationRouteOwner == CommunicationRouteOwner.DICTATION) {
            bluetoothRouteController.release()
            releaseDictationCommunicationRouteIfAny()
        }
        if (drainingRecorder != null && drainingRecorder !== retired?.recorder) {
            try {
                if (drainingRecorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                    drainingRecorder.stop()
                }
            } catch (e: Exception) {
                Log.w("AudioEngine", "Error stopping handoff AudioRecord", e)
            }
        }
        if (retired == null) return
        try {
            if (retired.recorder?.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                retired.recorder.stop()
            }
        } catch (e: Exception) {
            Log.w("AudioEngine", "Error stopping AudioRecord", e)
        }
        finishRetiredRecording(retired.completions)
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    fun startDictation(): Boolean {
        val state = synchronized(recordingLock) {
            isRecordingBeforePause = false
            recordingState
        }
        if (state == RecordingState.RECORDING || state == RecordingState.SWITCHING) return true
        if (state == RecordingState.DRAINING) {
            stopRecordingImmediate()
        }
        captureMode = CaptureMode.DICTATION
        return startRecording()
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    fun toggleRecording(value: Boolean): Boolean {
        val state = synchronized(recordingLock) {
            isRecordingBeforePause = false
            recordingState
        }
        if (value) {
            if (state == RecordingState.RECORDING) return true
            if (state == RecordingState.DRAINING || state == RecordingState.SWITCHING) {
                stopRecordingImmediate()
            }
            captureMode = CaptureMode.CONVERSATION
            return startRecording()
        } else {
            stopRecordingImmediate()
            return false
        }
    }

    @SuppressLint("NewApi")
    fun playPCMData(data: ByteArray) {
        acquireAudioSessionIfNeeded()
        audioTrack.play()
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
        val written = audioTrack.write(data, 0, data.size)
        playbackWrites += 1
        playbackWriteBytes += written.coerceAtLeast(0).toLong()
        Log.d(
            "AudioEngine",
            "playSample wrote=$written requested=${data.size} playState=${audioTrack.playState} " +
                "queueSize=${audioSampleQueue.size}"
        )
        flushBridgeStats("write")
    }

    fun bypassVoiceProcessing(bypass: Boolean) {
        synchronized(recordingLock) {
            echoCanceler?.enabled = !bypass
            noiseSuppressor?.enabled = !bypass
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    fun pauseRecordingAndPlayer() {
        synchronized(recordingLock) {
            isRecordingBeforePause = (
                recordingState == RecordingState.RECORDING ||
                    recordingState == RecordingState.SWITCHING
                )
        }
        stopRecordingImmediate()
        audioTrack.pause()
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    fun resumeRecordingAndPlayer() {
        val (wasRecordingBeforePause, resumeGeneration) = synchronized(recordingLock) {
            val shouldResume = isRecordingBeforePause
            isRecordingBeforePause = false
            Pair(shouldResume, stopGeneration)
        }
        // Only take the session back if something was actually live when we backgrounded. The
        // activity lifecycle listener calls this on every onResume, so requesting
        // AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE unconditionally re-paused the user's music every
        // time the app came to the foreground — the exact symptom this change exists to remove.
        if (!wasRecordingBeforePause && !isPlaying) {
            return
        }
        if (wasRecordingBeforePause) {
            // Returning from music controls must not pause music the user explicitly resumed.
            if (
                !startRecording(
                    requestFocus = captureMode == CaptureMode.CONVERSATION,
                    expectedStopGeneration = resumeGeneration,
                )
            ) return
        } else {
            activateCommunicationRoute()
            if (!requestAudioFocus()) {
                handleAudioFocusBlocked()
                return
            }
        }
        if (captureMode == CaptureMode.CONVERSATION) audioTrack.play()
    }

    fun stopPlayback() {
        audioSampleQueue.clear()
        audioTrack.pause()
        audioTrack.flush()
        isPlaying = false
        onOutputVolumeCallback?.invoke(0.0F)
        Log.d("AudioEngine", "Playback stopped")
    }

    fun pausePlayback() {
        audioTrack.pause()
        Log.d("AudioEngine", "Playback paused")
    }

    @SuppressLint("NewApi")
    fun resumePlayback() {
        acquireAudioSessionIfNeeded()
        audioTrack.play()
        Log.d("AudioEngine", "Playback resumed")
    }

    @SuppressLint("NewApi")
    fun tearDown() {
        stopRecordingImmediate()
        audioTrack.stop()
        bluetoothRouteController.release()
        releaseCommunicationRoute()
        audioFocusRequest?.let { request ->
            audioManager.abandonAudioFocusRequest(request)
        }
        audioFocusRequest = null
        audioManager.unregisterAudioDeviceCallback(deviceCallback)
        audioManager.unregisterAudioRecordingCallback(recordingCallback)
        audioTrack.release()
        executorServiceMicrophone.shutdownNow()
        executorServicePlayback.shutdownNow()
        executorServiceRoute.shutdownNow()

        val orphanedCompletions = synchronized(recordingLock) {
            val copy = pendingSwitchCompletions.toList()
            pendingSwitchCompletions.clear()
            copy
        }
        val preferred = routeCoordinator.preferredDeviceId
        for (completion in orphanedCompletions) {
            completion.resolveOnce(null, preferred, null)
        }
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
